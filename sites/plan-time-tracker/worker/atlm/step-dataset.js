import { appError, dbFirst, dbAll, isPlainRecord, UUID } from '../shared/index.js';
import { normalizeAgentTask } from './model.js';
import { measureStepWindows, clippedParentWindows } from '../tracker/step-time.js';
import {
  hashAtlmTextChunks,
  materializeAtlmRevisionFile,
  readAtlmRevisionFilePart,
} from './revision-files.js';

export const stepIdFor = (id) => 'step:' + id;
export const isStepRevision = (id) => typeof id === 'string' && id.startsWith('step:');
const featureSchemaVersion = 'agent-task-v4';
const field = (value, keys) => isPlainRecord(value) && Object.keys(value).every((k) => keys.includes(k));
function invalid(reason) {
  throw appError('INVALID_TEACHER_DATASET', reason, 422, { reason });
}

// Source clock, original scope, both timers, the pre-start assessment and explicit corrections are frozen by the same
// transaction as the parent snapshot. A legacy plan contributes no estimate of a child's time.
export function freezeStepSources(db, ownerId, parentId, now, pending) {
  const id = stepIdFor(parentId);
  return [
    db
      .prepare(
        `INSERT INTO atlm_step_snapshots(owner_id,id,parent_id,captured_at)
      SELECT ?,?,?,? WHERE ${pending.sql}`,
      )
      .bind(ownerId, id, parentId, now, ...pending.args),
    db
      .prepare(
        `INSERT INTO atlm_step_snapshot_rows(owner_id,snapshot_id,ordinal,plan_id,step_id,source_json)
      SELECT p.owner_id,?,row_number() OVER(ORDER BY p.registered_at,p.plan_id,s.ordinal,s.step_id)-1,p.plan_id,s.step_id,
      json_object('mode',coalesce(cfg.observation_unit,'PLAN'),'planStatus',p.status,'deleted',p.deleted_at,
        'firstStartedAt',p.first_started_at,'finishedAt',p.finished_at,'stepStatus',s.status,
        'sourceGeneration',printf('%d:%d',coalesce(j.generation,0),coalesce(gen.generation,0)),
        'planRequirementsDigest',pa.requirements_digest,'planCapturedAt',pa.recorded_at,
        'samePlanScope',json(CASE WHEN pa.requirements_json=pt.requirements_json THEN 'true' ELSE 'false' END),
        -- PLAN starts have no atlm_step_starts entry. An in-place edit can also
        -- look like a pre-start assessment because its original receipt survives.
        'legacyScopeAt',CASE
          WHEN edit.sequence IS NULL OR coalesce(cfg.observation_unit,'PLAN')<>'PLAN' THEN NULL
          WHEN i.plan_id IS NOT NULL THEN CASE WHEN pa.requirements_json=pt.requirements_json THEN pa.recorded_at END
          WHEN p.first_started_at<=state.data_reset_at AND s.created_at<=p.first_started_at THEN CASE
            WHEN archive.plan_id IS NOT NULL THEN CASE WHEN archive.requirements_json=pt.requirements_json
              AND archive.first_started_at=p.first_started_at THEN p.first_started_at END
            -- 0026 retained receipts but discarded inputs. Documents are locked
            -- at start. Only metadata present in the requirements affects scope.
            WHEN EXISTS(
              SELECT 1 FROM command_receipts start
              WHERE start.owner_id=p.owner_id AND start.plan_id=p.plan_id
                AND start.command_type='StartPlan' AND start.outcome_code='OK' AND start.server_now_ms=p.first_started_at
                AND NOT EXISTS(SELECT 1 FROM command_receipts changed
                  WHERE changed.owner_id=start.owner_id AND changed.plan_id=start.plan_id AND changed.rowid>start.rowid
                    AND changed.command_type='UpdatePlanMetadata' AND changed.outcome_code='OK'
                    AND (changed.payload_json='{}' OR EXISTS(
                      SELECT 1 FROM json_each(st.requirements_json,'$.plan') field
                      WHERE json_type(changed.payload_json,'$.'||field.key) IS NOT NULL))))
              THEN p.first_started_at END
          END,
        'requirementsDigest',sa.requirements_digest,'capturedAt',sa.recorded_at,'assessmentSequence',sa.sequence,
        'assessmentId',sa.assessment_id,'assessmentRevision',coalesce(json_extract(sa.assessment_json,'$.featureVersion'),sa.revision),'agentTask',json_extract(sa.assessment_json,'$.context.agentTask'),
        'correction',CASE WHEN edit.sequence IS NOT NULL AND edit.requirements_json=st.requirements_json
          THEN json_object('assessmentId',edit.assessment_id,'assessmentRevision',coalesce(json_extract(edit.assessment_json,'$.featureVersion'),edit.revision),
            'recordedAt',coalesce(json_extract(edit.assessment_json,'$.editedAt'),edit.recorded_at),
            'digest',edit.requirements_digest,'agentTask',json_extract(edit.assessment_json,'$.context.agentTask')) END,
        'sameStepScope',json(CASE WHEN sa.requirements_json=st.requirements_json
          AND (edit.sequence IS NULL OR EXISTS(
            SELECT 1 FROM atlm_step_starts original,json_each(original.snapshot_json,'$.steps') issued
            WHERE original.owner_id=p.owner_id AND original.plan_id=p.plan_id
              AND json_extract(issued.value,'$.stepId')=s.step_id
              AND json_extract(issued.value,'$.requirementsDigest')=edit.requirements_digest))
          THEN 'true' ELSE 'false' END),
        'stepWindows',json((SELECT json_group_array(json_object('start',start_ms,'end',end_ms)) FROM step_work_intervals w
          WHERE w.owner_id=p.owner_id AND w.step_id=s.step_id AND w.start_ms<=?)),
        'parentWindows',json((SELECT json_group_array(json_array(start_ms,end_ms)) FROM work_intervals w
          WHERE w.owner_id=p.owner_id AND w.plan_id=p.plan_id AND w.start_ms<=?)),
        'movements',json((SELECT json_group_array(json_object('status',event_status,'time',server_now_ms)) FROM
          (SELECT json_extract(r.result_json,'$.status') event_status,r.server_now_ms FROM command_receipts r
           WHERE r.owner_id=p.owner_id AND r.plan_id=p.plan_id AND r.command_type='SetStepStatus' AND r.outcome_code='OK'
           AND r.server_now_ms<=? AND json_extract(r.result_json,'$.stepId')=s.step_id ORDER BY r.server_now_ms,r.rowid))))
      FROM plans p JOIN plan_steps s USING(owner_id,plan_id)
      LEFT JOIN atlm_plan_settings cfg USING(owner_id,plan_id)
      LEFT JOIN atlm_step_generations gen ON gen.owner_id=p.owner_id AND gen.step_id=s.step_id
      LEFT JOIN estimation_jobs j ON j.owner_id=p.owner_id AND j.job_key='refresh:'||p.plan_id
      LEFT JOIN plan_estimation_inputs i USING(owner_id,plan_id)
      LEFT JOIN estimation_owner_state state ON state.owner_id=p.owner_id
      LEFT JOIN estimation_v3_archive_plan_inputs archive ON archive.owner_id=p.owner_id AND archive.plan_id=p.plan_id
      LEFT JOIN assessment_revisions pa ON pa.owner_id=p.owner_id AND pa.sequence=i.assessment_sequence
      LEFT JOIN assessment_targets pt ON pt.owner_id=p.owner_id AND pt.plan_id=p.plan_id AND pt.step_id IS NULL
      LEFT JOIN assessment_targets st ON st.owner_id=p.owner_id AND st.plan_id=p.plan_id AND st.step_id=s.step_id
      LEFT JOIN assessment_revisions sa ON sa.sequence=(SELECT a.sequence FROM assessment_revisions a
        JOIN command_receipts received ON received.owner_id=a.owner_id AND received.command_id=a.command_id
        WHERE a.owner_id=p.owner_id AND a.plan_id=p.plan_id AND a.step_id=s.step_id AND a.recorded_at<=p.first_started_at
         AND json_extract(a.assessment_json,'$.predictionRequest.method')='ATLM'
         AND received.rowid<(SELECT min(start.rowid) FROM command_receipts start WHERE start.owner_id=p.owner_id
          AND start.plan_id=p.plan_id AND start.command_type='StartPlan' AND start.outcome_code='OK')
        ORDER BY a.sequence DESC LIMIT 1)
      LEFT JOIN assessment_revisions edit ON edit.sequence=(
        SELECT max(a.sequence) FROM assessment_revisions a
        WHERE a.owner_id=p.owner_id AND a.plan_id=p.plan_id AND a.step_id=s.step_id
          AND json_extract(a.assessment_json,'$.userDirected')=1
          AND json_extract(a.assessment_json,'$.serverEstimation.forecastScope')='STEP_REVISION')
      WHERE p.owner_id=? AND ${pending.sql}`,
      )
      .bind(id, now, now, now, ownerId, ...pending.args),
  ];
}

function stepSource(row, now) {
  const s = JSON.parse(row.source_json);
  const parent = clippedParentWindows(s.parentWindows, { startMs: 0, endMs: now }, now);
  const timing = measureStepWindows(s.stepWindows, s.movements, parent, now);
  // The original requirements must be provable at start. Record the correction's
  // true availability separately so a chronological split cannot see it early.
  const verifiedScope = s.sameStepScope || (!s.agentTask && s.samePlanScope) || Number.isSafeInteger(s.legacyScopeAt);
  const correction = verifiedScope ? s.correction : null;
  if (correction) {
    s.capturedAt ??= s.planCapturedAt ?? s.legacyScopeAt;
    s.agentTask = correction.agentTask;
    s.assessmentRevision = correction.assessmentRevision;
    s.assessmentId = correction.assessmentId;
    s.requirementsDigest = correction.digest;
    s.sameStepScope = true;
  }
  let reason = null;
  if (s.deleted !== null) reason = 'PLAN_DELETED';
  else if (s.planStatus !== 'COMPLETED') reason = 'PLAN_NOT_COMPLETED';
  else if (timing.measurementQuality !== 'COMPLETE') reason = 'TIME_' + timing.measurementQuality;
  else if (s.stepStatus !== 'DONE') reason = 'STEP_NOT_DONE';
  else if (!s.agentTask || s.agentTask.schemaVersion !== featureSchemaVersion)
    reason = 'MISSING_STEP_ASSESSMENT';
  else if (!s.sameStepScope) reason = 'STEP_SCOPE_CHANGED';
  return {
    rowId: row.step_id,
    planId: row.plan_id,
    stepId: row.step_id,
    sourceGeneration: s.sourceGeneration,
    observationUnit: 'STEP',
    firstStartedAt: s.firstStartedAt,
    finishedAt: s.finishedAt,
    sourceAvailableAt: correction ? Math.max(s.finishedAt, correction.recordedAt) : s.finishedAt,
    ...(correction ? { annotationRecordedAt: correction.recordedAt } : {}),
    firstMeasuredAt: timing.firstMeasuredAt,
    measurementQuality: timing.measurementQuality,
    actualMs: timing.activeMs,
    timeSource: 'STEP_WORK_INTERVALS',
    assessmentId: s.assessmentId,
    assessmentRevision: s.assessmentRevision,
    capturedAt: s.capturedAt,
    requirementsDigest: s.requirementsDigest,
    agentTask: s.agentTask,
    originalPlanDigest: s.samePlanScope ? s.planRequirementsDigest : null,
    originalPlanCapturedAt: s.planCapturedAt,
    featureOrigin: correction ? 'RETROSPECTIVE_PLANNED' : s.agentTask ? 'NATIVE_PLANNED' : null,
    reason,
  };
}

export async function stepEntity(db, ownerId, id, kind) {
  const table = kind === 'SNAPSHOT' ? 'atlm_step_snapshots' : 'atlm_step_datasets';
  const data = await dbFirst(db, 'SELECT * FROM ' + table + ' WHERE owner_id=? AND id=?', ownerId, id);
  if (!data)
    throw appError(
      kind === 'SNAPSHOT' ? 'SNAPSHOT_NOT_FOUND' : 'DATASET_REVISION_NOT_FOUND',
      'Ревизия этапов не найдена.',
      404,
    );
  return data;
}
const descriptor = (kind) =>
  kind === 'SNAPSHOT' ? ['atlm_step_snapshot_rows', 'snapshot_id'] : ['atlm_step_dataset_rows', 'dataset_id'];
async function getRows(db, owner, id, kind, entity, start, count) {
  const [table, key] = descriptor(kind);
  const rows = await dbAll(
    db,
    'SELECT * FROM ' + table + ' WHERE owner_id=? AND ' + key + '=? AND ordinal>=? ORDER BY ordinal LIMIT ?',
    owner,
    id,
    start,
    count,
  );
  return rows.map((r) =>
    kind === 'SNAPSHOT' ? stepSource(r, entity.captured_at) : JSON.parse(r.record_json),
  );
}
export async function allStepRows(db, owner, id, kind, entity) {
  const result = [];
  for (let offset = 0; ; offset += 32) {
    const chunk = await getRows(db, owner, id, kind, entity, offset, 32);
    result.push(...chunk);
    if (chunk.length < 32) return result;
  }
}
function compact(row) {
  const { agentTask, features, ...summary } = row;
  return summary;
}
function pagePosition(id, cursor) {
  if (!cursor) return 0;
  let v;
  try {
    v = JSON.parse(atob(cursor));
  } catch {}
  if (v?.id !== id || !Number.isSafeInteger(v.position) || v.position < 0)
    throw appError('VALIDATION_ERROR', 'Некорректный курсор этапов.');
  return v.position;
}
export async function readStepEntity(db, owner, args, kind, now) {
  const id = kind === 'SNAPSHOT' ? args.snapshotId : args.datasetRevisionId;
  const e = await stepEntity(db, owner, id, kind);
  const header =
    kind === 'SNAPSHOT'
      ? {
          schemaVersion: 2,
          contract: 'atlm-step-snapshot-v1',
          snapshotId: id,
          parentSnapshotId: e.parent_id,
          capturedAt: e.captured_at,
          observationUnit: 'STEP',
          featureSchemaVersion,
        }
      : JSON.parse(e.header_json);
  const [table, key] = descriptor(kind);
  const { n, plans } = await dbFirst(
    db,
    'SELECT count(*) n,count(DISTINCT plan_id) plans FROM ' + table + ' WHERE owner_id=? AND ' + key + '=?',
    owner,
    id,
  );
  const common = { ...header, counts: { total: n, plans }, ...(e.digest ? { datasetDigest: e.digest } : {}) };
  if (args.view === 'summary') return common;
  if (args.view === 'rows') {
    const start = pagePosition(id, args.cursor),
      limit = args.limit ?? 25;
    const rows = await getRows(db, owner, id, kind, e, start, limit);
    return {
      ...common,
      rows: rows.map(compact),
      nextCursor:
        start + rows.length < n ? btoa(JSON.stringify({ id, position: start + rows.length })) : null,
    };
  }
  const selector = { storageId: id, fileKind: kind };
  if (args.view === 'filePart')
    return readAtlmRevisionFilePart(db, owner, { ...selector, partIndex: args.partIndex });
  let cached = [],
    base = -1;
  const file = await materializeAtlmRevisionFile(
    db,
    owner,
    {
      ...selector,
      readChunk: async (i) => {
        if (i === 0) return JSON.stringify(header).slice(0, -1) + ',"rows":[';
        if (i === n + 1) return ']}';
        if (i > n + 1) return null;
        const index = i - 1;
        if (index < base || index >= base + cached.length) {
          base = index;
          cached = await getRows(db, owner, id, kind, e, index, 32);
        }
        return (index ? ',' : '') + JSON.stringify(cached[index - base]);
      },
    },
    now,
  );
  if (e.digest && file.state === 'READY' && e.digest !== file.file.sha256)
    throw appError('SOURCE_UNAVAILABLE', 'Неверный digest датасета этапов.', 503);
  return { ...common, ...file };
}

export async function prepareStepDataset(db, owner, snapshot, args, doc, now) {
  if (
    !field(doc, [
      'schemaVersion',
      'contract',
      'snapshotId',
      'trainingPlanIds',
      'holdoutPlanIds',
      'rows',
      'parentDatasetRevisionId',
    ]) ||
    doc.contract !== 'atlm-step-annotations-v1' ||
    doc.schemaVersion !== 2 ||
    doc.snapshotId !== snapshot.id ||
    (doc.parentDatasetRevisionId ?? null) !== (args.parentDatasetRevisionId ?? null) ||
    !Array.isArray(doc.rows)
  )
    invalid('INVALID_STEP_ANNOTATIONS');
  function ids(list) {
    if (!Array.isArray(list) || list.some((id) => !UUID.test(id)) || new Set(list).size !== list.length)
      invalid('INVALID_PLAN_COHORT');
    return new Set(list);
  }
  const train = doc.trainingPlanIds === undefined ? null : ids(doc.trainingPlanIds),
    holdout = ids(doc.holdoutPlanIds ?? []);
  if (train && [...train].some((id) => holdout.has(id))) invalid('OVERLAPPING_PLAN_GROUPS');
  const decisions = new Map();
  for (const r of doc.rows) {
    if (
      !field(r, ['planId', 'stepId', 'originalPlanDigest', 'agentTask']) ||
      !UUID.test(r.stepId) ||
      !UUID.test(r.planId) ||
      decisions.has(r.stepId)
    )
      invalid('INVALID_STEP_ANNOTATION');
    decisions.set(r.stepId, r);
  }
  const rows = await allStepRows(db, owner, snapshot.id, 'SNAPSHOT', snapshot);
  const parentIds = new Set(rows.map((r) => r.planId));
  if ([...(train ?? []), ...holdout].some((id) => !parentIds.has(id))) invalid('UNKNOWN_PLAN_GROUP');
  for (const r of rows) {
    const patch = decisions.get(r.stepId);
    if (patch) {
      if (
        patch.planId !== r.planId ||
        r.reason !== 'MISSING_STEP_ASSESSMENT' ||
        !r.originalPlanDigest ||
        patch.originalPlanDigest !== r.originalPlanDigest ||
        !Number.isSafeInteger(r.originalPlanCapturedAt) ||
        r.originalPlanCapturedAt > r.firstStartedAt
      )
        invalid('UNVERIFIED_RETROSPECTIVE_SOURCE');
      normalizeAgentTask(patch.agentTask);
      Object.assign(r, {
        agentTask: patch.agentTask,
        featureOrigin: 'RETROSPECTIVE_PLANNED',
        annotationRecordedAt: now,
        sourceAvailableAt: Math.max(r.finishedAt, now),
        capturedAt: r.originalPlanCapturedAt,
        requirementsDigest: r.originalPlanDigest,
        reason: null,
      });
      decisions.delete(r.stepId);
    }
    r.assignment = holdout.has(r.planId)
      ? 'HOLDOUT'
      : train && !train.has(r.planId)
        ? 'OUT_OF_COHORT'
        : 'TRAIN';
    r.eligibility = r.reason ? 'EXCLUDED' : 'ELIGIBLE';
    r.features = r.reason ? null : normalizeAgentTask(r.agentTask).features;
  }
  if (decisions.size) invalid('UNKNOWN_STAGE');
  const id = stepIdFor(args.commandId);
  const header = {
    schemaVersion: 2,
    contract: 'atlm-step-dataset-v1',
    observationUnit: 'STEP',
    featureSchemaVersion,
    datasetRevisionId: id,
    snapshotId: snapshot.id,
    parentDatasetRevisionId: args.parentDatasetRevisionId ?? null,
    createdAt: now,
  };
  const digest = (
    await hashAtlmTextChunks(
      (function* () {
        yield JSON.stringify(header).slice(0, -1) + ',"rows":[';
        for (const [i, r] of rows.entries()) yield (i ? ',' : '') + JSON.stringify(r);
        yield ']}';
      })(),
    )
  ).sha256;
  return { header, rows, digest };
}

export async function listStepDatasets(db, owner, args) {
  const offset = pagePosition(args.snapshotId, args.cursor),
    limit = args.limit ?? 25;
  const rows = await dbAll(
    db,
    `SELECT id AS datasetRevisionId,created_at AS createdAt,digest AS datasetDigest,parent_id AS parentDatasetRevisionId
    FROM atlm_step_datasets WHERE owner_id=? AND snapshot_id=? ORDER BY created_at,id LIMIT ? OFFSET ?`,
    owner,
    args.snapshotId,
    limit + 1,
    offset,
  );
  return {
    snapshotId: args.snapshotId,
    observationUnit: 'STEP',
    revisions: rows.slice(0, limit),
    nextCursor:
      rows.length > limit ? btoa(JSON.stringify({ id: args.snapshotId, position: offset + limit })) : null,
  };
}
