import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atlmAssessment, legacyPlanContext as context, upgradeToSteps, OWNER, PLAN, call, ok, mcp, taskV4 } from './fixtures/tracker-db.mjs';

const modulePath = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(modulePath.startsWith('/') ? pathToFileURL(modulePath).href : modulePath);
const c = context();
c.advance(Date.now() - c.now());
if (process.env.SITE_WORKER_MODULE) c.worker = (await import(pathToFileURL(process.env.SITE_WORKER_MODULE).href)).createWorker(c.now);
const otherPlan = crypto.randomUUID();
const activeId = 'step:' + crypto.randomUUID();
const registeredId = 'step:' + crypto.randomUUID();
for (const planId of [PLAN, otherPlan]) {
  await ok(c, 'CreatePlan', { planId, title: 'Forecast planned', planText: '## Этап 1. Проверить\nГотово.',
    planCreatedAt: { precision: 'dateOnly', on: '2026-10-01', timeZone: 'UTC' } });
}
const initialEstimate = await call(c, '/api/tracker/plans/' + PLAN + '/estimate');
assert.equal(initialEstimate.status, 200);
assert.equal(initialEstimate.value.serverEstimation.unavailableReason, 'ASSESSMENT_REQUIRED');

const artifacts = resolve(process.env.UI_ACCEPTANCE_ARTIFACT_DIR || '/tmp/tracker-atlm-ui');
mkdirSync(artifacts, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
page.setDefaultTimeout(10000);
await page.clock.install({ time: c.now() });

const requests = [], errors = [];
let controlled = false, estimateError = false, estimate, holdPlan = null, heldStarted, releaseHeld, heldFinished;
let failRegistry = true;
let issuedReport;
page.on('pageerror', error => errors.push(error.message));
const json = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
const unavailable = route => json(route, { error: { message: 'Fixture unavailable' } }, 503);
const estimateFor = id => ({ planId: id, source:'CURRENT_INPUT', isStale: false, serverEstimation: { formatVersion: 1, calculatedAt:c.now(), status: 'AVAILABLE', pointMs: id === PLAN ? 120000 : 420000, metric: 'PLAN_ACTIVE', forecastScope: 'FULL_FROM_FIRST_START', method: { id: 'atlm', version: 'agent-v4-probabilistic' }, sampleCount: 23, accuracy:'HISTORICALLY_EVALUATED', modelVersion: 'agent-v2/model-7', modelId: 'model-7', evaluation: { validationStatus:"HISTORICALLY_EVALUATED", caseCount: 6, pointCaseCount:6, maeMs: 30000 }, interval: {status:'AVAILABLE',lowerMs:60000,upperMs:600000,nominalCoverage:0.8,engine:'BAYESIAN_PREDICTIVE',calibrationSampleCount:0,validationStatus:'EXPERIMENTAL',unavailableReason:null} } });
await page.route('**/*', async route => {
  const request = route.request(), url = new URL(request.url());
  assert.equal(url.origin, 'http://localhost');
  requests.push({ path: url.pathname, method: request.method(), query: new URLSearchParams(url.search) });
  if (url.pathname === '/api/tracker/model-revisions' && url.searchParams.get('view') === 'list') {
    if (failRegistry) return unavailable(route);
    url.searchParams.set('limit', '1');
  }
  const match = url.pathname.match(/^\/api\/tracker\/plans\/([^/]+)\/estimate$/);
  if (match && controlled) {
    const id = decodeURIComponent(match[1]);
    if (estimateError) return json(route, { error: { message: 'Estimate service unavailable' } }, 503);
    const response = structuredClone(estimate || estimateFor(id));
    if (holdPlan === id) {
      holdPlan = null;heldStarted();await new Promise(resolve => { releaseHeld = resolve; });
      await json(route, response);heldFinished();return;
    }
    return json(route, response);
  }

  const response = await c.worker.fetch(new Request(url, { method: request.method(), headers: {
    'content-type': 'application/json', 'oai-authenticated-user-id': OWNER,
  }, ...(request.postData() ? { body: request.postData() } : {}) }), { DB: c.db });
  const body = await response.text();
  if (issuedReport && response.ok && url.pathname === '/api/tracker/model-revisions'
      && url.searchParams.get('view') === 'detail' && url.searchParams.get('modelRevisionId') === activeId) {
    return json(route, { ...JSON.parse(body), issuedPerformance: issuedReport });
  }
  await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
});

const forecast = () => page.locator('.atlm-plan-estimate');
const settings = page.locator('#atlm-model-overview');
const navSettings = page.locator('[data-view="settings"]');
const history = settings.locator('#atlm-model-history');
const current = settings.locator('#atlm-model-current');
const revisionStatus = settings.locator('#atlm-model-revision');
const open = async (id, expand = true) => {
  await page.locator('[data-view="plans"]').click();
  await page.locator('[data-plan-id="' + id + '"] .plan-open').first().click();
  await forecast().waitFor();
  await page.waitForFunction(id => document.querySelector('.atlm-plan-estimate')?.dataset.planId === id && !document.querySelector('.atlm-plan-estimate')?.hasAttribute('aria-busy'), id);
  const details = forecast().locator(':scope > [role=status] > details');
  assert.equal(await details.count(), 1);
  assert.equal(await details.evaluate(el => el.open), false);
  assert.equal(await forecast().evaluate(el => el.previousElementSibling.matches('.detail-time') &&
    el.getBoundingClientRect().bottom <= document.querySelector('[data-tracker-panel]').getBoundingClientRect().top), true);
  if (expand) await details.locator(':scope > summary').click();
};
const refreshPlan = async () => { await forecast().getByRole('button', { name: 'Обновить прогноз', exact: true }).click();await page.waitForFunction(() => !document.querySelector('.atlm-plan-estimate')?.hasAttribute('aria-busy')); };

async function seedRegistry() {
  const snapshot = await mcp(c, 'CreateTrainingSnapshot', {
    schemaVersion: 1, commandId: crypto.randomUUID(), mode: 'create',
  });
  const { stepSnapshotId } = snapshot.value.result.structuredContent;
  const datasetId = 'step:' + crypto.randomUUID();
  const sql = c.db.sqlite;
  sql.prepare('INSERT INTO atlm_step_datasets VALUES (?,?,?,NULL,?,?,?)')
    .run(OWNER, datasetId, stepSnapshotId, c.now(), 'test-digest', '{}');
  const artifact = { pointEngine: 'RIDGE', stepCount: 47, planCount: 8, datasetDigest: 'test-digest' };
  const unavailableMetric = { count: 0, absoluteMs: 0, actualMs: 0, wape: null, maeMs: null };
  const evaluation = {
    observationUnit: 'STEP', mode: 'CHRONOLOGICAL_PARENT_GROUPS',
    fitSteps: 0, fitPlans: 0, controlSteps: 12, controlPlans: 2,
    cutoff: Date.parse('2026-12-12T09:33:30Z'),
    metrics: { OLS: unavailableMetric, RIDGE: unavailableMetric, BAYESIAN: unavailableMetric },
    engineFits: {
      OLS: { status: 'UNAVAILABLE', reason: 'INSUFFICIENT_DATA' },
      RIDGE: { status: 'AVAILABLE', reason: null },
      BAYESIAN: { status: 'AVAILABLE', reason: null },
    },
    calibration: { status: 'UNAVAILABLE', reason: 'INSUFFICIENT_CALIBRATION_GROUPS' },
  };
  const insert = sql.prepare('INSERT INTO atlm_step_models VALUES (?,?,?,?,?,?,?)');
  insert.run(OWNER, activeId, 4, datasetId, c.now(), JSON.stringify(artifact), JSON.stringify({ evaluation }));
  insert.run(OWNER, registeredId, 5, datasetId, c.now(), JSON.stringify(artifact), JSON.stringify({ evaluation: {
    ...evaluation, fitSteps: 23, fitPlans: 3, controlSteps: 24, controlPlans: 5,
    metrics: {
      ...evaluation.metrics,
      RIDGE: { count: 24, maeMs: 120000, wape: 31.5 },
      BAYESIAN: { count: 24, maeMs: 140000, wape: null },
    },
    calibration: { status: 'AVAILABLE', nominalCoverage: 0.8, steps: 24, plans: 5 },
  } }));
  sql.prepare('INSERT INTO atlm_step_activations VALUES (?,1,?,NULL,?,?)')
    .run(OWNER, activeId, 'Браузерная проверка', c.now());
  const step = sql.prepare('SELECT step_id FROM plan_steps WHERE plan_id=?').get(otherPlan);
  sql.prepare('INSERT INTO atlm_step_model_sources VALUES (?,?,?,?,?)')
    .run(OWNER, activeId, otherPlan, step.step_id, '0:0');
}

try {
  const response = await page.goto('http://localhost');
  assert.match(await response.text(), /Для загрузки сведений о модели требуется JavaScript/);
  await page.locator('#plans[data-loaded="true"]').waitFor({ state: 'attached' });
  await open(PLAN);
  assert.match(await forecast().innerText(), /До первого запуска не сохранены исходные признаки/);
  assert.equal(requests.filter(item => item.path.endsWith('/status-history') || item.path.endsWith('/timeline')).length, 0);
  assert.equal(await page.getByText('История команд', { exact: true }).count(), 0);

  controlled = true;
  await open(PLAN);
  await forecast().getByText('Около 2 мин', { exact: true }).waitFor();
  assert.match(await forecast().innerText(), /Диапазон:/);
  assert.match(await forecast().innerText(), /цель 80%/);
  const refresh = forecast().getByRole('button', { name: 'Обновить прогноз', exact: true });
  await refresh.focus();assert.equal(await refresh.evaluate(node => node === document.activeElement), true);
  const keyboardRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/' + PLAN + '/estimate'));
  await page.keyboard.press('Enter');await keyboardRequest;
  await page.waitForFunction(() => !document.querySelector('.atlm-plan-estimate')?.hasAttribute('aria-busy'));

  for(const engine of ['RIDGE','OLS']){
    estimate=estimateFor(PLAN);estimate.serverEstimation.method={id:'atlm',version:'agent-v3-hybrid'};
    estimate.serverEstimation.hybrid={policyVersion:1,selectedEngine:'OLS',usedEngine:engine,fallbackReason:engine==='RIDGE'?'INVALID_PREDICTION':null};
    estimate.serverEstimation.evaluation={validationStatus:"HISTORICALLY_EVALUATED",pointCaseCount:20,metricsScope:'FULL_POLICY',caseCount:20,modelCaseCount:15,
      maeMs:60000,medianBaselineMaeMs:120000,profileGroupCount:6};
    await refreshPlan();const text=await forecast().innerText();
    assert(text.includes(engine==='RIDGE'?'ATLM — ridge':'ATLM — обычная регрессия'));
    assert.match(text,/Диапазон:/);
    for(const width of [320,1440]){
      await page.setViewportSize({width,height:1100});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      const titleWidth=await forecast().locator('summary').first().evaluate(el=>el.clientWidth);
      assert(titleWidth>=210, 'forecast title has room for whole words');
      await page.screenshot({path:resolve(artifacts,'atlm-hybrid-'+engine.toLowerCase()+'-'+width+'.png'),fullPage:true});
    }
  }
  estimate = estimateFor(PLAN);
  estimate.serverEstimation.pointEngine = 'RIDGE';
  estimate.forecastsByEngine = {
    OLS: { status: 'UNAVAILABLE', pointMs: null, unavailableReason: 'RANK_DEFICIENT' },
    RIDGE: { status: 'AVAILABLE', pointMs: 120_000, unavailableReason: null },
    BAYESIAN: { status: 'AVAILABLE', pointMs: 0, unavailableReason: null },
  };
  await refreshPlan();
  assert.deepEqual(await forecast().locator('[data-engine] dt').allTextContents(), ['OLS', 'Ridge', 'Bayesian']);
  assert.match(await forecast().locator('[data-engine="OLS"]').innerText(), /Недоступно.*недостаточно/s);
  assert.match(await forecast().locator('[data-engine="RIDGE"]').innerText(), /2 мин · Основной/);
  assert.match(await forecast().locator('[data-engine="BAYESIAN"]').innerText(), /0 мин/);
  assert.match(await forecast().innerText(), /Интервал основного прогноза/);

  for(const k of [0,1,4]) {
    estimate=estimateFor(PLAN);estimate.serverEstimation.accuracy='EXPERIMENTAL';estimate.serverEstimation.sampleCount=k+1;
    estimate.serverEstimation.evaluation={validationStatus:"EXPERIMENTAL",pointCaseCount:k,caseCount:k,maeMs:k?0:null};
    await refreshPlan();const text=await forecast().innerText();
    assert.match(text,/Экспериментальный/);assert.match(text,/Диапазон:/);
    if(k===0){await page.setViewportSize({width:320,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:resolve(artifacts,'atlm-experimental-320.png'),fullPage:true});await page.setViewportSize({width:1440,height:1000});}

  }
  estimate=estimateFor(PLAN);estimate.serverEstimation={...estimate.serverEstimation,method:{id:'historical-median',version:'1'},pointMs:300000,modelId:null,modelVersion:null,sampleCount:7,accuracy:'HISTORICAL_BASELINE',evaluation:null,fallback:{atlmUnavailableReason:'COLLECTING_DATA',atlmDiagnostics:{code:'INSUFFICIENT_DATA',message:'Недостаточно данных: sampleCount=7, p=9.'}}};
  await refreshPlan();let baselineText=await forecast().innerText();
  assert.match(baselineText,/Около 5 мин/);assert.match(baselineText,/Ранний ориентир по истории/);assert.match(baselineText,/Учтено завершённых планов: 7/);
  assert.match(baselineText,/особенности новой задачи не учитываются/);assert.match(baselineText,/Пока недостаточно пригодных данных/);
  assert.doesNotMatch(baselineText,/Проверено прогнозов|Средняя ошибка|Качество проверено/);
  estimate.source='CURRENT_INPUT';estimate.recordedEstimation={pointMs:60000,sampleCount:2};
  estimate.serverEstimation.pointMs=360000;estimate.serverEstimation.sampleCount=8;
  estimate.serverEstimation.calculatedAt=c.now();await refreshPlan();baselineText=await forecast().innerText();
  assert.match(baselineText,/Около 6 мин/);assert.match(baselineText,/Учтено завершённых планов: 8/);
  assert.match(baselineText,/Рассчитано:/);
  assert.doesNotMatch(baselineText,/Кнопка перечитывает|сохранённая медиана показана|Около 1 мин/);

  estimate.serverEstimation.pointMs=0;await refreshPlan();assert.match(await forecast().innerText(),/Около 0 мин/);
  estimate.isStale=true;estimate.staleReasons=['BASELINE_SOURCE_CHANGED'];await refreshPlan();
  assert.doesNotMatch(await forecast().innerText(),/История завершённых планов изменилась/);
  estimate.source='FROZEN_INPUT';await refreshPlan();
  assert.match(await forecast().innerText(),/История завершённых планов изменилась/);
  assert.doesNotMatch(await forecast().innerText(),/изменился объём задачи или исходные данные модели/);


  estimate=estimateFor(PLAN);await refreshPlan();assert.match(await forecast().innerText(),/Экспериментальный/);

  estimate = { planId: PLAN, isStale: false, serverEstimation: { status: 'UNAVAILABLE', unavailableReason: 'INCOMPLETE_FEATURES', pointMs: null } };
  await refreshPlan();assert.match(await forecast().innerText(), /не хватает исходных сведений/);assert.equal(await forecast().locator('.atlm-point').count(), 0);
  estimate={planId:PLAN,isStale:false,serverEstimation:{status:'UNAVAILABLE',unavailableReason:'COLLECTING_DATA',pointMs:null},diagnostics:{code:'INSUFFICIENT_DATA',message:'Недостаточно данных: sampleCount=5, p=8, residualDegreesOfFreedom=-3.'}};
  await refreshPlan();assert.match(await forecast().innerText(),/Пока недостаточно пригодных данных/);
  estimate = { ...estimateFor(PLAN), source:'FROZEN_INPUT', isStale: true };await refreshPlan();assert.match(await forecast().innerText(), /Оценка устарела/);assert.match(await forecast().innerText(), /Около 2 мин/);
  estimateError = true;await refreshPlan();assert.match(await forecast().innerText(), /Не удалось загрузить прогноз/);assert.equal(await forecast().locator('.atlm-point').count(), 0);
  estimateError = false;estimate = null;await refreshPlan();await forecast().locator("summary").first().click();assert.match(await forecast().innerText(), /Около 2 мин/);
  estimate = estimateFor(otherPlan);await refreshPlan();assert.match(await forecast().innerText(), /Ответ относится к другому плану/);estimate = null;

  estimate = { planId: PLAN, isStale: false };await refreshPlan();assert.match(await forecast().innerText(), /Сервер вернул неполную оценку/);assert.doesNotMatch(await forecast().innerText(), /Исходная оценка до запуска не сохранена/);estimate = null;

  // The authoritative response can be newer than the plan card rendered in this tab.
  for(const availability of [{planStatus:'COMPLETED',deleted:false},{planStatus:'PLANNED',deleted:true}]){
    estimate={...estimateFor(PLAN),forecastAvailability:{...availability,canRefreshSaved:false,canCalculate:false}};
    await refreshPlan();assert.equal(await forecast().count(),availability.deleted?0:1);
    estimate=null;await open(PLAN);
  }

  estimate={planId:PLAN,source:'FROZEN_INPUT',isStale:false,
    serverEstimation:{status:'UNAVAILABLE',pointMs:null,unavailableReason:'MISSING_FEATURES'},
    forecastAvailability:{planStatus:'RUNNING',deleted:false,canRefreshSaved:false,canCalculate:false}};
  await refreshPlan();assert.equal(await forecast().getByRole('button',{name:'Обновить прогноз',exact:true}).count(),0);
  assert.match(await forecast().innerText(),/Исходная оценка зафиксирована при первом запуске/);
  assert.doesNotMatch(await forecast().innerText(),/Агент может дополнить исходные сведения до первого запуска/);
  estimate=null;await open(PLAN);

  // Release the old response only after a different plan has rendered its own forecast.
  const started = new Promise(resolve => { heldStarted = resolve; });
  const finished = new Promise(resolve => { heldFinished = resolve; });holdPlan = PLAN;
  await forecast().getByRole('button', { name: 'Обновить прогноз', exact: true }).click();await started;
  await open(otherPlan);assert.match(await forecast().innerText(), /Около 7 мин/);
  releaseHeld();releaseHeld = null;await finished;
  assert.equal(await forecast().getAttribute('data-plan-id'), otherPlan);assert.match(await forecast().innerText(), /Около 7 мин/);assert.doesNotMatch(await forecast().innerText(), /Около 2 мин/);

  upgradeToSteps(c);
  controlled=false;
  const stagePlan=crypto.randomUUID();
  await ok(c,'CreatePlan',{planId:stagePlan,title:'Проверка этапного прогноза',
    planText:'## Этап 1. Проверка\nПроверить условия.',schedule:{mode:'SEQUENTIAL'},
    planCreatedAt:{precision:'dateOnly',on:'2026-10-01',timeZone:'UTC'}});
  const stepId=c.db.sqlite.prepare('SELECT step_id FROM plan_steps WHERE plan_id=?').get(stagePlan).step_id;
  const req=(await mcp(c,'GetTaskAssessment',{planId:stagePlan,stepId})).value.result.structuredContent;
  const stageInput=await atlmAssessment(c,stagePlan,taskV4(),{stepId,expectedRequirementsDigest:req.currentRequirementsDigest,
    predictionRequest:{method:'ATLM',methodVersion:1}});
  await ok(c,'RecordAssessment',stageInput,0);await ok(c,'StartPlan',{planId:stagePlan},0);
  await ok(c,'SetStepStatus',{stepId,status:'RUNNING'},1);c.advance(60000);
  await page.reload();await open(stagePlan, false);
  await forecast().getByText(/Прогноз плана/).first().waitFor();
  const stageCard=page.locator('.document-step .step-forecast details');
  await stageCard.locator('summary').click();
  assert.match(await stageCard.innerText(),/Факт 1 мин/);
  assert.match(await stageCard.innerText(),/Ridge · основной/);
  assert.match(await stageCard.innerText(),/нет активной модели этапов/);
  await stageCard.screenshot({path:resolve(artifacts,'step-forecast.png')});

  await navSettings.click();
  const retry = settings.getByRole('button', { name: 'Повторить загрузку', exact: true });
  await retry.waitFor();
  failRegistry = false;
  await retry.focus();
  await page.keyboard.press('Enter');
  await current.getByText('Модель прогноза по этапам пока не назначена.').waitFor();
  await seedRegistry();
  await page.locator('[data-view="plans"]').click();
  await navSettings.click();
  await revisionStatus.getByRole('heading', { name: 'Ревизия 4' }).waitFor();
  await revisionStatus.getByText('Выдаёт прогнозы', { exact: true }).waitFor();
  assert.match(await current.innerText(), /Обучающая выборка\s+47 этапов из 8 планов/);
  assert.equal(await current.locator('time[datetime]').count(), 2);
  const quality = settings.locator('#atlm-model-quality');
  await quality.getByText('Ridge · основной', { exact: true }).waitFor();
  await quality.getByText('Для этих планов пока нет зафиксированных прогнозов.', { exact: true }).waitFor();
  const training = quality.locator('.model-training-report');
  assert.equal(await training.evaluate(node => node.open), false);
  await training.locator('summary').click();
  await training.getByText(/К началу контрольного периода не было доступных этапов/).waitFor();
  assert.equal(await quality.getByText('Обучен', { exact: true }).count(), 2);
  assert.match(await quality.innerText(), /Контрольная выборка\s+12 этапов из 2 планов/);
  assert.equal(await quality.getByText('WAPE', { exact: true }).count(), 0);
  assert.match(await quality.innerText(), /Для калибровки нужны сравнения прогнозов Ridge с фактом/);
  const cutoff = training.locator('time');
  assert.match(await cutoff.innerText(), /15:33/);
  await page.setViewportSize({ width: 320, height: 1000 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const methods = quality.locator('#atlm-model-methods');
  const check = quality.locator('.model-evaluation');
  const mobileMethods = await methods.boundingBox();
  const mobileCheck = await check.boundingBox();
  assert.ok(mobileMethods.y + mobileMethods.height <= mobileCheck.y);
  await settings.screenshot({ path: resolve(artifacts, 'step-model-settings-320.png') });
  await page.setViewportSize({ width: 1440, height: 1100 });
  const desktopMethods = await methods.boundingBox();
  const desktopCheck = await check.boundingBox();
  assert.ok(desktopMethods.x + desktopMethods.width <= desktopCheck.x);
  await page.locator('#tz').selectOption('Europe/Moscow');
  await page.locator('#settings button').click();
  await cutoff.filter({ hasText: '12:33' }).waitFor();
  await page.locator('#tz').selectOption('Asia/Omsk');
  await page.locator('#settings button').click();
  await cutoff.filter({ hasText: '15:33' }).waitFor();

  issuedReport = { releasedAt: c.now(), plansWithForecasts: 3,
    step: { issuedCount: 6, comparedCount: 4, maeMs: 120000, wapePercent: 23.5 },
    plan: { issuedCount: 2, comparedCount: 1, maeMs: 240000, wapePercent: null } };
  await page.locator('[data-view="plans"]').click();
  await navSettings.click();
  await quality.getByRole('heading', { name: 'Точность на новых планах', exact: true }).waitFor();
  await quality.getByText('23,5 %', { exact: true }).waitFor();
  assert.match(await quality.innerText(), /Сверено с фактом\s+4 из 6/);
  assert.match(await quality.innerText(), /Сверено с фактом\s+1 из 2/);
  assert.equal(await training.evaluate(node => node.open), false);
  await settings.screenshot({ path: resolve(artifacts, 'step-model-settings-1440.png') });

  await history.locator('summary').click();
  await history.getByRole('button', { name: 'Ревизия 5', exact: true }).click();
  await quality.getByRole('heading', { name: 'Точность ревизии 5', exact: true }).waitFor();
  await quality.getByText('У этой ревизии ещё не было активации.', { exact: true }).waitFor();
  await training.locator('summary').click();
  assert.match(await quality.innerText(), /31,5/);
  assert.match(await quality.innerText(), /Средняя абсолютная ошибка\s+2 мин/);
  assert.match(await quality.innerText(), /Целевое покрытие\s+80\s*%/);
  assert.equal(await quality.getByText('WAPE', { exact: true }).count(), 1);
  await quality.getByRole('button', { name: 'Вернуться к активной ревизии' }).click();
  await quality.getByRole('heading', { name: 'Точность на новых планах', exact: true }).waitFor();
  await history.getByRole('button', { name: 'Показать ещё ревизии' }).click();
  assert.equal(await history.getByRole('button', { name: 'Ревизия 4', exact: true }).getAttribute('aria-current'), 'true');
  await ok(c, 'DeletePlan', { planId: otherPlan }, 0);
  await page.locator('[data-view="plans"]').click();
  await navSettings.click();
  await current.getByText('Источники обучения изменились. Модель продолжает выдавать прогнозы.', { exact: true }).waitFor();
  await revisionStatus.getByText('Выдаёт прогнозы', { exact: true }).waitFor();
  const registryReads = requests.filter(r => r.path === '/api/tracker/model-revisions');
  assert.ok(registryReads.every(r => r.method === 'GET'));
  assert.ok(registryReads.filter(r => r.query.get('view') === 'list')
    .every(r => r.query.get('observationUnit') === 'STEP'));
  assert.deepEqual(errors, []);
  console.log('Forecasts, STEP facts, and read-only model overview: browser checks passed.');
} finally {
  releaseHeld?.();
  await browser.close();
  c.close();
}
