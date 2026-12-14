import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyPlanContext as context, upgradeToSteps, ok, running, PLAN, OWNER } from './fixtures/tracker-db.mjs';
import { executeAtlmRevisionTool } from '../worker/atlm/revisions.js';

test('a frozen snapshot retains a measured stage independently of the plan and an exact retry', async () => {
  const c = context();
  try {
    const { stepId } = await running(c);
    c.advance(250);
    await ok(c, 'SetStepStatus', { stepId, status: 'DONE' }, 2);
    c.advance(750);
    await ok(c, 'FinishPlan', { planId: PLAN }, 1);
    assert.equal(c.db.sqlite.prepare('SELECT sum(end_ms-start_ms) AS ms FROM work_intervals').get().ms, 1000);
    const commandId = crypto.randomUUID();
    const run = (args) =>
      executeAtlmRevisionTool(
        c.db,
        { ownerId: OWNER },
        'CreateTrainingSnapshot',
        { schemaVersion: 1, ...args },
        c.now(),
        c.now,
      );
    upgradeToSteps(c);
    const snap = await run({ mode: 'create', commandId });
    assert.equal(snap.stepSnapshotId, 'step:' + commandId);
    const rows = await run({ mode: 'read', view: 'rows', snapshotId: snap.stepSnapshotId, limit: 10 });
    assert.deepEqual(
      rows.rows.map((r) => [r.planId, r.stepId, r.actualMs, r.measurementQuality]),
      [[PLAN, stepId, 250, 'COMPLETE']],
    );
    assert.equal(rows.rows[0].reason, 'MISSING_STEP_ASSESSMENT');
    assert.equal((await run({ mode: 'create', commandId })).stepSnapshotId, snap.stepSnapshotId);
  } finally {
    c.close();
  }
});
