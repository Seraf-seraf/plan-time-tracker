import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { materializeAtlmRevisionFile } from '../worker/atlm/revision-files.js';
import { readAtlmTeacherDataset, summarizeAtlmTeacherMode } from '../worker/atlm/teacher-dataset.js';
import { createWorker } from '../worker/index.js';
import { teacherAnnotation } from './fixtures/atlm-revisions.mjs';
import { atlmAssessment, call, completeAtlm, legacyPlanContext as context, upgradeToSteps, mcp, ok, OWNER, plannedAtlm, taskV4 } from './fixtures/tracker-db.mjs';

const SNAPSHOT = 'CreateTrainingSnapshot';
const SAVE_DATASET = 'SaveDatasetRevision';
const DATASET = 'GetDatasetRevision';
const REGISTER = 'RegisterModelRevision';
const MODELS = 'ListModelRevisions';
const ACTIVATE = 'ActivateModelRevision';
const OTHER = 'revision-another-owner';
const PART_BYTES = 49_152;
const RETRY_LIMIT = 30;
const SITE_ROOT = fileURLToPath(new URL('..', import.meta.url));

function setup(t) {
  const c = context();
  t.after(() => c.close());
  return c;
}

function sha256(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

async function rpc(c, name, args, owner = OWNER) {
  const response = await mcp(c, name, { schemaVersion: 1, ...args }, owner);
  assert.equal(response.status, 200, JSON.stringify(response.value));
  assert.ok(response.value.result?.structuredContent, JSON.stringify(response.value));
  return response.value.result;
}

function accepted(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
}

async function tool(c, name, args, owner) {
  return accepted(await rpc(c, name, args, owner));
}

function refused(result, code) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent.code, code, JSON.stringify(result));
  return result.structuredContent;
}

async function expectError(c, name, args, code, owner) {
  return refused(await rpc(c, name, args, owner), code);
}

const snapshotArgs = (commandId = crypto.randomUUID()) => ({ mode: 'create', commandId });
const snapshotRead = (snapshotId, view, args = {}) => ({ mode: 'read', snapshotId, view, ...args });

async function download(c, name, selector, owner) {
  let state;
  for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) {
    state = await tool(c, name, { ...selector, view: 'download' }, owner);
    if (state.state === 'READY') break;
    assert.equal(state.state, 'MATERIALIZING');
  }
  assert.equal(state.state, 'READY');
  const { file } = state;
  assert.equal(file.partSize, PART_BYTES);
  assert.equal(file.encoding, 'base64');
  const parts = [];
  for (let partIndex = 0; partIndex < file.partCount; partIndex++) {
    const result = await rpc(c, name, { ...selector, view: 'filePart', partIndex }, owner);
    const part = accepted(result);
    assert.equal(part.partIndex, partIndex);
    assert.equal(part.fileSha256, file.sha256);
    assert.equal(result.content.some((item) => item.text?.includes(part.contentBase64)), false);
    parts.push(Buffer.from(part.contentBase64, 'base64'));
  }
  const bytes = Buffer.concat(parts);
  assert.equal(bytes.byteLength, file.byteLength);
  assert.equal(sha256(bytes), file.sha256);
  return { bytes, file, value: JSON.parse(bytes) };
}

async function upload(c, name, args, value, owner) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const input = {
    ...args, commandId: args.commandId ?? crypto.randomUUID(),
    file: { sha256: sha256(bytes), byteLength: bytes.byteLength },
  };
  const prepared = await tool(c, name, { ...input, phase: 'prepare' }, owner);
  assert.equal(prepared.state, 'UPLOADING');
  for (let start = 0, partIndex = 0; start < bytes.length; start += PART_BYTES, partIndex++) {
    const contentBase64 = bytes.subarray(start, start + PART_BYTES).toString('base64');
    await tool(c, name, { ...input, phase: 'putPart', partIndex, contentBase64 }, owner);
  }
  return { ...input, phase: 'commit' };
}

async function commit(c, name, args, owner) {
  let result;
  for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) {
    result = await rpc(c, name, args, owner);
    if (result.structuredContent.state !== 'VALIDATING') return result;
  }
  throw new Error(name + ' did not resolve VALIDATING: ' + JSON.stringify(result));
}

async function completed(c, elapsedMs, task) {
  const plan = await plannedAtlm(c, crypto.randomUUID(), task);
  await completeAtlm(c, plan, elapsedMs);
  c.advance(1);
  return plan;
}

function beforeBatch(c, table, effect) {
  const original = c.db.batch;
  const insert = new RegExp('insert(?: or [a-z_]+)? into\\s+' + table + '\\b', 'i');
  let calls = 0;
  c.db.batch = async function(statements) {
    if (!calls && statements.some((statement) => insert.test(statement.sql))) {
      calls++;
      await effect();
    }
    return original.call(this, statements);
  };
  return {
    calls: () => calls,
    restore: () => { c.db.batch = original; },
  };
}

function annotations(snapshot, parentDatasetRevisionId = null) {
  return {
    schemaVersion: 1, contract: 'atlm-teacher-annotations',
    snapshotId: snapshot.snapshotId, parentDatasetRevisionId,
    rows: snapshot.rows.map((row, index) => row.source.status === 'AVAILABLE'
      && row.source.planStatus === 'COMPLETED' && row.source.deletedAt === null
      ? teacherAnnotation(row.rowId, 'group-' + index)
      : { rowId: row.rowId, groupId: null, eligibility: 'EXCLUDED',
        reasons: ['SOURCE_NOT_USABLE'], annotation: null }),
  };
}

async function save(c, document, owner) {
  const { snapshotId, parentDatasetRevisionId } = document;
  const args = await upload(c, SAVE_DATASET, { snapshotId, parentDatasetRevisionId }, document, owner);
  return { args, saved: accepted(await commit(c, SAVE_DATASET, args, owner)) };
}

async function capture(c) {
  const { snapshotId } = await tool(c, SNAPSHOT, snapshotArgs());
  return (await download(c, SNAPSHOT, { mode: 'read', snapshotId })).value;
}

test('snapshot freezes completed plan identity and timing evidence without an observation', async (t) => {
  const c = setup(t);
  const missing = await completed(c, 2_000);
  const deleted = await completed(c, 3_000);
  await ok(c, 'DeletePlan', { planId: deleted.planId }, 2);
  const db = c.db.sqlite;
  const removeJob = db.prepare('DELETE FROM estimation_jobs WHERE owner_id=? AND plan_id=?');
  const countSamples = db.prepare('SELECT count(*) AS n FROM estimation_samples WHERE owner_id=? AND plan_id=?');
  for (const { planId } of [missing, deleted]) {
    assert.equal(removeJob.run(OWNER, planId).changes, 1);
    assert.equal(countSamples.get(OWNER, planId).n, 0);
  }

  const snapshot = await capture(c);
  const rows = new Map(snapshot.rows.map((row) => [row.planId, row]));
  const row = rows.get(missing.planId);
  assert.equal(row.rowId, missing.planId);
  assert.equal(row.rawEligibility, 'EXCLUDED');
  assert.deepEqual(row.rawReasons, ['SOURCE_NOT_OBSERVED']);
  assert.equal(row.source.planId, missing.planId);
  assert.equal(row.source.planStatus, 'COMPLETED');
  assert.equal(row.source.deletedAt, null);
  assert.equal(row.source.sourceGeneration, 0);
  assert.equal(row.source.status, 'UNAVAILABLE');
  assert.equal(row.source.sourceDigest, null);
  assert.equal(row.source.sourceAvailableAt, null);
  assert.equal(row.source.actualMs, null);
  assert.equal(row.source.finishedAt - row.source.firstStartedAt, 2_000);

  const { intervals, journal, outcome } = row.evidence;
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].startMs, row.source.firstStartedAt);
  assert.equal(intervals[0].endMs, row.source.finishedAt);
  const start = journal.find((item) => item.eventType === 'StartPlan');
  const finish = journal.find((item) => item.eventType === 'FinishPlan');
  assert.equal(start.occurredAt, row.source.firstStartedAt);
  assert.equal(finish.occurredAt, row.source.finishedAt);
  assert.equal(outcome.commandId, finish.commandId);
  assert.equal(outcome.finishedAt, row.source.finishedAt);
  assert(row.source.evidenceRefs.some((item) => item.kind === 'COMMAND' && item.id === finish.commandId));
  assert.equal(countSamples.get(OWNER, missing.planId).n, 0);

  const excluded = rows.get(deleted.planId);
  assert.equal(excluded.source.planStatus, 'COMPLETED');
  assert(excluded.source.deletedAt !== null);
  assert.equal(excluded.rawEligibility, 'EXCLUDED');
  assert.deepEqual(excluded.rawReasons, ['PLAN_DELETED', 'SOURCE_NOT_OBSERVED']);
});

test('snapshot source repair requeues safely and verifies old measurements from the original journal', async (t) => {
  const c = setup(t);
  const healthy = await completed(c, 1_000);
  await capture(c);
  const missing = await completed(c, 2_000);
  await ok(c, 'UpdatePlanMetadata', { planId: missing.planId, title: 'Verified source update' }, 2);
  const sourceChangedAt = c.now();
  c.advance(10);
  const failed = await completed(c, 3_000);
  const pending = await completed(c, 4_000);
  const protectedPlan = await completed(c, 5_000);
  const badJournal = await completed(c, 6_000);
  const deleted = await completed(c, 7_000);
  await ok(c, 'DeletePlan', { planId: deleted.planId }, 2);
  const unfinished = await plannedAtlm(c, crypto.randomUUID());
  const unknown = crypto.randomUUID();
  const db = c.db.sqlite;
  db.prepare('UPDATE work_intervals SET start_ms=start_ms+1 WHERE owner_id=? AND plan_id=?')
    .run(OWNER, badJournal.planId);
  const removeJob = db.prepare('DELETE FROM estimation_jobs WHERE owner_id=? AND plan_id=?');
  for (const plan of [missing, protectedPlan, badJournal]) {
    assert.equal(removeJob.run(OWNER, plan.planId).changes, 1);
  }
  const jobFor = db.prepare('SELECT * FROM estimation_jobs WHERE owner_id=? AND plan_id=?');
  db.prepare(`UPDATE estimation_jobs SET status='FAILED',attempts=4,last_error='SOURCE_REFRESH_FAILED'
    WHERE owner_id=? AND plan_id=?`).run(OWNER, failed.planId);
  const failure = jobFor.get(OWNER, failed.planId);
  const healthyJob = jobFor.get(OWNER, healthy.planId);
  const pendingJob = jobFor.get(OWNER, pending.planId);
  const issued = db.prepare('SELECT forecast_json FROM plan_estimation_inputs WHERE owner_id=? AND plan_id=?');
  const forecastBefore = issued.get(OWNER, missing.planId);

  db.prepare(`INSERT INTO estimation_model_revisions(owner_id,model_revision_id,origin,method_version,feature_version,
    registered_at,artifact_json,manifest_json,provenance_json,fit_count,source_count,supported)
    VALUES(?,'supported-source','IMPORTED','agent-v5-operations','agent-task-v4',?,'{}','[]','{}',1,1,1)`)
    .run(OWNER, c.now());
  db.prepare(`INSERT INTO estimation_model_revision_sources(owner_id,model_revision_id,plan_id,source_generation,ordinal)
    VALUES(?,'supported-source',?,0,0)`).run(OWNER, protectedPlan.planId);
  const protectedSource = db.prepare("SELECT source_problem FROM estimation_serving_models WHERE owner_id=? AND model_id='supported-source'");
  assert.equal(protectedSource.get(OWNER).source_problem, null);

  const requested = [
    [missing.planId, 'QUEUED'], [failed.planId, 'REQUEUED'], [pending.planId, 'ALREADY_PENDING'],
    [healthy.planId, 'SOURCE_ALREADY_OBSERVED'], [protectedPlan.planId, 'PROTECTED_MODEL_SOURCE'],
    [badJournal.planId, 'QUEUED'], [deleted.planId, 'NOT_APPLICABLE'], [unfinished.planId, 'NOT_APPLICABLE'],
    [unknown, 'PLAN_NOT_FOUND'],
  ];
  const command = { mode: 'repair', commandId: crypto.randomUUID(), planIds: requested.map(([planId]) => planId) };
  await expectError(c, SNAPSHOT, { ...command, planIds: [missing.planId, missing.planId] }, 'VALIDATION_ERROR');
  const outsideOwner = await tool(c, SNAPSHOT, { ...command, planIds: [missing.planId] }, OTHER);
  assert.deepEqual(outsideOwner.rows, [{ planId: missing.planId, status: 'PLAN_NOT_FOUND' }]);
  const simultaneous = await Promise.all([tool(c, SNAPSHOT, command), tool(c, SNAPSHOT, command)]);
  const repaired = simultaneous.find((result) => !result.replayed);
  assert.ok(repaired);
  assert.equal(simultaneous.filter((result) => result.replayed).length, 1);
  assert.equal(repaired.state, 'REPAIR_QUEUED');
  assert.deepEqual(repaired.rows, requested.map(([planId, status]) => ({ planId, status })));
  assert.deepEqual(await tool(c, SNAPSHOT, command), { ...repaired, replayed: true });
  await expectError(c, SNAPSHOT, { ...command, planIds: [healthy.planId] }, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(jobFor.get(OWNER, missing.planId).source_changed_at, sourceChangedAt);
  assert.deepEqual(jobFor.get(OWNER, healthy.planId), healthyJob);
  assert.deepEqual(jobFor.get(OWNER, pending.planId), pendingJob);
  const requeued = jobFor.get(OWNER, failed.planId);
  assert.equal(requeued.generation, failure.generation);
  assert.equal(requeued.source_changed_at, failure.source_changed_at);
  assert.equal(requeued.attempts, 0);
  assert.equal(requeued.last_error, null);
  assert.equal(jobFor.get(OWNER, protectedPlan.planId), undefined);
  assert.equal(protectedSource.get(OWNER).source_problem, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_samples WHERE owner_id=? AND plan_id=?')
    .get(OWNER, missing.planId).n, 0);

  const snapshot = await capture(c);
  const rows = new Map(snapshot.rows.map((row) => [row.planId, row]));
  assert.equal(rows.get(missing.planId).source.actualMs, 2_000);
  assert.equal(rows.get(missing.planId).source.sourceAvailableAt, sourceChangedAt);
  assert.equal(rows.get(failed.planId).source.actualMs, 3_000);
  assert.ok(rows.get(badJournal.planId).rawReasons.includes('INCOMPLETE_MEASUREMENT'));
  assert.equal(rows.get(badJournal.planId).source.actualMs, null);
  assert.deepEqual(issued.get(OWNER, missing.planId), forecastBefore);
});

async function fitBundle(t, c, count, afterComplete = async () => {}, { perPlan = false, fitOnly = false } = {}) {
  const plans = [];
  const fullRoster = perPlan || fitOnly;
  for (let i = 0; i < count; i++) {
    const task = fullRoster ? { ...taskV4(), reuseLevel: i % 4 } : undefined;
    const duration = fullRoster ? 60_000 + (i % 4) * 90_000 : 60_000 + i * 10_001;
    const plan = await completed(c, duration, task);
    await afterComplete(plan, i);
    c.advance(1);
    plans.push(plan);
  }
  const snapshot = await capture(c);
  const decisions = annotations(snapshot);
  if (fullRoster) {
    const sourceByRow = new Map(snapshot.rows.map((row) => [row.rowId, row.source]));
    const planById = new Map(plans.map((plan, index) => [plan.planId, { plan, index }]));
    const startById = new Map(snapshot.rows.map((row) => [row.planId, row.source.firstStartedAt]));
    for (const decision of decisions.rows) {
      const { plan, index } = planById.get(sourceByRow.get(decision.rowId).planId);
      delete decision.groupId;
      decision.annotation.agentTask = plan.assessment.context.agentTask;
      if (index === 0) decision.annotation.historicalAvailability = {
        availableAt: null, evidence: 'The archived evidence has no verifiable date.',
      };
      if (index === 1) decision.annotation.historicalAvailability = {
        availableAt: startById.get(plans[3].planId), evidence: 'This evidence first appeared at the fourth start.',
      };
    }
  }
  const { saved } = await save(c, decisions);
  assert.equal(saved.state, 'SAVED');
  const recipeVersion = fitOnly ? 3 : perPlan ? 2 : 1;
  return { ...await fitSavedBundle(t, c, saved, recipeVersion), plans };
}

async function fitSavedBundle(t, c, saved, recipeVersion) {
  const { datasetRevisionId } = saved;
  const source = await download(c, DATASET, { datasetRevisionId });
  assert.equal(source.file.sha256, saved.datasetDigest);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'atlm-revision-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const datasetPath = path.join(directory, 'dataset.json');
  const recipePath = path.join(directory, 'recipe.json');
  const outputDir = path.join(directory, 'fit');
  writeFileSync(datasetPath, source.bytes);
  const recipeUse = recipeVersion >= 3 ? {} : recipeVersion === 2
    ? { backtestUse: 'UNKNOWN', backtestUseNote: 'Synthetic full roster fixture' }
    : { holdoutUse: 'UNKNOWN', holdoutUseNote: 'Synthetic revision contract fixture' };
  writeFileSync(recipePath, JSON.stringify({
    schemaVersion: 1, recipeId: 'atlm-teacher-hybrid-v' + recipeVersion, datasetRevisionId,
    datasetDigest: source.file.sha256, selection: { mode: 'ALL_ELIGIBLE' },
    ...recipeUse,
  }));
  const fit = spawnSync(process.execPath, [
    'scripts/train-atlm.mjs', '--dataset', datasetPath, '--recipe', recipePath, '--out', outputDir,
  ], { cwd: SITE_ROOT, encoding: 'utf8' });
  assert.ifError(fit.error);
  assert.equal(fit.status, 0, fit.stderr);
  const bundleBytes = readFileSync(JSON.parse(fit.stdout).registrationPath);
  return { datasetRevisionId, bundleBytes, bundle: JSON.parse(bundleBytes), dataset: source.value };
}

test('snapshot retries pending refresh, preserves failed rows, and remains frozen across pages', async (t) => {
  const c = setup(t);
  const zero = await completed(c, 0);
  const failed = await completed(c, 2000);
  const deleted = await completed(c, 3000);
  await ok(c, 'DeletePlan', { planId: deleted.planId }, 2);
  const unfinished = await plannedAtlm(c, crypto.randomUUID());
  const db = c.db.sqlite;
  const leaseUntil = c.now() + 60_000;
  assert.equal(db.prepare(
    "UPDATE estimation_jobs SET status='RUNNING',lease_until=?,attempts=0 WHERE owner_id=? AND plan_id=?",
  ).run(leaseUntil, OWNER, zero.planId).changes, 1);
  assert.equal(db.prepare(
    "UPDATE estimation_jobs SET status='FAILED',attempts=4,last_error='SOURCE_UNAVAILABLE' WHERE owner_id=? AND plan_id=?",
  ).run(OWNER, failed.planId).changes, 1);

  const create = snapshotArgs();
  const pending = await expectError(c, SNAPSHOT, create, 'SOURCES_PENDING');
  assert.equal(pending.details.pendingCount, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_training_snapshots').get().n, 0);
  c.advance(60_000);
  const saved = await tool(c, SNAPSHOT, create);
  assert.equal(saved.snapshotId, create.commandId);
  assert.deepEqual(saved.counts, { total: 4, eligible: 1, excluded: 3, failedSources: 1 });
  assert.equal((await tool(c, SNAPSHOT, create)).snapshotId, saved.snapshotId);
  const first = await tool(c, SNAPSHOT, snapshotRead(saved.snapshotId, 'rows', { limit: 1 }));
  assert.equal(first.rows.length, 1);
  assert.ok(first.nextCursor);
  assert.equal(Object.hasOwn(first.rows[0], 'evidence'), false);

  const fresh = await plannedAtlm(c, crypto.randomUUID());
  await ok(c, 'UpdatePlanMetadata', { planId: zero.planId, title: 'Later edit' }, 2);
  const secondSnapshot = await tool(c, SNAPSHOT, snapshotArgs());
  const listed = await tool(c, SNAPSHOT, { mode: 'read', view: 'list', limit: 1 });
  assert.ok(listed.nextCursor);
  await tool(c, SNAPSHOT, snapshotArgs());
  const rest = await tool(c, SNAPSHOT, { mode: 'read', view: 'list', cursor: listed.nextCursor });
  assert.deepEqual([...listed.rows, ...rest.rows].map((item) => item.snapshotId).sort(),
    [saved.snapshotId, secondSnapshot.snapshotId].sort());
  await expectError(c, SNAPSHOT, { mode: 'read', view: 'list', cursor: listed.nextCursor },
    'INVALID_CURSOR', OTHER);
  await expectError(c, SNAPSHOT, snapshotRead(secondSnapshot.snapshotId, 'rows', {
    cursor: first.nextCursor,
  }), 'INVALID_CURSOR');
  const tail = await tool(c, SNAPSHOT, snapshotRead(saved.snapshotId, 'rows', { cursor: first.nextCursor }));
  const rowPlanIds = [...first.rows, ...tail.rows].map((row) => row.planId);
  assert.deepEqual(rowPlanIds.sort(), [zero.planId, failed.planId, deleted.planId, unfinished.planId].sort());
  assert.equal(rowPlanIds.includes(fresh.planId), false);
  c.worker = createWorker(c.now);
  const { value: frozen } = await download(c, SNAPSHOT, { mode: 'read', snapshotId: saved.snapshotId });
  assert.equal(frozen.contract, 'atlm-training-snapshot');
  const rows = new Map(frozen.rows.map((row) => [row.planId, row]));
  assert.equal(rows.get(zero.planId).source.actualMs, 0);
  assert.equal(rows.get(zero.planId).source.scopeChanged, false);
  assert.equal(rows.get(zero.planId).source.issuedPrediction.status, 'UNAVAILABLE');
  assert.notEqual(rows.get(zero.planId).evidence.title, 'Later edit');
  assert.equal(rows.get(unfinished.planId).source.planStatus, 'PLANNED');
  assert.equal(rows.get(unfinished.planId).source.issuedPrediction, null);
  assert.equal(rows.get(unfinished.planId).source.scopeChanged, null);
  assert.ok(rows.get(deleted.planId).source.deletedAt !== null);
  const failedRow = rows.get(failed.planId);
  assert.equal(failedRow.rawEligibility, 'EXCLUDED');
  assert.deepEqual(failedRow.rawReasons, ['SOURCE_REFRESH_FAILED']);
  assert.equal(failedRow.source.actualMs, null);
  assert.equal(failedRow.source.status, 'UNAVAILABLE');
  await expectError(c, SNAPSHOT, snapshotRead(saved.snapshotId, 'summary'), 'SNAPSHOT_NOT_FOUND', OTHER);
  await expectError(c, SNAPSHOT, snapshotRead(saved.snapshotId, 'filePart', { partIndex: 0 }),
    'SNAPSHOT_NOT_FOUND', OTHER);
  await expectError(c, SNAPSHOT, { ...create, ownerId: OTHER }, 'VALIDATION_ERROR');
});

async function verifySnapshotWithLargeEvidence(t, sqliteEncoding, legacyFinishesFirst) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'snapshot-export-'));
  const databasePath = path.join(directory, 'tracker.sqlite3');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const empty = new DatabaseSync(databasePath);
  empty.exec(`PRAGMA encoding='${sqliteEncoding}'; CREATE TABLE encoding_fixture(value TEXT)`);
  empty.close();
  const c = context(undefined, { databasePath });
  t.after(() => c.close());
  assert.equal(c.db.sqlite.prepare('PRAGMA encoding').get().encoding, sqliteEncoding);
  const plan = await completed(c, 60_000);
  await completed(c, 30_000);
  const detail = '🙂я'.repeat(150_000);
  c.db.sqlite.prepare(`INSERT INTO command_receipts(owner_id,command_id,payload_hash,command_type,plan_id,
    server_now_ms,actor_id,actor_type,payload_json,outcome_code,recorded_at)
    VALUES(?,?,'hash','AppendObservation',?,?,'agent','agent',?,'OK',?)`)
    .run(OWNER, crypto.randomUUID(), plan.planId, c.now(),
      '{"number":1.0,"detail":' + JSON.stringify(detail) + '}', c.now());
  const { snapshotId, capturedAt, sourceDataVersion, featureSchemaVersion } = await tool(c, SNAPSHOT, snapshotArgs());
  const header = { schemaVersion: 1, contract: 'atlm-training-snapshot',
    snapshotId, capturedAt, sourceDataVersion, featureSchemaVersion };
  const rows = c.db.sqlite.prepare(`SELECT * FROM estimation_training_snapshot_rows
    WHERE owner_id=? AND snapshot_id=? ORDER BY ordinal`).all(OWNER, snapshotId).map(row => ({
    rowId: row.row_id, planId: row.plan_id, rawEligibility: row.raw_eligibility,
    rawReasons: JSON.parse(row.raw_reasons_json), source: JSON.parse(row.source_json),
    evidence: JSON.parse(row.evidence_json),
  }));
  const chunks = [JSON.stringify(header).slice(0, -1) + ',"rows":[',
    ...rows.map((row, index) => (index ? ',' : '') + JSON.stringify(row)), ']}'];
  const legacyDownload = () => materializeAtlmRevisionFile(c.db, OWNER, {
    storageId: snapshotId, fileKind: 'SNAPSHOT', readChunk: index => chunks[index] ?? null,
  }, c.now());
  const draft = await legacyDownload();
  assert.equal(draft.state, 'MATERIALIZING');
  assert.ok(c.db.sqlite.prepare('SELECT checked_parts FROM estimation_revision_files WHERE storage_id=?')
    .get(snapshotId).checked_parts > 0);

  const maxResponseBytes = 4 * PART_BYTES + 1024;
  const prepare = c.db.prepare;
  let sourceReads = 0;
  c.db.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    if (!/\bFROM estimation_training_snapshot_rows\b/i.test(sql)) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...args) => {
      const bound = bind(...args);
      for (const method of ['first', 'all']) {
        const read = bound[method].bind(bound);
        bound[method] = async () => {
          const result = await read();
          sourceReads++;
          if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) throw new Error('DB_REQUEST_TIMEOUT');
          return result;
        };
      }
      return bound;
    };
    return statement;
  };

  const downloads = await Promise.all([0, 1].map(() => tool(c, SNAPSHOT, snapshotRead(snapshotId, 'download'))));
  assert.ok(downloads.every(result => result.state === 'MATERIALIZING'));
  if (legacyFinishesFirst) {
    let legacy;
    const hook = beforeBatch(c, 'estimation_revision_file_parts', async () => {
      for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) {
        legacy = await legacyDownload();
        if (legacy.state === 'READY') return;
      }
      assert.fail('Legacy export did not finish');
    });
    const ready = await tool(c, SNAPSHOT, snapshotRead(snapshotId, 'download'));
    hook.restore();
    assert.equal(hook.calls(), 1);
    assert.equal(ready.state, 'READY');
    assert.deepEqual(ready.file, legacy.file);
    assert.equal(c.db.sqlite.prepare('SELECT count(*) AS count FROM estimation_revision_files WHERE file_kind=?')
      .get('SNAPSHOT').count, 1);
    const part = await tool(c, SNAPSHOT, snapshotRead(snapshotId, 'filePart', { partIndex: 0 }));
    assert.equal(part.fileSha256, legacy.file.sha256);
  }
  const { value, file } = await download(c, SNAPSHOT, { mode: 'read', snapshotId });
  assert.deepEqual(value, { ...header, rows });
  assert.deepEqual((await legacyDownload()).file, file);
  assert.deepEqual(c.db.sqlite.prepare('SELECT storage_id FROM estimation_revision_files WHERE file_kind=?')
    .all('SNAPSHOT').map(row => row.storage_id), [snapshotId]);
  assert.ok(sourceReads > 1);
  const completedReads = sourceReads;
  assert.deepEqual((await tool(c, SNAPSHOT, snapshotRead(snapshotId, 'download'))).file, file);
  assert.equal(sourceReads, completedReads);
}

for (const encoding of ['UTF-8', 'UTF-16le']) {
  test('snapshot downloads large ' + encoding + ' evidence independently of the legacy writer',
    t => verifySnapshotWithLargeEvidence(t, encoding, encoding === 'UTF-8'));
}

test('snapshot serves the already published legacy manifest and bytes', async (t) => {
  const c = setup(t);
  const { snapshotId, capturedAt, sourceDataVersion, featureSchemaVersion } = await tool(c, SNAPSHOT, snapshotArgs());
  const document = { schemaVersion: 1, contract: 'atlm-training-snapshot',
    snapshotId, capturedAt, sourceDataVersion, featureSchemaVersion, rows: [] };
  const text = JSON.stringify(document, null, 2);
  const legacy = await materializeAtlmRevisionFile(c.db, OWNER, {
    storageId: snapshotId, fileKind: 'SNAPSHOT', readChunk: index => index === 0 ? text : null,
  }, c.now());
  const { file, bytes } = await download(c, SNAPSHOT, { mode: 'read', snapshotId });
  assert.deepEqual(file, legacy.file);
  assert.equal(bytes.toString(), text);
});

test('snapshot checks its refresh boundary in the final batch and retains source and sample generations', async (t) => {
  const c = setup(t);
  const example = await completed(c, 1000);
  const first = await capture(c);
  const create = snapshotArgs();
  const db = c.db.sqlite;
  const hook = beforeBatch(c, 'estimation_training_snapshots', () => {
    assert.equal(db.prepare(
      "UPDATE estimation_jobs SET generation=generation+1,status='QUEUED',attempts=0,next_attempt_at=0 "
      + 'WHERE owner_id=? AND plan_id=?',
    ).run(OWNER, example.planId).changes, 1);
  });
  try {
    await expectError(c, SNAPSHOT, create, 'SOURCES_PENDING');
    assert.equal(hook.calls(), 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_training_snapshots').get().n, 1);
  } finally {
    hook.restore();
  }
  const saved = await tool(c, SNAPSHOT, create);
  const { value: next } = await download(c, SNAPSHOT, { mode: 'read', snapshotId: saved.snapshotId });
  const oldSource = first.rows[0].source;
  const source = next.rows[0].source;
  assert.equal(source.sourceDigest, oldSource.sourceDigest);
  assert.equal(source.sampleId, oldSource.sampleId);
  assert.equal(source.sampleGeneration, oldSource.sampleGeneration);
  assert.equal(source.sourceGeneration, oldSource.sourceGeneration + 1);
  assert.equal(next.sourceDataVersion, first.sourceDataVersion);
});

test('teacher saves reject forged facts, preserve true lineage and keep owner-scoped revisions', async (t) => {
  const c = setup(t);
  const changed = await completed(c, 4000);
  await ok(c, 'UpdatePlanMetadata', { planId: changed.planId, title: 'Different actual scope' }, 2);
  await plannedAtlm(c, crypto.randomUUID());
  const snapshot = await capture(c);
  const document = annotations(snapshot);
  const sourceRow = snapshot.rows.find((row) => row.planId === changed.planId);
  const decision = document.rows.find((row) => row.rowId === sourceRow.rowId);
  decision.annotation.agentTask.reuseLevel = 3;
  assert(sourceRow.rawReasons.includes('SCOPE_CHANGED'));
  assert.equal(sourceRow.source.scopeChanged, true);

  const forged = structuredClone(document);
  forged.rows[0].source = { actualMs: 42 };
  const missing = { ...document, rows: document.rows.slice(0, 1) };
  const unfinished = structuredClone(document);
  unfinished.rows[1] = teacherAnnotation(unfinished.rows[1].rowId);
  const invalidReference = structuredClone(document);
  invalidReference.rows[0].annotation.fieldEvidence.workUnits = { kind: 'PLAN', id: crypto.randomUUID() };
  for (const invalid of [forged, missing, unfinished, invalidReference]) {
    const args = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, invalid);
    refused(await commit(c, SAVE_DATASET, args), 'INVALID_TEACHER_DATASET');
  }
  const invalidId = structuredClone(document);
  invalidId.rows[0].rowId = 'x'.repeat(120_000);
  const invalidIdArgs = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, invalidId);
  const invalidIdResult = await commit(c, SAVE_DATASET, invalidIdArgs);
  refused(invalidIdResult, 'INVALID_TEACHER_DATASET');
  assert.equal(invalidIdResult.structuredContent.details?.rowId, undefined);
  assert.ok(JSON.stringify(invalidIdResult).length < 1024);
  assert.equal(c.db.sqlite.prepare('SELECT count(*) AS n FROM estimation_dataset_revisions').get().n, 0);

  const { saved, args } = await save(c, document);
  assert.equal(saved.state, 'SAVED');
  assert.equal(saved.datasetRevisionId, args.commandId);
  assert.deepEqual(saved.counts, { total: 2, eligible: 1, excluded: 1 });
  const replay = accepted(await commit(c, SAVE_DATASET, args));
  assert.equal(replay.datasetRevisionId, saved.datasetRevisionId);
  assert.equal(replay.datasetDigest, saved.datasetDigest);
  await expectError(c, SAVE_DATASET, {
    ...args, phase: 'prepare', file: { ...args.file, byteLength: args.file.byteLength + 1 },
  }, 'IDEMPOTENCY_KEY_REUSED');
  const child = await save(c, { ...document, parentDatasetRevisionId: saved.datasetRevisionId });
  const datasetRevisionId = saved.datasetRevisionId;
  c.worker = createWorker(c.now);
  const loaded = await tool(c, DATASET, { datasetRevisionId, view: 'summary' });
  assert.equal(loaded.datasetDigest, saved.datasetDigest);
  const page = await tool(c, DATASET, { datasetRevisionId, view: 'rows', limit: 1 });
  assert.equal(page.rows[0].rowId, sourceRow.rowId);
  const tail = await tool(c, DATASET, { datasetRevisionId, view: 'rows', cursor: page.nextCursor });
  assert.equal(tail.rows.length, 1);
  assert.equal(tail.rows[0].eligibility, 'EXCLUDED');
  const lineage = await tool(c, DATASET, { datasetRevisionId: child.saved.datasetRevisionId, view: 'summary' });
  assert.equal(lineage.parentDatasetRevisionId, datasetRevisionId);
  const { file, value } = await download(c, DATASET, { datasetRevisionId });
  assert.equal(value.contract, 'atlm-teacher-dataset');
  assert.equal(file.sha256, saved.datasetDigest);
  const validated = value.rows.find((row) => row.rowId === sourceRow.rowId);
  assert.equal(validated.source.actualMs, 4000);
  assert.deepEqual(validated.source.issuedPrediction, sourceRow.source.issuedPrediction);
  assert.deepEqual(validated.source.plannedFeatures, sourceRow.source.plannedFeatures);
  assert.equal(validated.features.reuseLevel, 3);
  assert.equal(validated.source.plannedFeatures.reuseLevel, 2);
  const carried = (await download(c, DATASET, {
    datasetRevisionId: child.saved.datasetRevisionId,
  })).value.rows.find((row) => row.rowId === sourceRow.rowId);
  assert.equal(carried.annotationOrigin.kind, 'CARRIED');
  assert.equal(carried.annotationOrigin.datasetRevisionId, datasetRevisionId);
  assert.equal(carried.annotationRecordedAt, validated.annotationRecordedAt);
  await expectError(c, DATASET, { datasetRevisionId, view: 'summary' }, 'DATASET_REVISION_NOT_FOUND', OTHER);
  await expectError(c, DATASET, { datasetRevisionId, view: 'download' }, 'DATASET_REVISION_NOT_FOUND', OTHER);
  await expectError(c, DATASET, { datasetRevisionId, view: 'filePart', partIndex: 0 },
    'DATASET_REVISION_NOT_FOUND', OTHER);
  await expectError(c, SAVE_DATASET, { ...args, phase: 'prepare' }, 'SNAPSHOT_NOT_FOUND', OTHER);
  const ownSnapshot = await tool(c, SNAPSHOT, snapshotArgs(), OTHER);
  await expectError(c, SAVE_DATASET, {
    ...args, phase: 'prepare', commandId: crypto.randomUUID(), snapshotId: ownSnapshot.snapshotId,
    parentDatasetRevisionId: datasetRevisionId,
  }, 'DATASET_REVISION_NOT_FOUND', OTHER);
  c.advance(1);
  await ok(c, 'UpdatePlanMetadata', { planId: changed.planId, title: 'Reviewed source changed again' }, 3);
  const newSnapshot = await capture(c);
  const invalidCarry = { ...document, snapshotId: newSnapshot.snapshotId, parentDatasetRevisionId: datasetRevisionId };
  const stale = await upload(c, SAVE_DATASET, {
    snapshotId: invalidCarry.snapshotId, parentDatasetRevisionId: datasetRevisionId,
  }, invalidCarry);
  refused(await commit(c, SAVE_DATASET, stale), 'LINEAGE_MISMATCH');
  const reviewed = structuredClone(invalidCarry);
  reviewed.rows[0].annotation.fieldEvidence.workUnits = 'Reviewed again for the changed source';
  const newRevision = await save(c, reviewed);
  assert.equal(newRevision.saved.parentDatasetRevisionId, datasetRevisionId);
  assert.deepEqual(c.db.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
});

test('an annotation cannot be carried when both frozen sources lack a digest', async (t) => {
  const c = setup(t);
  await plannedAtlm(c);
  const snapshot = await capture(c);
  const [row] = snapshot.rows;
  assert.equal(row.source.sourceGeneration, 0);
  assert.equal(row.source.sourceDigest, null);
  const document = annotations(snapshot);
  const [decision] = document.rows;
  assert.equal(decision.eligibility, 'EXCLUDED');
  decision.annotation = teacherAnnotation(row.rowId).annotation;
  const { saved } = await save(c, document);

  const next = await capture(c);
  assert.equal(next.rows[0].planId, row.planId);
  assert.equal(next.rows[0].source.sourceGeneration, row.source.sourceGeneration);
  assert.equal(next.rows[0].source.sourceDigest, null);
  const child = { ...document, snapshotId: next.snapshotId, parentDatasetRevisionId: saved.datasetRevisionId };
  const args = await upload(c, SAVE_DATASET, {
    snapshotId: child.snapshotId, parentDatasetRevisionId: child.parentDatasetRevisionId,
  }, child);
  refused(await commit(c, SAVE_DATASET, args), 'LINEAGE_MISMATCH');

  child.rows[0].annotation.fieldEvidence.workUnits = 'Checked the plan steps in snapshot ' + next.snapshotId;
  const reviewed = await save(c, child);
  const { value } = await download(c, DATASET, { datasetRevisionId: reviewed.saved.datasetRevisionId });
  assert.deepEqual(value.rows[0].annotationOrigin, { kind: 'NEW' });
  assert.equal(value.rows[0].eligibility, 'EXCLUDED');
});

test('registration keeps the pointer unchanged and activation is a replayable CAS including ABA', async (t) => {
  const c = setup(t);
  const { datasetRevisionId, bundleBytes, plans } = await fitBundle(t, c, 2);
  const firstArgs = await upload(c, REGISTER, { datasetRevisionId }, bundleBytes);
  const secondArgs = await upload(c, REGISTER, { datasetRevisionId }, bundleBytes);
  const first = accepted(await commit(c, REGISTER, firstArgs));
  const second = accepted(await commit(c, REGISTER, secondArgs));
  assert.equal(first.state, 'REGISTERED');
  assert.equal(first.datasetRevisionId, datasetRevisionId);
  assert.equal(first.modelRevisionId, firstArgs.commandId);
  assert.equal(second.state, 'REGISTERED');
  assert.equal(second.modelVersion, first.modelVersion + 1);
  assert.equal(second.artifactDigest, first.artifactDigest);
  const { activeModelRevisionId, activationVersion, rows } = await tool(c, MODELS, { view: 'list' });
  assert.equal(activeModelRevisionId, null);
  assert.equal(activationVersion, 0);
  assert.deepEqual(rows.map((row) => row.modelRevisionId).sort(), [first.modelRevisionId, second.modelRevisionId].sort());
  assert(rows.every((row) => row.status === 'REGISTERED'));
  await expectError(c, REGISTER, { ...firstArgs, phase: 'prepare' }, 'DATASET_REVISION_NOT_FOUND', OTHER);
  for (const view of ['detail', 'download', 'filePart']) {
    await expectError(c, MODELS, { view, modelRevisionId: first.modelRevisionId,
      ...(view === 'filePart' ? { partIndex: 0 } : {}) }, 'MODEL_REVISION_NOT_FOUND', OTHER);
  }

  const activation = (model, previous, version) => ({
    modelRevisionId: model.modelRevisionId, commandId: crypto.randomUUID(),
    expectedActiveModelRevisionId: previous, expectedActivationVersion: version,
    acceptExperimental: true, reason: 'Synthetic activation acceptance',
  });
  const pendingFirst = activation(first, null, 0);
  const pendingSecond = activation(second, null, 0);
  await expectError(c, ACTIVATE, { ...activation(first, null, 0), acceptExperimental: false },
    'EXPERIMENTAL_CONFIRMATION_REQUIRED');
  await expectError(c, ACTIVATE, activation(first, null, 0), 'MODEL_REVISION_NOT_FOUND', OTHER);
  const competing = await Promise.all([rpc(c, ACTIVATE, pendingFirst), rpc(c, ACTIVATE, pendingSecond)]);
  const successIndex = competing.findIndex((result) => !result.isError);
  assert.notEqual(successIndex, -1);
  const original = accepted(competing[successIndex]);
  refused(competing[1 - successIndex], 'MODEL_ACTIVATION_CONFLICT');
  const current = [first, second][successIndex];
  const other = [second, first][successIndex];
  const replayArgs = [pendingFirst, pendingSecond][successIndex];
  assert.equal(original.activeModelRevisionId, current.modelRevisionId);
  assert.equal(original.activationVersion, 1);
  assert.equal(original.replayed, false);
  assert.equal((await tool(c, ACTIVATE, activation(other, current.modelRevisionId, 1))).activationVersion, 2);
  const retired = await tool(c, MODELS, { view: 'detail', modelRevisionId: current.modelRevisionId });
  assert.equal(retired.revision.status, 'RETIRED');
  assert.equal(retired.revision.activatedAt, original.activatedAt);
  const history = await tool(c, MODELS, { view: 'activations', limit: 1 });
  assert.equal(history.rows[0].activationVersion, 2);
  assert.equal(history.rows[0].to, other.modelRevisionId);
  assert.ok(history.nextCursor);
  assert.equal((await tool(c, ACTIVATE, activation(current, other.modelRevisionId, 2))).activationVersion, 3);
  const previous = await tool(c, MODELS, { view: 'activations', cursor: history.nextCursor });
  assert.equal(previous.activeModelRevisionId, current.modelRevisionId);
  assert.deepEqual(previous.rows.map((row) => row.activationVersion), [1]);
  await expectError(c, MODELS, { view: 'activations', cursor: history.nextCursor }, 'INVALID_CURSOR', OTHER);
  await expectError(c, ACTIVATE, activation(other, current.modelRevisionId, 1), 'MODEL_ACTIVATION_CONFLICT');
  const already = await tool(c, ACTIVATE, activation(current, current.modelRevisionId, 3));
  assert.equal(already.decision, 'ALREADY_ACTIVE');
  assert.equal(already.activationVersion, 3);

  const db = c.db.sqlite;
  const log = db.prepare('SELECT activation_version,model_revision_id FROM estimation_model_activations '
    + 'WHERE owner_id=? ORDER BY activation_version').all(OWNER);
  assert.deepEqual(log.map((row) => [row.activation_version, row.model_revision_id]), [
    [1, current.modelRevisionId], [2, other.modelRevisionId], [3, current.modelRevisionId],
  ]);
  const target = await plannedAtlm(c, crypto.randomUUID());
  await ok(c, 'StartPlan', { planId: target.planId }, 0);
  const before = accepted((await mcp(c, 'GetSavedEstimate', { planId: target.planId })).value.result);
  assert.equal(before.serverEstimation.modelRevisionId, current.modelRevisionId);
  await ok(c, 'DeletePlan', { planId: plans[0].planId }, 2);
  const invalidated = await tool(c, MODELS, { view: 'list' });
  assert.equal(invalidated.activeModelRevisionId, current.modelRevisionId);
  assert.equal(invalidated.servingModelRevisionId, current.modelRevisionId);
  assert.equal(invalidated.sourceProblem, 'SOURCE_CHANGED');
  assert.equal(invalidated.activationVersion, 3);
  await expectError(c, ACTIVATE, activation(current, current.modelRevisionId, 3), 'MODEL_SOURCES_CHANGED');
  const historicalReplay = await tool(c, ACTIVATE, replayArgs);
  assert.deepEqual(historicalReplay, { ...original, replayed: true });
  const receipt = accepted((await mcp(c, 'GetCommandResult', { commandId: replayArgs.commandId })).value.result);
  assert.equal(receipt.status, 'FINAL');
  const frozen = accepted((await mcp(c, 'GetSavedEstimate', { planId: target.planId })).value.result);
  assert.deepEqual(frozen.serverEstimation, before.serverEstimation);
  const repeatRegister = accepted(await commit(c, REGISTER, firstArgs));
  assert.equal(repeatRegister.modelRevisionId, first.modelRevisionId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_model_activations').get().n, 3);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('registration rejects forged proof and rolls back if a held-out source changes after validation', async (t) => {
  const c = setup(t);
  const { datasetRevisionId, bundleBytes, bundle } = await fitBundle(t, c, 7);
  assert.equal(bundle.provenance.fitRowIds.length, 2);
  assert.equal(bundle.provenance.holdoutRowIds.length, 5);
  const plannedHoldout = bundle.evaluation.modes.INTERNAL_HOLDOUT_PLANNED;
  assert.equal(plannedHoldout.cases[0].medianPointMs, 65_001);
  assert.ok(Number.isFinite(plannedHoldout.paired.median.maeMs));
  const holdout = bundle.evaluation.modes.INTERNAL_HOLDOUT_ACTUAL.cases[0];
  const badRoster = structuredClone(bundle);
  badRoster.provenance.holdoutRowIds.pop();
  const badPointSelection = structuredClone(bundle);
  const earliestFitCase = bundle.evaluation.modes.ROLLING_GROUPED_ACTUAL.cases.find(row => row.trainRowCount === 0);
  badPointSelection.artifact.selection.caseIds = [earliestFitCase.planId];
  badPointSelection.artifact.selection.caseCount = 1;
  const badPrediction = structuredClone(bundle);
  badPrediction.evaluation.modes.INTERNAL_HOLDOUT_ACTUAL.cases[0].pointMs += 1;
  for (const forged of [badRoster, badPointSelection, badPrediction]) {
    const args = await upload(c, REGISTER, { datasetRevisionId }, forged);
    refused(await commit(c, REGISTER, args), 'INVALID_ARTIFACT');
  }
  const badRolling = structuredClone(bundle);
  const rolling = badRolling.evaluation.modes.ROLLING_GROUPED_ACTUAL;
  const singleSource = rolling.cases.find(row => row.trainRowCount === 1);
  assert.equal(singleSource.pointEngine, 'MEDIAN');
  singleSource.pointEngine = 'RIDGE';
  singleSource.pointMs += 1;
  singleSource.signedErrorMs = singleSource.pointMs - singleSource.actualMs;
  badRolling.evaluation.modes.ROLLING_GROUPED_ACTUAL = summarizeAtlmTeacherMode(rolling.cases);
  const rollingArgs = await upload(c, REGISTER, { datasetRevisionId }, badRolling);
  const badRollingResult = await commit(c, REGISTER, rollingArgs);
  refused(badRollingResult, 'INVALID_ARTIFACT');
  assert.equal(badRollingResult.structuredContent.details.reason, 'INVALID_ROLLING_CASES');

  const args = await upload(c, REGISTER, { datasetRevisionId }, bundleBytes);
  const hook = beforeBatch(c, 'estimation_model_revisions',
    () => ok(c, 'DeletePlan', { planId: holdout.planId }, 2));
  try {
    refused(await commit(c, REGISTER, args), 'MODEL_SOURCES_CHANGED');
    assert.equal(hook.calls(), 1);
  } finally {
    hook.restore();
  }
  const db = c.db.sqlite;
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_model_revisions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_model_revision_sources').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM estimation_active_revisions').get().n, 0);
  const receipt = db.prepare('SELECT outcome_code FROM command_receipts WHERE owner_id=? AND command_id=?')
    .get(OWNER, args.commandId);
  assert.notEqual(receipt?.outcome_code, 'OK');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v2 registration keeps every verified plan and validates causal, comparable replay', async (t) => {
  const c = setup(t);
  const info = accepted((await mcp(c, 'GetTrackerInfo')).value.result);
  assert.deepEqual(info.assessments.atlm.registry.teacherRecipeIds,
    ['atlm-teacher-hybrid-v1', 'atlm-teacher-hybrid-v2', 'atlm-teacher-hybrid-v3', 'atlm-teacher-hybrid-v4']);
  assert.equal(info.assessments.atlm.registry.defaultTeacherRecipeId, 'atlm-teacher-hybrid-v4');
  const { datasetRevisionId, bundleBytes, bundle, plans, dataset } = await fitBundle(t, c, 9, async (plan, index) => {
    if (index === 8) await ok(c, 'UpdatePlanMetadata', { planId: plan.planId, title: 'Changed actual scope' }, 2);
  }, { perPlan: true });
  const { provenance, evaluation, artifact } = bundle;
  assert.equal(provenance.trainerVersion, 2);
  assert.equal(evaluation.protocolVersion, 2);
  assert.equal(artifact.n, plans.length);
  assert.deepEqual(provenance.fitRowIds, provenance.selectedRowIds);
  assert(dataset.rows.every((row) => row.eligibility === 'ELIGIBLE' && row.groupId === null));
  assert.deepEqual(Object.keys(dataset.rows[0].source.forecastsByEngine), ['OLS', 'RIDGE', 'BAYESIAN']);
  assert.deepEqual(dataset.rows[0].source.forecastsByEngine, dataset.rows[0].source.issuedPrediction.forecastsByEngine);
  const actual = evaluation.modes.ROLLING_PLAN_ACTUAL;
  const planned = evaluation.modes.ROLLING_PLAN_PLANNED;
  const caseFor = (mode, index) => mode.cases.find((row) => row.planId === plans[index].planId);
  assert.equal(caseFor(actual, 2).trainRowCount, 0);
  assert.equal(caseFor(actual, 3).trainRowCount, 1);
  assert.equal(caseFor(actual, 4).trainRowCount, 3);
  assert.equal(caseFor(actual, 8).scoringExclusionReason, null);
  assert.equal(caseFor(planned, 8).scoringExclusionReason, 'SCOPE_CHANGED');
  assert.equal(caseFor(planned, 8).pointMs, null);
  assert.equal(caseFor(planned, 8).medianPointMs, null);
  assert.equal(Object.hasOwn(planned.summary, 'groupCount'), false);

  const legacy = structuredClone(bundle);
  delete legacy.evaluation.engineFits;
  for (const [kind, mode] of Object.entries(legacy.evaluation.modes)) {
    const cases = mode.cases.map(({ forecastsByEngine, ...row }) => row);
    legacy.evaluation.modes[kind] = summarizeAtlmTeacherMode(cases, {
      includeGroups: false, includeMedian: kind !== 'ISSUED_FORECASTS',
    });
  }
  const legacyArgs = await upload(c, REGISTER, { datasetRevisionId }, legacy);
  const legacyResult = accepted(await commit(c, REGISTER, legacyArgs));
  assert.equal(legacyResult.state, 'REGISTERED');
  assert.deepEqual(legacyResult.engineFits, evaluation.engineFits);

  const missing = structuredClone(bundle);
  missing.provenance.fitRowIds.pop();
  const invalidHistory = structuredClone(bundle);
  invalidHistory.evaluation.modes.ROLLING_PLAN_PLANNED.cases[0].trainDigest = sha256('forged history');
  const invalidRecipe = structuredClone(bundle);
  invalidRecipe.provenance.recipeDigest = sha256('forged recipe');
  const inconsistentModes = structuredClone(bundle);
  const forgedPlanned = inconsistentModes.evaluation.modes.ROLLING_PLAN_PLANNED;
  caseFor(forgedPlanned, 4).fallbackReason = 'FORGED_POLICY';
  inconsistentModes.evaluation.modes.ROLLING_PLAN_PLANNED =
    summarizeAtlmTeacherMode(forgedPlanned.cases, { includeGroups: false });
  for (const [forged, reason] of [[missing, 'INVALID_SELECTED_ROSTER'],
    [invalidHistory, 'INVALID_ROLLING_REPORT'], [invalidRecipe, 'INVALID_RECIPE_DIGEST'],
    [inconsistentModes, 'INCONSISTENT_ROLLING_FEATURE_BASIS']]) {
    const args = await upload(c, REGISTER, { datasetRevisionId }, forged);
    const failure = refused(await commit(c, REGISTER, args), 'INVALID_ARTIFACT');
    assert.equal(failure.details.reason, reason);
  }

  const args = await upload(c, REGISTER, { datasetRevisionId }, bundleBytes);
  const result = accepted(await commit(c, REGISTER, args));
  assert.equal(result.state, 'REGISTERED');
  assert.equal((await tool(c, MODELS, { view: 'list' })).activeModelRevisionId, null);
  assert.deepEqual(result.evaluationSummary.map(({ kind }) => kind),
    ['ROLLING_PLAN_ACTUAL', 'ROLLING_PLAN_PLANNED', 'ISSUED_FORECASTS']);
  const detail = await tool(c, MODELS, { view: 'detail', modelRevisionId: result.modelRevisionId });
  assert.equal(detail.revision.fitCount, plans.length);
  const evidence = detail.evidence.find(({ kind }) => kind === 'ROLLING_PLAN_PLANNED');
  assert.equal(evidence.summary.excludedFromScoringCount, 1);
  assert.equal(Object.hasOwn(evidence.summary, 'groupCount'), false);
  assert.deepEqual(evidence.summary.engines, planned.summary.engines);
  assert.deepEqual(evidence.summary.commonCohort, planned.summary.commonCohort);
  assert.deepEqual(detail.engineFits, evaluation.engineFits);
  assert.equal(evidence.paired.rowCount, planned.paired.rowIds.length);
  assert.equal(evidence.paired.median.maeMs, planned.paired.median.maeMs);
  const eligible = planned.paired.rowIds.length >= 5 && planned.paired.candidate.maeMs <= planned.paired.median.maeMs;
  assert.equal(result.activationEligibility.status, eligible ? 'ELIGIBLE' : 'REQUIRES_EXPERIMENTAL_ACK');

  const modelRevisionId = result.modelRevisionId;
  const activation = {
    modelRevisionId, expectedActiveModelRevisionId: null, expectedActivationVersion: 0,
    reason: 'Verify the v2 activation gate', commandId: crypto.randomUUID(),
  };
  if (!eligible) {
    await expectError(c, ACTIVATE, activation, 'EXPERIMENTAL_CONFIRMATION_REQUIRED');
  }
  const applied = await tool(c, ACTIVATE, { ...activation, commandId: crypto.randomUUID(), acceptExperimental: !eligible });
  assert.equal(applied.decision, eligible ? 'ELIGIBLE' : 'EXPERIMENTAL_ACCEPTED');
  assert.equal(applied.activeModelRevisionId, modelRevisionId);
  const replay = accepted(await commit(c, REGISTER, args));
  assert.equal(replay.modelRevisionId, modelRevisionId);
});

test('v3 registers a fit-only bundle and measures real forecasts after explicit activation', async (t) => {
  const c = setup(t);
  const { datasetRevisionId, bundle, bundleBytes, plans } = await fitBundle(t, c, 6, undefined, { fitOnly: true });
  assert.deepEqual(bundle.evaluation.modes, {});
  assert.equal(bundle.artifact.n, plans.length);
  assert.deepEqual(bundle.provenance.fitRowIds, bundle.provenance.selectedRowIds);

  const partialFit = structuredClone(bundle);
  partialFit.provenance.fitRowIds.pop();
  const historicalReport = structuredClone(bundle);
  historicalReport.evaluation.modes.ROLLING_PLAN_PLANNED = {};
  const pointScores = structuredClone(bundle);
  pointScores.artifact.selection.scores.median = 0;
  const intervalScores = structuredClone(bundle);
  intervalScores.artifact.intervalSelection.metrics.BAYESIAN_PREDICTIVE = { meanIntervalScore: 0 };
  for (const [value, reason] of [
    [partialFit, 'INVALID_SELECTED_ROSTER'], [historicalReport, 'INVALID_EVALUATION_MODES'],
    [pointScores, 'INVALID_FIT_ONLY_POINT_SELECTION'], [intervalScores, 'INVALID_FIT_ONLY_INTERVAL_SELECTION'],
  ]) {
    const args = await upload(c, REGISTER, { datasetRevisionId }, value);
    const failure = refused(await commit(c, REGISTER, args), 'INVALID_ARTIFACT');
    assert.equal(failure.details.reason, reason);
  }

  const args = await upload(c, REGISTER, { datasetRevisionId }, bundleBytes);
  const result = accepted(await commit(c, REGISTER, args));
  const { modelRevisionId } = result;
  assert.deepEqual(result.evaluationSummary, []);
  assert.deepEqual(result.activationEligibility, { status: 'ELIGIBLE', reasons: [] });
  const before = await tool(c, MODELS, { view: 'detail', modelRevisionId });
  assert.equal(before.activeModelRevisionId, null);
  assert.equal(before.revision.protocolVersion, 3);
  assert.equal(before.revision.fitCount, plans.length);
  assert.equal(before.trainingEvaluation, null);
  assert.deepEqual(before.evidence.map(({ kind, source, status }) => ({ kind, source, status })),
    [{ kind: 'ISSUED_FORECASTS', source: 'issued', status: 'UNAVAILABLE' }]);

  const activation = {
    modelRevisionId, expectedActiveModelRevisionId: null, expectedActivationVersion: 0,
    reason: 'Verify explicit fit-only activation', commandId: crypto.randomUUID(),
  };
  const applied = await tool(c, ACTIVATE, activation);
  assert.equal(applied.activeModelRevisionId, modelRevisionId);
  assert.equal(applied.decision, 'ELIGIBLE');
  assert.deepEqual(await tool(c, ACTIVATE, activation), { ...applied, replayed: true });
  await expectError(c, ACTIVATE, { ...activation, commandId: crypto.randomUUID() }, 'MODEL_ACTIVATION_CONFLICT');

  const issuedTarget = await completed(c, 2_500);
  await capture(c);
  const estimate = accepted((await mcp(c, 'GetSavedEstimate', { planId: issuedTarget.planId })).value.result);
  assert.equal(estimate.serverEstimation.modelRevisionId, modelRevisionId);
  const after = await tool(c, MODELS, { view: 'detail', modelRevisionId });
  assert.equal(after.evidence.length, 1);
  assert.equal(after.evidence[0].source, 'issued');
  assert.equal(after.evidence[0].status, 'AVAILABLE');
  assert.equal(after.evidence[0].summary.metrics.pointCaseCount, 1);
  assert.equal(after.evidence[0].summary.metrics.totalActualMs, 2_500);
});

test('v4 requires evidence-backed teacher decisions and registers the newly reviewed complete roster', async (t) => {
  const c = setup(t);
  const missing = await completed(c, 2_000);
  const amended = await completed(c, 3_000);
  const disputed = await completed(c, 4_000);
  const skipped = await completed(c, 5_000);
  const incomplete = await plannedAtlm(c, crypto.randomUUID());
  await ok(c, 'StartPlan', { planId: incomplete.planId }, 0);
  c.advance(6_000);
  await ok(c, 'FinishPlan', { planId: incomplete.planId, allowIncomplete: true, reason: 'Legacy incomplete stages' }, 1);
  c.advance(1);
  const unfinished = await plannedAtlm(c, crypto.randomUUID());
  c.db.sqlite.prepare('DELETE FROM estimation_jobs WHERE owner_id=? AND plan_id=?').run(OWNER, missing.planId);
  const snapshot = await capture(c);
  const byPlan = new Map(snapshot.rows.map((row) => [row.planId, row]));
  assert.equal(byPlan.get(missing.planId).source.actualMs, null);
  assert.ok(byPlan.get(incomplete.planId).rawReasons.includes('RESULT_NOT_VERIFIED'));
  assert.equal(byPlan.get(incomplete.planId).source.actualMs, 6_000);

  const row = (planId) => teacherAnnotation(byPlan.get(planId).rowId, null);
  const ignore = (planId, reasons, exclusionEvidence) => ({
    rowId: byPlan.get(planId).rowId, groupId: null, eligibility: 'EXCLUDED', reasons, annotation: null,
    ...(exclusionEvidence === undefined ? {} : { exclusionEvidence }),
  });
  const recovered = row(missing.planId);
  recovered.annotation.actualTime = {
    actualMs: 2_000, evidence: { journal: { kind: 'PLAN', id: missing.planId }, basis: 'The archived work log confirms 2 seconds.' },
  };
  const corrected = row(amended.planId);
  corrected.annotation.actualTime = { actualMs: 0, evidence: 'The interval contained waiting only.' };
  const exclusions = [
    ignore(disputed.planId, ['ACTUAL_TIME_UNVERIFIED', 'USER_REQUESTED_SKIP'], {
      userDecision: 'The user authorized exclusion of this plan in their saved decision.',
      timing: 'The journal disproves the frozen total. No separate measure remains.',
    }),
    ignore(skipped.planId, ['USER_REQUESTED_SKIP'], {
      userDecision: 'The user explicitly excluded this plan under the standing rule for this plan ID.',
    }),
    ignore(unfinished.planId, ['PLAN_NOT_COMPLETED']),
  ];
  const document = {
    schemaVersion: 1, contract: 'atlm-teacher-annotations-v2', snapshotId: snapshot.snapshotId, parentDatasetRevisionId: null,
    rows: [recovered, corrected, row(incomplete.planId), ...exclusions],
  };
  const silentTimeExclusion = structuredClone(document);
  silentTimeExclusion.rows[3].reasons = ['ACTUAL_TIME_UNVERIFIED'];
  silentTimeExclusion.rows[3].exclusionEvidence = { timing: exclusions[0].exclusionEvidence.timing };
  const silentFeatureExclusion = structuredClone(document);
  silentFeatureExclusion.rows[4].reasons = ['ACTUAL_FEATURES_UNVERIFIED'];
  delete silentFeatureExclusion.rows[4].exclusionEvidence;
  const genericEvidence = structuredClone(document);
  genericEvidence.rows[4].exclusionEvidence = 'The teacher cannot verify this plan.';
  for (const [invalid, plan] of [
    [silentTimeExclusion, disputed], [silentFeatureExclusion, skipped], [genericEvidence, skipped],
  ]) {
    const args = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, invalid);
    const failure = refused(await commit(c, SAVE_DATASET, args), 'INVALID_TEACHER_DATASET');
    assert.equal(failure.details.reason, 'USER_DECISION_REQUIRED');
    assert.equal(failure.details.planId, plan.planId);
    assert.equal(failure.details.rowId, byPlan.get(plan.planId).rowId);
    assert.match(failure.message, /уточните их у пользователя/);
  }
  const falseStatus = structuredClone(document);
  falseStatus.rows[4].reasons.push('PLAN_NOT_COMPLETED');
  const falseStatusArgs = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, falseStatus);
  assert.match(refused(await commit(c, SAVE_DATASET, falseStatusArgs), 'INVALID_TEACHER_DATASET').message,
    /Exclusion does not match/);
  const datasetList = await tool(c, DATASET, { view: 'list', snapshotId: snapshot.snapshotId });
  assert.deepEqual(datasetList.rows, []);
  const forged = structuredClone(document);
  forged.rows[0].annotation.actualTime.evidence.journal.id = skipped.planId;
  const forgedArgs = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, forged);
  const forgedResult = refused(await commit(c, SAVE_DATASET, forgedArgs), 'INVALID_TEACHER_DATASET');
  assert.equal(forgedResult.details.reason, 'TRACKER_EVIDENCE_NOT_FOUND');
  const forgedApproval = structuredClone(document);
  forgedApproval.rows[4].exclusionEvidence.userDecision = { kind: 'PLAN', id: disputed.planId };
  const approvalArgs = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, forgedApproval);
  assert.equal(refused(await commit(c, SAVE_DATASET, approvalArgs), 'INVALID_TEACHER_DATASET').details.reason,
    'TRACKER_EVIDENCE_NOT_FOUND');

  const first = await save(c, document);
  assert.deepEqual(accepted(await commit(c, SAVE_DATASET, first.args)), { ...first.saved, replayed: true });
  const before = await fitSavedBundle(t, c, first.saved, 4);
  assert.equal(before.dataset.contract, 'atlm-teacher-dataset-v2');
  assert.equal(before.bundle.artifact.n, 3);
  assert.deepEqual(before.bundle.evaluation.modes, {});
  const trained = new Map(before.dataset.rows.map((item) => [item.planId, item]));
  assert.equal(trained.get(missing.planId).source.actualMs, null);
  assert.equal(trained.get(missing.planId).annotation.actualTime.actualMs, 2_000);
  assert.equal(trained.get(amended.planId).source.actualMs, 3_000);
  assert.equal(trained.get(amended.planId).annotation.actualTime.actualMs, 0);
  assert.deepEqual(trained.get(disputed.planId).exclusionEvidence, exclusions[0].exclusionEvidence);
  const olderV4 = structuredClone(before.dataset);
  const formerlyUnresolved = olderV4.rows.find((item) => item.planId === disputed.planId);
  formerlyUnresolved.reasons = ['ACTUAL_TIME_UNVERIFIED'];
  formerlyUnresolved.exclusionEvidence = exclusions[0].exclusionEvidence.timing;
  assert.deepEqual(readAtlmTeacherDataset(olderV4).trainingRows, readAtlmTeacherDataset(before.dataset).trainingRows);

  await ok(c, 'UpdatePlanMetadata', { planId: amended.planId, title: 'Rechecked source' }, 2);
  c.advance(1);
  const next = await capture(c);
  const reviewed = await save(c, { ...document, snapshotId: next.snapshotId, parentDatasetRevisionId: first.saved.datasetRevisionId });
  const fresh = await fitSavedBundle(t, c, reviewed.saved, 4);
  const changed = fresh.dataset.rows.find((item) => item.planId === amended.planId);
  assert.notEqual(changed.source.sourceGeneration, trained.get(amended.planId).source.sourceGeneration);
  assert.deepEqual(changed.annotation, trained.get(amended.planId).annotation);
  assert.deepEqual(changed.annotationOrigin, { kind: 'NEW' });
  assert.ok(changed.annotationRecordedAt > trained.get(amended.planId).annotationRecordedAt);
  const stale = await upload(c, REGISTER, { datasetRevisionId: before.datasetRevisionId }, before.bundleBytes);
  refused(await commit(c, REGISTER, stale), 'MODEL_SOURCES_CHANGED');

  const args = await upload(c, REGISTER, { datasetRevisionId: fresh.datasetRevisionId }, fresh.bundleBytes);
  const result = accepted(await commit(c, REGISTER, args));
  assert.deepEqual(result.evaluationSummary, []);
  const detailed = await tool(c, MODELS, { view: 'detail', modelRevisionId: result.modelRevisionId });
  assert.equal(detailed.revision.protocolVersion, 4);
  assert.equal(detailed.revision.fitCount, 3);
  assert.equal(detailed.evidence.length, 1);
  const activation = { modelRevisionId: result.modelRevisionId, expectedActiveModelRevisionId: null,
    expectedActivationVersion: 0, reason: 'Explicit v4 activation', commandId: crypto.randomUUID() };
  assert.equal((await tool(c, ACTIVATE, activation)).activeModelRevisionId, result.modelRevisionId);
});

test('v4 status exclusions cannot create a false user skip that survives later completion', async (t) => {
  const c = setup(t);
  const unfinished = await plannedAtlm(c, crypto.randomUUID());
  const deleted = await plannedAtlm(c, crypto.randomUUID());
  await ok(c, 'DeletePlan', { planId: deleted.planId }, 0);
  const snapshot = await capture(c);
  const statusReasons = new Map([[unfinished.planId, 'PLAN_NOT_COMPLETED'], [deleted.planId, 'PLAN_DELETED']]);
  const document = {
    schemaVersion: 1, contract: 'atlm-teacher-annotations-v2', snapshotId: snapshot.snapshotId, parentDatasetRevisionId: null,
    rows: snapshot.rows.map((row) => ({
      rowId: row.rowId, groupId: null, eligibility: 'EXCLUDED', reasons: [statusReasons.get(row.planId)], annotation: null,
    })),
  };
  for (const planId of statusReasons.keys()) {
    const rowId = snapshot.rows.find((row) => row.planId === planId).rowId;
    for (const [reason, errorReason] of [
      ['USER_REQUESTED_SKIP', 'USER_DECISION_REQUIRED'],
      ['ACTUAL_FEATURES_UNVERIFIED', 'PLAN_STATUS_REASON_REQUIRED'],
    ]) {
      const invalid = structuredClone(document);
      const row = invalid.rows.find((item) => item.rowId === rowId);
      row.reasons = [reason];
      if (reason === 'USER_REQUESTED_SKIP') row.reasons.push(statusReasons.get(planId));
      const args = await upload(c, SAVE_DATASET, { snapshotId: snapshot.snapshotId }, invalid);
      const failure = refused(await commit(c, SAVE_DATASET, args), 'INVALID_TEACHER_DATASET');
      assert.equal(failure.details.reason, errorReason);
      assert.equal(failure.details.planId, planId);
    }
  }
  assert.deepEqual((await tool(c, DATASET, { view: 'list', snapshotId: snapshot.snapshotId })).rows, []);

  const first = await save(c, document);
  const { value: prior } = await download(c, DATASET, { datasetRevisionId: first.saved.datasetRevisionId });
  assert.ok(prior.rows.every((row) => !row.reasons.includes('USER_REQUESTED_SKIP')));
  const archived = structuredClone(prior);
  archived.rows[0].reasons = ['USER_REQUESTED_SKIP'];
  assert.deepEqual(readAtlmTeacherDataset(archived).trainingRows, []);

  await completeAtlm(c, unfinished, 1_000);
  const current = await capture(c);
  const allowed = await save(c, {
    ...document, snapshotId: current.snapshotId, parentDatasetRevisionId: first.saved.datasetRevisionId,
    rows: current.rows.map((row) => row.planId === unfinished.planId
      ? teacherAnnotation(row.rowId, null)
      : document.rows.find((item) => item.rowId === row.rowId)),
  });
  const { value: reviewed } = await download(c, DATASET, { datasetRevisionId: allowed.saved.datasetRevisionId });
  assert.deepEqual(readAtlmTeacherDataset(reviewed).trainingRows.map((row) => row.planId), [unfinished.planId]);
});

test('STEP revisions retain zero, the group split, original scope and immutable transfer bytes', async (t) => {
  const c = setup(t);
  const a = await completed(c, 0), b = await completed(c, 45000);
  upgradeToSteps(c);
  const { stepSnapshotId: snapshotId } = await tool(c, SNAPSHOT, snapshotArgs());
  const snapshot = await download(c, SNAPSHOT, { mode: 'read', snapshotId });
  const doc = { schemaVersion: 2, contract: 'atlm-step-annotations-v1', snapshotId,
    trainingPlanIds: [a.planId], holdoutPlanIds: [b.planId],
    rows: snapshot.value.rows.map(({ planId, stepId, originalPlanDigest }) => ({
      planId, stepId, originalPlanDigest, agentTask: taskV4(),
    })) };
  const bad = await upload(c, SAVE_DATASET, { snapshotId }, { ...doc, holdoutPlanIds: [a.planId] });
  refused(await commit(c, SAVE_DATASET, bad), 'INVALID_TEACHER_DATASET');
  const { args, saved } = await save(c, doc);
  const datasetRevisionId = saved.datasetRevisionId;
  assert.equal(accepted(await commit(c, SAVE_DATASET, args)).datasetRevisionId, datasetRevisionId);
  assert.equal((await tool(c,DATASET,{view:'list',snapshotId})).revisions[0].datasetRevisionId,datasetRevisionId);
  const file = await download(c, DATASET, { datasetRevisionId });
  assert.equal(saved.datasetDigest, file.file.sha256);
  assert.deepEqual(file.value.rows.map(r => [r.actualMs, r.assignment, r.featureOrigin]),
    [[0,'TRAIN','RETROSPECTIVE_PLANNED'],[45000,'HOLDOUT','RETROSPECTIVE_PLANNED']]);
  assert(file.value.rows.every(r => r.eligibility === 'ELIGIBLE' && r.annotationRecordedAt >= r.capturedAt));
  assert(file.value.rows.every(r => r.sourceAvailableAt === r.annotationRecordedAt));
  const first = await tool(c, DATASET, {datasetRevisionId,view:'rows',limit:1});
  const second = await tool(c, DATASET, {datasetRevisionId,view:'rows',limit:1,cursor:first.nextCursor});
  assert.equal(first.rows[0].stepId,a.step.stepId);
  assert.equal(second.rows[0].stepId,b.step.stepId);
  assert.equal(second.nextCursor,null);
  await expectError(c, DATASET, {datasetRevisionId,view:'summary'},'DATASET_REVISION_NOT_FOUND',OTHER);
  assert.throws(() => c.db.sqlite.prepare('UPDATE atlm_step_dataset_rows SET ordinal=42 WHERE owner_id=?').run(OWNER),/IMMUTABLE/);
});

async function legacyStepInput(c, planId, stepId) {
  const { currentRequirementsDigest } = await tool(c, 'GetTaskAssessment', { planId, stepId, schemaVersion: undefined });
  return atlmAssessment(c, planId, taskV4(), { stepId, expectedRequirementsDigest: currentRequirementsDigest });
}

async function correctLegacyStep(c, input, expectedVersion) {
  await tool(c, 'SaveTaskAssessment', {
    commandId: crypto.randomUUID(), expectedVersion,
    payload: { ...input, userDirected: true, predictionRequest: { method: 'ATLM', methodVersion: 1 } },
  });
}

test('STEP history reset accepts saved corrections only for provably unchanged measured stages', async (t) => {
  const c = setup(t);
  const measured = await completed(c, 12000);
  const changed = await completed(c, 3200);
  const unmeasured = await plannedAtlm(c, crypto.randomUUID());
  await ok(c, 'StartPlan', { planId: unmeasured.planId }, 0);
  c.advance(5000);
  await ok(c, 'SetStepStatus', { stepId: unmeasured.step.stepId, status: 'DONE' }, 1);
  await ok(c, 'FinishPlan', { planId: unmeasured.planId }, 1);
  // Reproduce the input loss of migration 0026, retaining receipts and both clocks.
  c.db.sqlite.exec('DROP TRIGGER atlm_input_no_delete; DELETE FROM plan_estimation_inputs');
  c.db.sqlite.prepare('UPDATE estimation_owner_state SET data_reset_at=? WHERE owner_id=?').run(c.now(), OWNER);
  upgradeToSteps(c);
  const before = await tool(c, SNAPSHOT, snapshotArgs());
  await ok(c, 'UpdatePlanMetadata', {
    planId: measured.planId, description: 'Outside the Markdown requirements',
    planCreatedAt: { precision: 'dateOnly', on: '2026-10-10', timeZone: 'UTC' },
  }, 2);
  await ok(c, 'UpdatePlanMetadata', { planId: changed.planId, title: 'Revised scope' }, 2);
  c.advance(1000);
  for (const { planId, step } of [measured, changed, unmeasured]) {
    await correctLegacyStep(c, await legacyStepInput(c, planId, step.stepId), 0);
  }
  const { stepSnapshotId: snapshotId } = await tool(c, SNAPSHOT, snapshotArgs());
  const read = async (id) => (await download(c, SNAPSHOT, { mode: 'read', snapshotId: id })).value.rows;
  assert.equal((await read(before.stepSnapshotId))[0].reason, 'MISSING_STEP_ASSESSMENT');
  const [acceptedRow, stale, missing] = await read(snapshotId);
  assert.equal(stale.reason, 'MISSING_STEP_ASSESSMENT');
  assert.equal(missing.reason, 'TIME_UNMEASURED');
  assert.equal(missing.actualMs, null);
  assert.equal(acceptedRow.reason, null);
  assert.equal(acceptedRow.actualMs, 12000);
  assert.equal(acceptedRow.capturedAt, acceptedRow.firstStartedAt);
  assert.equal(acceptedRow.sourceAvailableAt, c.now());
  assert.equal(acceptedRow.annotationRecordedAt, c.now());
  assert.equal(acceptedRow.featureOrigin, 'RETROSPECTIVE_PLANNED');
  assert.equal(acceptedRow.originalPlanDigest, null);
  const doc = { schemaVersion: 2, contract: 'atlm-step-annotations-v1', snapshotId, rows: [] };
  const { saved } = await save(c, doc);
  assert.equal(saved.counts.eligible, 1);
  const { latestAssessment } = await tool(c, 'GetTaskAssessment', {
    planId: measured.planId, stepId: measured.step.stepId, schemaVersion: undefined,
  });
  c.advance(1000);
  const revised = latestAssessment.payload;
  revised.context.agentTask.requiredReviewPasses = 4;
  await correctLegacyStep(c, revised, latestAssessment.revision);
  const next = await tool(c, SNAPSHOT, snapshotArgs());
  const updated = await save(c, { ...doc, snapshotId: next.stepSnapshotId });
  const dataset = async (datasetRevisionId) => (await download(c, DATASET, { datasetRevisionId })).value;
  const original = await dataset(saved.datasetRevisionId);
  const current = await dataset(updated.saved.datasetRevisionId);
  const { stepTrainingInputs } = await import('../worker/atlm/step-model.js');
  assert.equal(current.rows[0].agentTask.requiredReviewPasses, 4);
  assert.equal(current.rows[0].actualMs, acceptedRow.actualMs);
  assert.equal(current.rows[0].annotationRecordedAt, c.now());
  assert.deepEqual(original.rows[0].agentTask, acceptedRow.agentTask);
  assert.notDeepEqual(stepTrainingInputs(current).numerical[0].features, stepTrainingInputs(original).numerical[0].features);
  const patch = { planId: changed.planId, stepId: changed.step.stepId, originalPlanDigest: null, agentTask: taskV4() };
  const args = await upload(c, SAVE_DATASET, { snapshotId }, { ...doc, rows: [patch] });
  const failure = refused(await commit(c, SAVE_DATASET, args), 'INVALID_TEACHER_DATASET');
  assert.equal(failure.details.reason, 'UNVERIFIED_RETROSPECTIVE_SOURCE');
});

test('STEP history reset respects archived requirements even when an edit matches the current target', async (t) => {
  const c = setup(t);
  const unchanged = await completed(c, 1000);
  const changed = await completed(c, 2000);
  c.db.sqlite.exec(`
    INSERT INTO estimation_v3_archive_plan_inputs SELECT rowid, *, first_started_at FROM plan_estimation_inputs;
    DROP TRIGGER atlm_input_no_delete;
    DELETE FROM plan_estimation_inputs;
  `);
  c.db.sqlite.prepare('UPDATE estimation_owner_state SET data_reset_at=? WHERE owner_id=?').run(c.now(), OWNER);
  upgradeToSteps(c);
  await ok(c, 'UpdatePlanMetadata', { planId: changed.planId, title: 'New requirements' }, 2);
  for (const { planId, step } of [unchanged, changed]) {
    await correctLegacyStep(c, await legacyStepInput(c, planId, step.stepId), 0);
  }
  const { stepSnapshotId: snapshotId } = await tool(c, SNAPSHOT, snapshotArgs());
  const snapshot = await download(c, SNAPSHOT, { mode: 'read', snapshotId });
  assert.deepEqual(snapshot.value.rows.map(row => row.reason), [null, 'MISSING_STEP_ASSESSMENT']);
});

test('STEP model registration validates all sources, has independent activation and replays rollback', async (t) => {
  const {trainStepModel,evaluateStepModel,STEP_RECIPE,predictStep} = await import('../worker/atlm/step-model.js');
  const {assessForStart} = await import('./fixtures/tracker-db.mjs');
  const c=setup(t), planId=crypto.randomUUID();
  await ok(c,'CreatePlan',{planId,title:'Two measured stages',planText:'# Study\n\n## Этап 1. First\nFirst action\n\n## Этап 2. Second\nSecond action',planCreatedAt:{precision:'dateOnly',on:'2026-10-01',timeZone:'UTC'}});
  await assessForStart(c,planId);
  const firstStep = c.db.sqlite.prepare('SELECT step_id FROM plan_steps ORDER BY ordinal LIMIT 1').get().step_id;
  const qualitative = await legacyStepInput(c, planId, firstStep);
  await ok(c, 'RecordAssessment', qualitative, 0);
  await ok(c,'StartPlan',{planId},0);
  for(const {step_id:stepId} of c.db.sqlite.prepare('SELECT step_id FROM plan_steps ORDER BY ordinal').all()){
    await ok(c,'SetStepStatus',{stepId,status:'RUNNING'},1);c.advance(50000);
    await ok(c,'SetStepStatus',{stepId,status:'DONE'},2);
  }
  await ok(c,'FinishPlan',{planId},1);
  upgradeToSteps(c);
  c.advance(1000);
  qualitative.context.agentTask.requiredReviewPasses = 3;
  await correctLegacyStep(c, qualitative, 1);
  const {stepSnapshotId:snapshotId}=await tool(c,SNAPSHOT,snapshotArgs());
  const snap=(await download(c,SNAPSHOT,{mode:'read',snapshotId})).value;
  assert.equal(snap.rows[0].reason, null);
  assert.equal(snap.rows[0].featureOrigin, 'RETROSPECTIVE_PLANNED');
  assert.equal(snap.rows[0].agentTask.requiredReviewPasses, 3);
  assert.equal(snap.rows[0].sourceAvailableAt, c.now());
  const {saved}=await save(c,{schemaVersion:2,contract:'atlm-step-annotations-v1',snapshotId,rows:snap.rows.slice(1).map(r=>
    ({planId,stepId:r.stepId,originalPlanDigest:r.originalPlanDigest,agentTask:taskV4()}))});
  const datasetRevisionId=saved.datasetRevisionId,d=(await download(c,DATASET,{datasetRevisionId})).value;
  const artifact=await trainStepModel(d,saved.datasetDigest),evaluation=await evaluateStepModel(d,artifact);
  assert.deepEqual(artifact,await trainStepModel(d,saved.datasetDigest));
  assert.deepEqual([artifact.stepCount,artifact.planCount],[2,1]);
  assert.equal(artifact.engines.RIDGE.artifact.metric,'STEP_ACTIVE');
  const {predictAtlmV4Regression}=await import('../worker/atlm/model.js');
  assert.equal(predictAtlmV4Regression(artifact.engines.RIDGE.artifact,d.rows[0].features).reason,'INVALID_ARTIFACT');
  const bundle={schemaVersion:1,contract:'atlm-step-model-bundle-v1',datasetRevisionId,datasetDigest:saved.datasetDigest,artifact,evaluation,
    provenance:{recipeId:STEP_RECIPE,sources:artifact.sources,stepCount:2,planCount:1}};
  const bad=structuredClone(bundle);bad.artifact.sources.pop();
  refused(await commit(c,REGISTER,await upload(c,REGISTER,{datasetRevisionId},bad)),'INVALID_ARTIFACT');
  const register=async()=>accepted(await commit(c,REGISTER,await upload(c,REGISTER,{datasetRevisionId},bundle))).modelRevisionId;
  const a=await register(),b=await register();
  assert.equal((await tool(c,MODELS,{view:'detail',modelRevisionId:a})).activeModelRevisionId,null);
  const performance = async (id) => (await tool(c, MODELS, { view: 'detail', modelRevisionId: id })).issuedPerformance;
  assert.equal((await performance(a)).releasedAt, null);
  const prepareTarget = async (mode = 'SEQUENTIAL') => {
    const target = crypto.randomUUID();
    await ok(c, 'CreatePlan', { planId: target, title: 'Issued forecast', observationUnit: 'STEP', schedule: { mode },
      planText: '# Forecast\n\n## Этап 1. First\nAction', planCreatedAt: { precision: 'dateOnly', on: '2026-10-01', timeZone: 'UTC' } });
    const stepId = c.db.sqlite.prepare('SELECT step_id FROM plan_steps WHERE plan_id=?').get(target).step_id;
    const { currentRequirementsDigest } = await tool(c, 'GetTaskAssessment', { planId: target, stepId, schemaVersion: undefined });
    const input = await atlmAssessment(c, target, taskV4(), {
      stepId, expectedRequirementsDigest: currentRequirementsDigest, predictionRequest: { method: 'ATLM', methodVersion: 1 },
    });
    await ok(c, 'RecordAssessment', input, 0);
    return { target, stepId, input };
  };
  const old = await prepareTarget();
  c.advance(1000);
  const releasedAt = c.now();
  const activate=(id,previous,version)=>({commandId:crypto.randomUUID(),modelRevisionId:id,expectedActiveModelRevisionId:previous,
    expectedActivationVersion:version,reason:'Проверка переключения STEP'});
  await tool(c,ACTIVATE,activate(a,null,0));await tool(c,ACTIVATE,activate(b,a,1));
  await expectError(c,ACTIVATE,activate(a,b,1),'MODEL_ACTIVATION_CONFLICT');
  const back=activate(a,b,2);
  assert.equal((await tool(c,ACTIVATE,back)).activationVersion,3);
  assert.equal((await tool(c,ACTIVATE,back)).replayed,true);
  const exported=await download(c,MODELS,{modelRevisionId:a,fileKind:'ARTIFACT'});
  assert.equal(predictStep(exported.value,d.rows[0].features).pointMs,50000);
  assert.equal((await tool(c,MODELS,{view:'list',observationUnit:'STEP'})).models.length,2);
  const readRegistry = () => call(c, '/api/tracker/model-revisions?view=list&observationUnit=STEP&limit=1');
  const firstPage = await readRegistry();
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.value.models[0].modelRevisionId, b);
  assert.equal(firstPage.value.activeRevision.modelRevisionId, a);
  assert.equal(firstPage.value.activeRevision.activatedAt, c.now());
  assert.equal(firstPage.value.activeRevision.pointEngine, 'RIDGE');
  assert.equal(firstPage.value.activeRevision.stepCount, 2);
  assert.equal(firstPage.value.servingModelRevisionId, a);
  assert.equal(firstPage.value.sourceProblem, null);
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM estimation_active_revisions').get().n,0);
  await ok(c, 'StartPlan', { planId: old.target }, 0);
  await ok(c, 'SetStepStatus', { stepId: old.stepId, status: 'RUNNING' }, 1);
  c.advance(30000);
  await ok(c, 'SetStepStatus', { stepId: old.stepId, status: 'DONE' }, 2);
  await ok(c, 'FinishPlan', { planId: old.target }, 1);
  assert.equal((await performance(a)).plansWithForecasts, 0);
  const { target, stepId, input } = await prepareTarget();
  await ok(c, 'StartPlan', { planId: target }, 0);
  const waiting = await performance(a);
  assert.equal(waiting.releasedAt, releasedAt);
  assert.equal(waiting.plansWithForecasts, 1);
  assert.deepEqual(waiting.plan, { issuedCount: 1, comparedCount: 0, maeMs: null, wapePercent: null });
  assert.deepEqual(waiting.step, waiting.plan);
  await ok(c,'SetStepStatus',{stepId,status:'RUNNING'},1);c.advance(15000);
  const estimate=async()=>(await mcp(c,'GetSavedEstimate',{planId:target})).value.result.structuredContent;
  assert.equal((await estimate()).remaining.pointMs,35000);
  await ok(c,'SetStepStatus',{stepId,status:'BLOCKED'},2);c.advance(60000);
  assert.equal((await estimate()).remaining.pointMs,35000);
  await ok(c,'SetStepStatus',{stepId,status:'DONE'},3);
  assert.equal((await estimate()).remaining.pointMs,0);
  await ok(c,'SetStepStatus',{stepId,status:'RUNNING'},4);c.advance(40000);
  await tool(c,ACTIVATE,activate(b,a,3));
  const result=await estimate();
  assert.equal(result.modelRevisionId,a);assert.equal(result.serverEstimation.pointMs,50000);
  assert.equal(result.remaining.steps[0].exhausted,true);
  input.context.agentTask.reuseLevel = 0;
  await ok(c, 'RecordAssessment', { ...input, userDirected: true, reason: 'Исправлен объём повторного использования' }, 1);
  const updated = await estimate();
  assert.equal(updated.current.steps[0].modelRevisionId, b);
  assert.equal(updated.current.serverEstimation.pointMs, updated.current.steps[0].pointMs);
  assert.equal(updated.current.serverEstimation.status, 'AVAILABLE');
  assert.deepEqual(updated.steps, result.steps);
  assert.equal(updated.remaining.steps[0].stepActiveMs, 55000);
  await ok(c, 'SetStepStatus', { stepId, status: 'DONE' }, 5);
  await ok(c, 'FinishPlan', { planId: target }, 1);
  const http = await call(c, '/api/tracker/model-revisions?view=detail&modelRevisionId=' + encodeURIComponent(a));
  assert.equal(http.status, 200);
  assert.deepEqual(http.value.issuedPerformance, {
    releasedAt, plansWithForecasts: 1,
    plan: { issuedCount: 1, comparedCount: 1, maeMs: 65000, wapePercent: 6500000 / 115000 },
    step: { issuedCount: 1, comparedCount: 1, maeMs: 5000, wapePercent: 500000 / 55000 },
  });
  assert.equal((await performance(b)).plansWithForecasts, 0);
  const unknown = await prepareTarget('UNKNOWN');
  await ok(c, 'StartPlan', { planId: unknown.target }, 0);
  await ok(c, 'SetStepStatus', { stepId: unknown.stepId, status: 'RUNNING' }, 1);
  c.advance(60000);
  await ok(c, 'SetStepStatus', { stepId: unknown.stepId, status: 'DONE' }, 2);
  await ok(c, 'FinishPlan', { planId: unknown.target }, 1);
  const byStep = await performance(b);
  assert.equal(byStep.plansWithForecasts, 1);
  assert.equal(byStep.plan.issuedCount, 0);
  assert.deepEqual(byStep.step, { issuedCount: 1, comparedCount: 1, maeMs: 10000, wapePercent: 100 / 6 });
  const duringDeletion = await prepareTarget();
  const expectedStart = await tool(c, 'GetSavedEstimate', { planId: duringDeletion.target, schemaVersion: undefined });
  assert.equal(expectedStart.sourceValid, true);
  let deletedDuringStart = false;
  const prepare = c.db.prepare;
  const mock = t.mock.method(c.db, 'prepare', function(sql) {
    const statement = prepare.call(this, sql);
    if (!sql.includes('INSERT OR IGNORE INTO command_receipts') || !sql.includes('SELECT version FROM plans')) {
      return statement;
    }
    const bind = statement.bind.bind(statement);
    statement.bind = (...args) => {
      const bound = bind(...args);
      const run = bound.run.bind(bound);
      bound.run = async () => {
        mock.mock.restore();
        await ok(c, 'DeletePlan', { planId }, 2);
        deletedDuringStart = true;
        return run();
      };
      return bound;
    };
    return statement;
  });
  await ok(c, 'StartPlan', { planId: duringDeletion.target }, 0);
  assert.equal(deletedDuringStart, true);
  const captured = await tool(c, 'GetSavedEstimate', { planId: duringDeletion.target, schemaVersion: undefined });
  assert.equal(captured.sourceValid, false);
  assert.deepEqual(captured.serverEstimation, expectedStart.serverEstimation);
  await expectError(c,ACTIVATE,activate(a,b,4),'MODEL_SOURCES_CHANGED');
  const invalidated = await readRegistry();
  assert.equal(invalidated.status, 200);
  assert.equal(invalidated.value.activeRevision.modelRevisionId, b);
  assert.equal(invalidated.value.servingModelRevisionId, b);
  assert.equal(invalidated.value.sourceProblem, 'MODEL_SOURCES_CHANGED');
  assert.equal((await estimate()).modelRevisionId,a);
  assert.equal((await performance(b)).step.comparedCount, 1);

  const afterDeletion = await prepareTarget();
  const readAfterDeletion = async () =>
    (await tool(c, 'GetSavedEstimate', { planId: afterDeletion.target, schemaVersion: undefined }));
  const planned = await readAfterDeletion();
  assert.equal(planned.sourceValid, false);
  assert.equal(planned.modelRevisionId, b);
  assert.equal(planned.steps[0].forecastsByEngine.RIDGE.pointMs, 50000);
  assert.equal(planned.steps[0].forecastsByEngine.BAYESIAN.pointMs, 50000);
  assert.equal(planned.serverEstimation.pointMs, 50000);
  const assessment = await tool(c, 'GetTaskAssessment', {
    planId: afterDeletion.target, stepId: afterDeletion.stepId, schemaVersion: undefined,
  });
  assert.equal(assessment.latestAssessment.serverEstimation.pointMs, 50000);
  await ok(c, 'StartPlan', { planId: afterDeletion.target }, 0);
  const started = await readAfterDeletion();
  assert.equal(started.sourceValid, false);
  assert.deepEqual(started.serverEstimation, planned.serverEstimation);
  assert.equal((await performance(b)).step.issuedCount, 3);
  await ok(c, 'DeletePlan', { planId: target }, 2);
  assert.equal((await performance(a)).plansWithForecasts, 0);

});
