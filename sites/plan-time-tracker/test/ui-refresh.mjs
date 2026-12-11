import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { assessForStart, legacyPlanContext as context, OWNER, ok } from './fixtures/tracker-db.mjs';

const modulePath = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(modulePath.startsWith('/') ? pathToFileURL(modulePath).href : modulePath);
const c = context();
c.advance(Date.now() - c.now());
const today = new Date(c.now()).toISOString().slice(0, 10);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
let planRequests = 0, failPlans = false, holdNextPlans = false, releasePlans, plansHeld;
page.on('pageerror', error => errors.push(error.message));
await page.route('**/*', async route => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname === '/api/plans') {
    planRequests++;
    if (failPlans) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Временно недоступно' } }) });
  }
  if (url.origin !== 'http://localhost') return route.abort();
  const response = await c.worker.fetch(new Request(request.url(), {
    method: request.method(), headers: { 'content-type': 'application/json', 'oai-authenticated-user-id': OWNER },
    ...(request.postData() ? { body: request.postData() } : {}),
  }), { DB: c.db });
  const body = await response.text();
  if (url.pathname === '/api/plans' && holdNextPlans) {
    holdNextPlans = false;
    await new Promise(resolve => { releasePlans = resolve; plansHeld(); });
  }
  await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
});
try {
  await page.clock.install({ time: Date.now() });
  await page.goto('http://localhost');
  await page.locator('#plans[data-filtered="true"]').waitFor({ state: "attached" });
  await page.evaluate(() => { window.refreshTestMarker = 'retained'; });
  const created = await ok(c, 'CreatePlan', { title: 'Внешний план для обновления', planText: '# План\n\n## Этап 1. Проверка\nРезультат', planCreatedAt: { precision: 'dateOnly', on: today, timeZone: 'UTC' } });
  await page.locator('[data-view="plans"]').click();
  await page.locator('#plans [data-plan-id="' + created.planId + '"]').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.refreshTestMarker), 'retained', 'navigation does not reload the document');
  await page.locator('#plans [data-plan-id="' + created.planId + '"] .plan-open').click();
  await page.locator('[data-tracker-panel]').waitFor();
  const title = page.locator('[data-tracker-form="plan-metadata"] input[aria-label="Название плана"]');
  await page.locator('.plan-metadata > summary').click();
  await title.fill('Несохранённый черновик');
  await ok(c, 'UpdatePlanMetadata', { planId: created.planId, title: 'Изменено извне' }, 0);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(100);
  assert.equal(await title.inputValue(), 'Несохранённый черновик');
  await title.blur();
  await page.locator('#planDetail h2').getByText('Изменено извне').waitFor({ timeout: 5000 });
  assert.equal(await title.inputValue(), 'Несохранённый черновик', 'refresh preserves unsaved fields');
  const beforePoll = planRequests;
  await page.clock.fastForward(31000);
  await page.waitForFunction(count => window.refreshTestMarker === 'retained' && document.querySelector('#view-detail:not(.hidden)'), beforePoll);
  await page.waitForTimeout(100);
  assert(planRequests > beforePoll, 'visible page refreshes periodically');
  await assessForStart(c, created.planId);
  await ok(c, 'StartPlan', { planId: created.planId }, 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => document.querySelector('#planDetail')?.dataset.planStatus === 'RUNNING');
  const step = c.db.sqlite.prepare('SELECT step_id FROM plan_steps WHERE plan_id=?').get(created.planId);
  await ok(c, 'SetStepStatus', { stepId: step.step_id, status: 'DONE' }, 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.tracker-card-status').getByText('Завершён', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await title.inputValue(), 'Несохранённый черновик', 'step refresh preserves drafts');
  await page.waitForTimeout(500);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  const beforeHidden = planRequests;
  await page.clock.fastForward(61000);
  await page.waitForTimeout(100);
  assert.equal(planRequests, beforeHidden, 'hidden page does not poll');
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(200);
  assert(planRequests > beforeHidden, 'returning to the tab refreshes plans');
  await page.waitForTimeout(500);
  failPlans = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#automaticRefreshNotice').getByText(/Не удалось обновить/).waitFor();
  assert.equal(await title.inputValue(), 'Несохранённый черновик', 'failed refresh keeps the current data');
  failPlans = false;
  await page.locator('#automaticRefreshNotice button').click();
  await page.locator('#automaticRefreshNotice').waitFor({ state: 'detached' });
  await page.locator('[data-view="overview"]').click();
  await page.waitForTimeout(600);
  const held = new Promise(resolve => { plansHeld = resolve; });
  holdNextPlans = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await held;
  const later = await ok(c, 'CreatePlan', { title: 'План после задержанного ответа', planCreatedAt: { precision: 'dateOnly', on: today, timeZone: 'UTC' } });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  releasePlans();
  await page.locator('#recent [data-plan-id="' + later.planId + '"]').waitFor({ timeout: 5000 });
  assert.deepEqual(errors, []);
  console.log('UI refresh navigation passed');
} finally {
  await browser.close();
  c.close();
}
