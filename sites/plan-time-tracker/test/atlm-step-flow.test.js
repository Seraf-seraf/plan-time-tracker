import test from 'node:test';
import assert from 'node:assert/strict';
import {
  context,
  ok,
  call,
  command,
  mcp,
  atlmAssessment,
  taskV4,
  PLAN,
  migrations,
  migration,
  assessForStart,
} from './fixtures/tracker-db.mjs';
import { aggregateSteps, normalizeSchedule } from '../worker/atlm/step-aggregation.js';

const markdown =
  '# Выпуск\nОбщие требования\n\n## Этап 1. Анализ\nНайти причину.\n\n## Этап 2. Правка\nИсправить текст.';
async function create(c, extra = {}) {
  await ok(c, 'CreatePlan', {
    planId: PLAN,
    title: 'Выпуск',
    planText: markdown,
    planCreatedAt: { precision: 'dateOnly', on: '2026-01-01', timeZone: 'UTC' },
    ...extra,
  });
  return c.db.sqlite
    .prepare('SELECT step_id FROM plan_steps ORDER BY ordinal')
    .all()
    .map((r) => r.step_id);
}
async function stageInput(c, stepId) {
  const ctx = (await mcp(c, 'GetTaskAssessment', { planId: PLAN, stepId })).value.result.structuredContent;
  return atlmAssessment(c, PLAN, taskV4(), {
    stepId,
    expectedRequirementsDigest: ctx.currentRequirementsDigest,
    predictionRequest: { method: 'ATLM', methodVersion: 1 },
  });
}
async function progress(c) {
  return (await call(c, '/api/tracker/plans/' + PLAN + '/execution')).value;
}

test('STEP accepts two independent v4 inputs and identifies only the edited or added stage', async (t) => {
  const c = context();
  t.after(() => c.close());
  const [a, b] = await create(c, { observationUnit: 'STEP' });
  const aInput = await stageInput(c, a),
    bInput = await stageInput(c, b);
  const id = crypto.randomUUID();
  const saved = await command(c, 'RecordAssessment', aInput, 0, id);
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal((await command(c, 'RecordAssessment', aInput, 0, id)).value.replayed, true);
  await ok(c, 'RecordAssessment', bInput, 0);
  assert.equal((await progress(c)).plan.assessmentReadiness.status, 'READY');
  const cards = (await call(c, '/api/plans?view=cards')).value;
  assert.equal(cards.plans[0].assessmentReadiness.status, 'READY');
  const current = (await mcp(c, 'GetTaskAssessment', { planId: PLAN, stepId: a })).value.result
    .structuredContent;
  assert.equal(current.requirements.plan.preamble, '# Выпуск\nОбщие требования\n\n');
  await ok(
    c,
    'UpdatePlanMetadata',
    { planId: PLAN, stepEdits: [{ stepId: b, markdown: '## Этап 2. Правка\nИсправить новый текст.' }] },
    0,
  );
  const updated = await progress(c);
  assert.deepEqual(updated.plan.assessmentReadiness.missingStepIds, [b]);
  assert.equal((await stageInput(c, a)).expectedRequirementsDigest, aInput.expectedRequirementsDigest);
  await ok(
    c,
    'UpdatePlanMetadata',
    { planId: PLAN, planText: markdown + '\n\n## Этап 3. Проверка\nСверить текст.' },
    1,
  );
  assert.equal((await progress(c)).plan.assessmentReadiness.missingStepIds.length, 1);
});
test('new plans require only step assessments and cannot switch to PLAN', async (t) => {
  const c = context();
  t.after(() => c.close());
  const ids = await create(c);
  assert.equal((await progress(c)).plan.observationUnit, 'STEP');
  await ok(
    c,
    'UpdatePlanMetadata',
    { planId: PLAN, observationUnit: 'STEP', schedule: { mode: 'SEQUENTIAL' } },
    0,
  );
  const v = await progress(c);
  assert.equal(v.plan.observationUnit, 'STEP');
  assert.deepEqual(v.plan.assessmentReadiness.missingStepIds, ids);
  const rejected = await command(c, 'CreatePlan', {
    planId: crypto.randomUUID(), title: 'План', planText: markdown, observationUnit: 'PLAN',
    planCreatedAt: { precision: 'dateOnly', on: '2026-01-01', timeZone: 'UTC' },
  });
  assert.equal(rejected.value.error.code, 'VALIDATION_ERROR');
  const switchBack = await command(c, 'UpdatePlanMetadata', { planId: PLAN, observationUnit: 'PLAN' }, 1);
  assert.equal(switchBack.value.error.code, 'VALIDATION_ERROR');
  const whole = await command(c, 'RecordAssessment', await atlmAssessment(c), 0);
  assert.equal(whole.value.error.code, 'VALIDATION_ERROR');
  assert.equal((await progress(c)).plan.observationUnit, 'STEP');
});
test('aggregation follows a common method across serial, concurrent and staggered steps', () => {
  const steps = [10, 8].map((pointMs, i) => ({
    stepId: crypto.randomUUID(),
    ordinal: i + 1,
    forecastsByEngine: { RIDGE: { pointMs } },
  }));
  const schedule = (offset) =>
    normalizeSchedule(
      { mode: 'GROUPS', groups: [[{ ordinal: 1 }, { ordinal: 2, offsetMs: offset }]] },
      steps,
    );
  assert.equal(aggregateSteps(steps, { mode: 'SEQUENTIAL' }).pointMs, 18);
  assert.equal(aggregateSteps(steps, schedule(0)).pointMs, 10);
  assert.equal(aggregateSteps(steps, schedule(4)).pointMs, 12);
  const unknown = aggregateSteps(steps, { mode: 'UNKNOWN' });
  assert.deepEqual([unknown.pointMs, unknown.lowerBoundMs, unknown.upperBoundMs], [null, 10, 18]);
  assert.throws(() =>
    normalizeSchedule({ mode: 'GROUPS', groups: [[{ ordinal: 1 }, { ordinal: 1 }]] }, steps),
  );
  assert.deepEqual(
    aggregateSteps(steps, schedule(4), 'OLS').missingStepIds,
    steps.map((s) => s.stepId),
  );
});
test('a STEP plan starts once without a fitted point, retains its frozen inputs through pause and completion', async (t) => {
  const c = context();
  t.after(() => c.close());
  const ids = await create(c, { observationUnit: 'STEP', schedule: { mode: 'SEQUENTIAL' } });
  const args = { planId: PLAN },
    estimate = async () => (await mcp(c, 'GetSavedEstimate', args)).value.result.structuredContent;
  await ok(c, 'RecordAssessment', await stageInput(c, ids[0]), 0);
  assert.equal((await command(c, 'StartPlan', args, 0)).value.error.code, 'ASSESSMENT_REQUIRED');
  await ok(c, 'RecordAssessment', await stageInput(c, ids[1]), 0);
  const before = await estimate();
  assert.equal(before.assessmentReadiness.status, 'READY');
  const id = crypto.randomUUID(),
    started = await command(c, 'StartPlan', args, 0, id);
  assert.equal(started.status, 200, JSON.stringify(started.value));
  assert.equal((await command(c, 'StartPlan', args, 0, id)).value.replayed, true);
  const frozen = await estimate();
  assert.equal(frozen.source, 'FROZEN_INPUT');
  assert.equal(frozen.serverEstimation.pointMs, null);
  await ok(c, 'SetStepStatus', { stepId: ids[0], status: 'RUNNING' }, 1);
  c.advance(10);
  await ok(c, 'SetStepStatus', { stepId: ids[1], status: 'RUNNING' }, 1);
  c.advance(10);
  await ok(c, 'PausePlan', args, 1);
  c.advance(1000);
  await ok(c, 'ResumePlan', args, 2);
  assert.deepEqual(
    (await estimate()).remaining.steps.map((r) => r.stepActiveMs),
    [20, 10],
  );
  for (const stepId of ids) await ok(c, 'SetStepStatus', { stepId, status: 'DONE' }, 2);
  await ok(c, 'FinishPlan', args, 3);
  const final = await estimate();
  assert.deepEqual(final.steps, frozen.steps);
  assert.equal(final.remaining.pointMs, 0);
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM atlm_step_starts').get().n, 1);
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM plan_estimation_inputs').get().n, 0);
  const snap = (
    await mcp(c, 'CreateTrainingSnapshot', {
      schemaVersion: 1,
      mode: 'create',
      commandId: crypto.randomUUID(),
    })
  ).value.result.structuredContent;
  const rows = (
    await mcp(c, 'CreateTrainingSnapshot', {
      schemaVersion: 1,
      mode: 'read',
      view: 'rows',
      snapshotId: snap.stepSnapshotId,
    })
  ).value.result.structuredContent;
  assert.deepEqual(
    rows.rows.map((r) => [r.featureOrigin, r.reason, r.actualMs]),
    [
      ['NATIVE_PLANNED', null, 20],
      ['NATIVE_PLANNED', null, 10],
    ],
  );
});
test('a concurrent stage revision at first start is rejected before the timer opens', async (t) => {
  const c = context();
  t.after(() => c.close());
  const ids = await create(c, { observationUnit: 'STEP' });
  const inputs = await Promise.all(ids.map((stepId) => stageInput(c, stepId)));
  for (const input of inputs) await ok(c, 'RecordAssessment', input, 0);
  const prepare = c.db.prepare.bind(c.db);
  let raced = false;
  c.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (
      !raced &&
      sql.includes('INSERT OR IGNORE INTO command_receipts') &&
      sql.includes("THEN 'VERSION_CONFLICT' ELSE ?")
    ) {
      const bind = statement.bind.bind(statement);
      statement.bind = (...args) => {
        const bound = bind(...args),
          run = bound.run.bind(bound);
        bound.run = async () => {
          raced = true;
          await ok(c, 'RecordAssessment', { ...inputs[0], reason: 'Уточнена оценка' }, 1);
          return run();
        };
        return bound;
      };
    }
    return statement;
  };
  const failed = await command(c, 'StartPlan', { planId: PLAN }, 0);
  assert.equal(raced, true);
  assert.equal(failed.value.error.code, 'ASSESSMENT_CONTEXT_CHANGED');
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM work_intervals').get().n, 0);
  await ok(c, 'StartPlan', { planId: PLAN }, 0);
  const frozen = (await mcp(c, 'GetSavedEstimate', { planId: PLAN })).value.result.structuredContent;
  assert.equal(frozen.steps[0].revision, 2);
});

test('rolling upgrade serves PLAN on schema 0031 and enables STEP after the ordered migrations', async (t) => {
  const before = migrations.indexOf('0032_atlm_step_dataset.sql'),
    c = context(before);
  t.after(() => c.close());
  const info = async () =>
    (await mcp(c, 'GetTrackerInfo', {})).value.result.structuredContent.assessments.atlm;
  assert.deepEqual((await info()).observationUnits, ['PLAN']);
  const ids = await create(c);
  const old = await progress(c);
  assert.equal(old.plan.observationUnit, 'PLAN');
  assert.equal(old.steps[0].step_id, ids[0]);
  const blocked = await command(c, 'UpdatePlanMetadata', { planId: PLAN, observationUnit: 'STEP' }, 0);
  assert.equal(blocked.value.error.code, 'STEP_SCHEMA_PENDING');
  await assessForStart(c);
  await ok(c, 'StartPlan', { planId: PLAN }, 0);
  for (const name of migrations.slice(before)) c.db.sqlite.exec(migration(name));
  assert.deepEqual((await info()).observationUnits, ['STEP']);
  assert.equal((await info()).defaultObservationUnit, 'STEP');
  const saved = (await mcp(c, 'GetSavedEstimate', { planId: PLAN })).value.result.structuredContent;
  assert.equal(saved.source, 'FROZEN_INPUT');
  assert.equal((await progress(c)).plan.status, 'RUNNING');
  const step = { planId: PLAN, stepId: ids[0] };
  const input = await stageInput(c, step.stepId);
  const read = async () => (await mcp(c, 'GetTaskAssessment', step)).value.result.structuredContent;
  assert.equal((await read()).latestAssessment, null);
  const noPermission = await mcp(c, 'SaveTaskAssessment', {
    schemaVersion: 1, commandId: crypto.randomUUID(), expectedVersion: 0, payload: input,
  });
  assert.equal(noPermission.value.result.isError, true);
  c.advance(5000);
  await ok(c, 'RecordAssessment', { ...input, userDirected: true }, 0);
  const latest = (await read()).latestAssessment;
  assert.equal(latest.serverEstimation.forecastScope, 'STEP_REVISION');
  assert.equal((await progress(c)).plan.activeMs, 5000);
  assert.deepEqual((await mcp(c, 'GetSavedEstimate', { planId: PLAN })).value.result.structuredContent.serverEstimation,
    saved.serverEstimation);
});

test('an unstarted legacy plan must move to STEP before its first start', async (t) => {
  const before = migrations.indexOf('0032_atlm_step_dataset.sql');
  const c = context(before);
  t.after(() => c.close());
  const ids = await create(c);
  await assessForStart(c);
  for (const name of migrations.slice(before)) c.db.sqlite.exec(migration(name));
  const blocked = await command(c, 'StartPlan', { planId: PLAN }, 0);
  assert.equal(blocked.value.error.code, 'ASSESSMENT_REQUIRED');
  await ok(c, 'UpdatePlanMetadata', { planId: PLAN, observationUnit: 'STEP' }, 0);
  for (const id of ids) await ok(c, 'RecordAssessment', await stageInput(c, id), 0);
  await ok(c, 'StartPlan', { planId: PLAN }, 1);
  assert.equal((await progress(c)).plan.status, 'RUNNING');
});

test('manual STEP revisions preserve timers, baseline and the provenance of later training inputs', async (t) => {
  const c = context();
  t.after(() => c.close());
  const planId = PLAN;
  const [stepId, other] = await create(c, { schedule: { mode: 'SEQUENTIAL' } });
  const input = await stageInput(c, stepId);
  const read = async () => (await mcp(c, 'GetTaskAssessment', { planId, stepId })).value.result.structuredContent;
  const estimate = async () => (await call(c, '/api/tracker/plans/' + planId + '/estimate')).value;
  const write = (payload, expectedVersion, commandId = crypto.randomUUID()) =>
    mcp(c, 'SaveTaskAssessment', { schemaVersion: 1, commandId, expectedVersion, payload });
  await ok(c, 'RecordAssessment', input, 0);
  await ok(c, 'RecordAssessment', await stageInput(c, other), 0);
  const first = await read();
  assert.equal(first.latestAssessment.revision, 1);
  assert.deepEqual(first.latestAssessment.payload.context.agentTask, input.context.agentTask);
  const revised = { ...input, reason: 'Исправлено число проверок' };
  const denied = await write(revised, 1);
  assert.equal(denied.value.result.isError, true);
  assert.equal((await write({ ...input, assessmentId: crypto.randomUUID() }, 0)).value.result.isError, true);
  assert.equal((await read()).latestAssessment.revision, 1);
  delete revised.reason;
  revised.userDirected = true;
  const update = async (version) => {
    revised.context.agentTask.requiredReviewPasses = version;
    const id = crypto.randomUUID();
    const response = await write(revised, version, id);
    assert.equal(response.value.result.isError, undefined, JSON.stringify(response.value));
    assert.equal((await write(revised, version, id)).value.result.structuredContent.replayed, true);
    assert.equal((await write(revised, version)).value.result.isError, true);
    const latest = (await read()).latestAssessment;
    assert.equal(latest.revision, version + 1);
    assert.equal(Object.hasOwn(latest.payload, 'userDirected'), false);
    assert.equal(latest.payload.context.agentTask.requiredReviewPasses, version);
    assert.equal(latest.serverEstimation.calculatedAt, c.now());
  };
  await update(1);
  await ok(c, 'StartPlan', { planId }, 0);
  const frozen = await estimate();
  await ok(c, 'SetStepStatus', { stepId, status: 'RUNNING' }, 1);
  c.advance(12345);
  await update(2);
  assert.equal((await estimate()).remaining.steps[0].stepActiveMs, 12345);
  await ok(c, 'PausePlan', { planId }, 1);
  c.advance(5000);
  await update(3);
  await ok(c, 'ResumePlan', { planId }, 2);
  await ok(c, 'SetStepStatus', { stepId, status: 'DONE' }, 2);
  await ok(c, 'SetStepStatus', { stepId: other, status: 'DONE' }, 1);
  await ok(c, 'FinishPlan', { planId }, 3);
  c.advance(2000);
  await update(4);
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM assessment_revisions WHERE step_id=?').get(stepId).n, 1);
  assert.equal(c.db.sqlite.prepare(`
    SELECT count(*) n FROM command_receipts
    WHERE command_type='RecordAssessment' AND payload_json<>'{}'`).get().n, 0);
  const after = await estimate();
  assert.deepEqual(after.steps, frozen.steps);
  assert.equal(after.current.steps[0].revision, 5);
  assert.notEqual(after.current.steps[0].featureDigest, frozen.steps[0].featureDigest);
  assert.equal(after.remaining.steps[0].stepActiveMs, 12345);
  assert.equal(after.remaining.pointMs, 0);
  assert.equal((await progress(c)).plan.activeMs, 12345);
  const snap = (await mcp(c, 'CreateTrainingSnapshot', {
    schemaVersion: 1, mode: 'create', commandId: crypto.randomUUID(),
  })).value.result.structuredContent;
  const data = (await mcp(c, 'CreateTrainingSnapshot', {
    schemaVersion: 1, mode: 'read', view: 'rows', snapshotId: snap.stepSnapshotId,
  })).value.result.structuredContent.rows.find(row => row.stepId === stepId);
  assert.equal(data.featureOrigin, 'RETROSPECTIVE_PLANNED');
  assert.equal(data.assessmentRevision, 5);
  assert.equal(data.actualMs, 12345);
  assert.equal(data.annotationRecordedAt, c.now());
  assert.equal(data.sourceAvailableAt, c.now());
  assert.equal((await command(c, 'RecordAssessment', revised, 5, undefined, 'other-owner')).status, 404);
  await ok(c, 'DeletePlan', { planId }, 4);
  assert.equal((await command(c, 'RecordAssessment', revised, 5)).value.error.code, 'PLAN_DELETED');
});
