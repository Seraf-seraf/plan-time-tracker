import { dbAll, dbFirst, hashCommandInput, parseColumn } from '../shared/index.js';
import { ATLM_FEATURE_VERSION, normalizeAgentTask } from './model.js';

async function assessmentReadiness(assessment, savedDigest, requirementsDigest) {
  const task = assessment?.context?.agentTask;
  const state = {
    status: 'INCOMPLETE',
    code: 'ASSESSMENT_INCOMPLETE',
    schemaVersion: task?.schemaVersion ?? null,
    requirementsDigest,
    featureDigest: null,
    missingPaths: [],
    invalidPaths: [],
    unknownPaths: [],
  };
  if (!assessment) return { ...state, code: 'ASSESSMENT_REQUIRED', missingPaths: ['assessment'] };
  if (!task) return { ...state, missingPaths: ['context.agentTask'] };
  if (task.schemaVersion && task.schemaVersion !== ATLM_FEATURE_VERSION)
    return {
      ...state,
      status: 'OUTDATED',
      code: 'ASSESSMENT_SCHEMA_OUTDATED',
      invalidPaths: ['schemaVersion'],
    };
  let normalized;
  try {
    normalized = normalizeAgentTask(task);
  } catch (error) {
    if (error.code !== 'VALIDATION_ERROR') throw error;
    const path = (error.details?.path ?? 'agentTask').replace(/^agentTask\./, '');
    return error.details?.readiness === 'INCOMPLETE'
      ? { ...state, missingPaths: [path] }
      : { ...state, status: 'INVALID', code: 'ASSESSMENT_INVALID', invalidPaths: [path] };
  }
  const f = normalized.features;
  Object.assign(state, {
    featureDigest: 'sha256:' + (await hashCommandInput(f)),
    unknownPaths: normalized.unknownPaths,
    operations: { readCount: f.readCount, writeCount: f.writeCount, writeRatio: f.writeRatio },
  });
  if (
    assessment.predictionRequest?.method !== 'ATLM' ||
    assessment.predictionRequest.methodVersion !== 1
  )
    return { ...state, missingPaths: ['predictionRequest'] };
  if (
    savedDigest !== requirementsDigest ||
    assessment.serverEstimation?.requirementsDigest !== savedDigest
  )
    return {
      ...state,
      status: 'STALE',
      code: 'ASSESSMENT_CONTEXT_CHANGED',
      invalidPaths: ['requirementsDigest'],
    };
  if (assessment.serverEstimation.featureDigest !== state.featureDigest)
    return {
      ...state,
      status: 'STALE',
      code: 'ASSESSMENT_CONTEXT_CHANGED',
      invalidPaths: ['featureDigest'],
    };
  return { ...state, status: 'READY', code: null };
}

async function planStartReadiness(db, ownerId, planId) {
  const row = await dbFirst(
    db,
    `SELECT t.requirements_json,a.assessment_json,a.requirements_digest
    FROM assessment_targets t LEFT JOIN assessment_revisions a ON a.sequence=(SELECT MAX(r.sequence)
      FROM assessment_revisions r WHERE r.owner_id=t.owner_id AND r.plan_id=t.plan_id AND r.step_id IS NULL)
    WHERE t.owner_id=? AND t.plan_id=? AND t.step_id IS NULL`,
    ownerId,
    planId,
  );
  return readinessFromRow(row);
}

async function readinessFromRow(row) {
  return assessmentReadiness(
    parseColumn(row?.assessment_json, null),
    row?.requirements_digest,
    row ? 'sha256:' + (await hashCommandInput(JSON.parse(row.requirements_json))) : null,
  );
}

export { assessmentReadiness, planStartReadiness, readinessFromRow };

export async function stepAssessmentRows(db,ownerId,planId) {
  return dbAll(db,`SELECT s.step_id,s.status,s.ordinal,s.title,t.requirements_json,a.requirements_digest,a.assessment_json,
    a.assessment_id,coalesce(json_extract(a.assessment_json,'$.featureVersion'),a.revision) AS revision,a.sequence FROM plan_steps s JOIN assessment_targets t ON s.owner_id=t.owner_id
    AND s.plan_id=t.plan_id AND s.step_id=t.step_id LEFT JOIN assessment_revisions a ON a.sequence=(
    SELECT max(r.sequence) FROM assessment_revisions r WHERE r.owner_id=s.owner_id AND r.plan_id=s.plan_id AND r.step_id=s.step_id)
    WHERE s.owner_id=? AND s.plan_id=? ORDER BY s.ordinal`,ownerId,planId);
}
export async function stepReadiness(db,ownerId,planId,rows) {
  const stages=await Promise.all((rows??await stepAssessmentRows(db,ownerId,planId)).map(async row=>
    ({stepId:row.step_id,assessmentId:row.assessment_id,revision:row.revision,...await readinessFromRow(row)})));
  const missing=stages.filter(s=>s.status!=='READY');
  return {observationUnit:'STEP',status:stages.length&&!missing.length?'READY':'INCOMPLETE',
    code:missing[0]?.code??(stages.length?null:'ASSESSMENT_REQUIRED'),stepCount:stages.length,readyCount:stages.length-missing.length,
    missingStepIds:missing.map(s=>s.stepId),steps:stages};
}
