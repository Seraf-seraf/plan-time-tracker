import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { context, OWNER, PLAN, ok, mcp, atlmAssessment, taskV4 } from './fixtures/tracker-db.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const artifacts = resolve(process.env.UI_ACCEPTANCE_ARTIFACT_DIR || '/tmp/tracker-ui', 'features');
mkdirSync(artifacts, { recursive: true });
const c = context();
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium',
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, hasTouch: true });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.setDefaultTimeout(7500);
let loseReply = true;
const posts = [];
await page.route('**/*', async route => {
  const request = route.request();
  assert.equal(new URL(request.url()).origin, 'http://localhost');
  const response = await c.worker.fetch(new Request(request.url(), {
    method: request.method(),
    headers: { 'content-type': 'application/json', 'oai-authenticated-user-id': OWNER },
    body: request.postData(),
  }), { DB: c.db });
  const body = request.postDataJSON();
  if (body?.commandType === 'RecordAssessment') {
    posts.push(body);
    if (loseReply) {
      loseReply = false;
      return route.abort('failed');
    }
  }
  await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
});

const byName = name => page.getByRole('button', { name, exact: true });
const shot = async name => {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity)
      .map(animation => animation.finished.catch(() => {})));
  });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: resolve(artifacts, name + '.png') });
};
const planText = '# Обновление личного кабинета\n\nСделать профиль удобнее на телефоне. Сохранить настройки существующих пользователей.\n\n' +
  'Требования к доступности профиля. '.repeat(100) + '\n\n' +
  '## Этап 1. Исследование\n' + 'Проверить основные сценарии. '.repeat(120) + '\n\n' +
  '## Этап 2. Дизайн профиля\nПодготовить макеты для телефона и компьютера.\n\n' +
  '- Собрать карточку пользователя\n- Проверить контраст и размеры текста\n- Согласовать состояния формы\n\n' +
  '## Этап 3. Проверка\nПройти основной сценарий в браузере.';
const planCreatedAt = { precision: 'dateOnly', on: new Date().toISOString().slice(0, 10), timeZone: 'UTC' };
try {
  c.advance(Date.now() - c.now() - 5400000);
  for (const title of ['Аналитика за месяц', 'Интеграция календаря']) {
    await ok(c, 'CreatePlan', { title, planText: '## Этап 1. Проверка\nРезультат', planCreatedAt });
  }
  await ok(c, 'CreatePlan', { planId: PLAN, title: 'Обновление личного кабинета', planText, planCreatedAt, schedule: { mode: 'SEQUENTIAL' } });
  const steps = c.db.sqlite.prepare('SELECT step_id FROM plan_steps WHERE plan_id=? ORDER BY ordinal').all(PLAN);
  const assessment = async stepId => (await mcp(c, 'GetTaskAssessment', { planId: PLAN, stepId })).value.result.structuredContent;
  for (const { step_id: stepId } of steps) {
    const input = taskV4();
    input.workUnits[0].description = 'Обновить экран профиля';
    await ok(c, 'RecordAssessment', await atlmAssessment(c, PLAN, input, {
      stepId, expectedRequirementsDigest: (await assessment(stepId)).currentRequirementsDigest,
      predictionRequest: { method: 'ATLM', methodVersion: 1 },
    }), 0);
  }
  const stepId = steps[1].step_id;
  await ok(c, 'StartPlan', { planId: PLAN }, 0);
  await ok(c, 'SetStepStatus', { stepId: steps[0].step_id, status: 'DONE' }, 1);
  await ok(c, 'SetStepStatus', { stepId, status: 'RUNNING' }, 1);
  c.advance(5400000);
  await page.goto('http://localhost');
  await page.locator('#plans [data-status=RUNNING] .plan-open').waitFor();
  await page.locator('#plans[data-filtered=true]').waitFor();
  await shot('plans');
  await page.locator('#plans [data-status=RUNNING] .plan-open').click();
  const card = page.locator('.document-step');
  await card.locator('.step-forecast summary').waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await card.getAttribute('data-step-id'), stepId);
  await shot('step');
  await page.keyboard.press('ArrowRight');
  assert.equal(await card.getAttribute('data-step-id'), steps[2].step_id);
  await page.keyboard.press('ArrowLeft');
  await byName('Контекст').click();
  assert.equal(await card.count(), 0);
  assert.match(await page.locator('.context-card').innerText(), /Сохранить настройки/);
  await byName('К этапу').click();
  await page.locator('.deck-viewport').focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await card.getAttribute('data-step-id'), steps[0].step_id);
  await page.setViewportSize({ width: 390, height: 844 });
  const session = await page.context().newCDPSession(page);
  const box = await card.locator('.plan-prose').boundingBox();
  async function touch(type, x, y=box.y+10) {
    await session.send('Input.dispatchTouchEvent', {
      type, touchPoints: x ? [{ x, y }] : [],
    });
  }
  await touch('touchStart', 285);
  await touch('touchMove', 95);
  await touch('touchEnd');
  await page.locator('.document-step[data-step-id="' + stepId + '"]').waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await shot('mobile');
  await byName('Признаки').click();
  await byName('Редактировать').click();
  const dialog = page.getByRole('dialog');
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await dialog.getByLabel('Готовая основа', { exact: true }).selectOption('3');
  const chosen=dialog.locator('.feature-picker span').filter({hasText:'Достаточно выполнить готовое решение'});
  assert(await chosen.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().height>30));
  await shot('edit');
  await dialog.getByText('Условия работы',{exact:true}).click();
  const access=dialog.locator('[name="accessReadiness"]');
  await access.scrollIntoViewIfNeeded();
  assert(await access.evaluate(el=>{
    const box=el.getBoundingClientRect();
    return document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)===el;
  }));
  await dialog.getByText('Обоснования и источники',{exact:true}).click();
  const lastInput=dialog.locator('.proof-fields :is(input,textarea)').last();
  await lastInput.scrollIntoViewIfNeeded();
  assert(await lastInput.evaluate(el=>el.getBoundingClientRect().bottom<=el.closest('dialog').querySelector('footer').getBoundingClientRect().top));
  await byName('Сохранить признаки').click();
  await byName('Повторить').waitFor();
  await byName('Закрыть').click();
  await byName('Признаки').click();
  await byName('Повторить').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  await page.getByText('Признаки сохранены. Прогноз пересчитан.', { exact: true }).waitFor();
  assert.equal((await assessment(stepId)).latestAssessment.payload.context.agentTask.reuseLevel, 3);
  assert.equal((await assessment(steps[0].step_id)).latestAssessment.payload.context.agentTask.reuseLevel, 2);
  await byName('Признаки').click();
  await dialog.getByText('Достаточно выполнить готовое решение', { exact: true }).waitFor();
  await page.setViewportSize({width:320,height:640});
  await byName('Редактировать').click();
  await dialog.getByText('Изменения',{exact:true}).click();
  const components=dialog.locator('.field').filter({has:page.getByRole('heading',{name:'Компоненты',exact:true})});
  await components.getByText('Добавить').click();
  const key=components.getByLabel('Ключ',{exact:true});
  assert(await key.evaluate(el=>el===document.activeElement && el.checkVisibility()));
  await components.locator('summary').first().click();
  await byName('Сохранить признаки').click();
  await dialog.getByText('Заполните поле «Ключ».',{exact:true}).waitFor();
  assert(await key.evaluate(el=>el===document.activeElement && el.checkVisibility()));
  await shot('validation-320');
  await key.fill('profile');
  await components.getByLabel('Обоснование',{exact:true}).fill('Изменения затрагивают экран профиля.');
  await byName('Сохранить признаки').click();
  await dialog.waitFor({state:'hidden'});
  assert.equal((await assessment(stepId)).latestAssessment.payload.context.agentTask.components[0].key,'profile');
  assert.equal((await mcp(c, 'GetSavedEstimate', { planId: PLAN })).value.result.structuredContent.remaining.steps[1].stepActiveMs, 5400000);
  await byName('Предыдущая карточка').click();
  await page.evaluate(()=>scrollTo(0,1300));
  assert((await page.locator('.deck-controls').boundingBox()).y<0);
  await touch('touchStart',60,310);
  await touch('touchMove',265,310);
  await touch('touchEnd');
  await page.locator('.context-card').waitFor();
  const deck=(await page.locator('.deck-controls').boundingBox());
  assert(deck.y>=0 && deck.y<80,'a swipe from a long card reveals the start of the next one');
  await page.locator('[data-view="plans"]').click();
  await page.getByRole('button', { name: 'Аналитика за месяц', exact: true }).click();
  await byName('Признаки').click();
  await byName('Заполнить признаки').click();
  await dialog.locator('fieldset').waitFor();
  await dialog.evaluate(el => {
    const fill = (name, value) => {
      const field = el.querySelector('[name="'+name+'"]');
      field.value = value;
      field.dispatchEvent(new Event('input',{bubbles:true}));
      field.dispatchEvent(new Event('change',{bubbles:true}));
    };
    fill('workUnits[0].id','review');
    fill('workUnits[0].description','Сверить итоговый отчёт');
    fill('workUnits[0].evidence','План требует анализа итогов за месяц.');
    for (const field of el.querySelectorAll('[name^="evidence."],[name^="unknownReasons."]'))
      fill(field.name, 'Основание в описании этапа проверки месячной аналитики.');
  });
  await byName('Сохранить признаки').click();
  await dialog.waitFor({state:'hidden'});
  const created=posts.at(-1);
  assert.equal(created.expectedVersion,0);
  const initial=await mcp(c,'GetTaskAssessment',{planId:created.payload.planId,stepId:created.payload.stepId});
  assert.equal(initial.value.result.structuredContent.assessmentReadiness.status,'READY');
  assert.deepEqual(errors, []);
  console.log('Step carousel, touch, keyboard, editor, exact retry, latest features and measured time passed.');
} finally {
  await browser.close();
  c.close();
}
