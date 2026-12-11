import { appError, canonical, dbFirst, hashCommandInput, UUID } from '../shared/index.js';
import {
  ATLM_MAX_ROWS,
  atlmV4RegressionArtifactValid,
  atlmBayesArtifactValid,
  fitAtlmV4Regression,
  fitAtlmBayesian,
  predictAtlmV4Regression,
  predictAtlmBayesian,
  normalizeAgentTask,
} from './model.js';

export const STEP_RECIPE = 'atlm-step-ridge-v1';
export const STEP_ENGINES = ['OLS', 'RIDGE', 'BAYESIAN'];
const offlineOptions = { metric:'STEP_ACTIVE', ridgeLambda: 1, workLimit: 50_000_000 };
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;
const reject = (reason) => {
  throw appError('INVALID_ARTIFACT', reason, 422, { reason });
};

export function stepTrainingInputs(dataset) {
  if (
    dataset.contract !== 'atlm-step-dataset-v1' ||
    dataset.observationUnit !== 'STEP' ||
    dataset.schemaVersion !== 2 ||
    dataset.featureSchemaVersion !== 'agent-task-v4' ||
    !Array.isArray(dataset.rows)
  )
    reject('INVALID_STEP_DATASET');
  const assignments = new Map(),
    seen = new Set(),
    selected = [];
  for (const row of dataset.rows) {
    if (
      !UUID.test(row.planId) ||
      !UUID.test(row.stepId) ||
      seen.has(row.stepId) ||
      (assignments.has(row.planId) && assignments.get(row.planId) !== row.assignment) ||
      !['TRAIN', 'OUT_OF_COHORT', 'HOLDOUT'].includes(row.assignment)
    )
      reject('INVALID_STEP_GROUP');
    assignments.set(row.planId, row.assignment);
    seen.add(row.stepId);
    if (row.assignment !== 'TRAIN' || row.eligibility === 'EXCLUDED') continue;
    if (
      row.eligibility !== 'ELIGIBLE' ||
      row.measurementQuality !== 'COMPLETE' ||
      row.reason !== null ||
      !['NATIVE_PLANNED', 'RETROSPECTIVE_PLANNED'].includes(row.featureOrigin) ||
      ![row.actualMs, row.capturedAt, row.firstStartedAt, row.sourceAvailableAt].every(nonnegative) ||
      row.capturedAt > row.firstStartedAt ||
      row.sourceAvailableAt < row.firstStartedAt ||
      canonical(normalizeAgentTask(row.agentTask).features) !== canonical(row.features)
    )
      reject('INVALID_STEP_SOURCE');
    selected.push(row);
  }
  selected.sort((a, b) => (a.stepId < b.stepId ? -1 : 1));
  if (!selected.length || selected.length > ATLM_MAX_ROWS) reject('INVALID_STEP_SAMPLE_COUNT');
  const sources = selected.map(({ planId, stepId, sourceGeneration, requirementsDigest, featureOrigin }) => ({
    planId,
    stepId,
    sourceGeneration,
    requirementsDigest,
    featureOrigin,
  }));
  // Both numerical kernels require a unique observation key. Real parent groups stay in sources.
  const numerical = selected.map(({ stepId, capturedAt, sourceAvailableAt, features, actualMs }) => ({
    sampleId: stepId,
    planId: stepId,
    capturedAt,
    sourceAvailableAt,
    features,
    actualMs,
  }));
  return {
    sources,
    numerical,
    stepCount: selected.length,
    planCount: new Set(selected.map((r) => r.planId)).size,
  };
}

export async function trainStepModel(dataset, digest) {
  const { sources, numerical, stepCount, planCount } = stepTrainingInputs(dataset);
  const engines = {};
  for (const engine of STEP_ENGINES) {
    engines[engine] =
      engine === 'BAYESIAN'
        ? await fitAtlmBayesian(numerical, offlineOptions)
        : await fitAtlmV4Regression(numerical, engine, offlineOptions);
  }
  const artifact = {
    schemaVersion: 2,
    contract: 'atlm-step-model-v1',
    metric: 'STEP_ACTIVE',
    observationUnit: 'STEP',
    recipeId: STEP_RECIPE,
    featureSchemaVersion: 'agent-task-v4',
    datasetRevisionId: dataset.datasetRevisionId,
    datasetDigest: digest,
    pointEngine: 'RIDGE',
    stepCount,
    planCount,
    sources,
    engines,
  };
  return artifact;
}

export async function validateStepModel(artifact, dataset, digest) {
  if (
    !artifact ||
    artifact.schemaVersion !== 2 ||
    artifact.contract !== 'atlm-step-model-v1' ||
    artifact.metric !== 'STEP_ACTIVE' ||
    artifact.observationUnit !== 'STEP' ||
    artifact.recipeId !== STEP_RECIPE ||
    artifact.featureSchemaVersion !== 'agent-task-v4' ||
    artifact.pointEngine !== 'RIDGE' ||
    artifact.datasetRevisionId !== dataset.datasetRevisionId ||
    artifact.datasetDigest !== digest
  )
    reject('STEP_LINEAGE_MISMATCH');
  const { sources, numerical, stepCount, planCount } = stepTrainingInputs(dataset);
  if (
    stepCount !== artifact.stepCount ||
    planCount !== artifact.planCount ||
    canonical(sources) !== canonical(artifact.sources)
  )
    reject('STEP_SOURCE_ROSTER_MISMATCH');
  const roster = numerical.map(({ sampleId, planId }) => ({ sampleId, planId }));
  const kernelDigest = 'sha256:' + (await hashCommandInput(numerical));
  if (!artifact.engines || Object.keys(artifact.engines).length !== STEP_ENGINES.length)
    reject('INVALID_STEP_ENGINES');
  for (const key of STEP_ENGINES) {
    const fit = artifact.engines[key];
    if (fit?.status === 'UNAVAILABLE' && typeof fit.reason === 'string' && key !== 'RIDGE' && !fit.artifact)
      continue;
    const model = fit?.artifact;
    const valid = key === 'BAYESIAN' ? atlmBayesArtifactValid : atlmV4RegressionArtifactValid;
    if (
      fit?.status !== 'AVAILABLE' ||
      model?.kind !== key ||
      !valid(model,'STEP_ACTIVE') ||
      model.datasetDigest !== kernelDigest ||
      canonical(roster) !== canonical(model.manifest) ||
      (key === 'RIDGE' && model.lambda !== 1)
    )
      reject('INVALID_STEP_ENGINE');
  }
}

export function predictStep(artifact, features, revision = {}) {
  const forecastsByEngine = {};
  for (const key of STEP_ENGINES) {
    const fit = artifact?.engines[key];
    forecastsByEngine[key] =
      fit?.status === 'AVAILABLE'
        ? (key === 'BAYESIAN' ? predictAtlmBayesian : predictAtlmV4Regression)(fit.artifact, features,'STEP_ACTIVE')
        : {
            status: 'UNAVAILABLE',
            pointMs: null,
            reason: fit?.reason ?? revision.reason ?? 'NO_ACTIVE_STEP_MODEL',
          };
  }
  const main = forecastsByEngine.RIDGE;
  const c = revision.calibration;
  const interval =
    c?.status === 'AVAILABLE' &&
    nonnegative(main.pointMs) &&
    Number.isSafeInteger(c.lowerResidualMs) &&
    Number.isSafeInteger(c.upperResidualMs) &&
    c.lowerResidualMs <= c.upperResidualMs
      ? {
          status: 'AVAILABLE',
          engine: 'EMPIRICAL_STEP_RESIDUALS',
          nominalCoverage: c.nominalCoverage,
          lowerMs: Math.max(0, Math.min(main.pointMs, main.pointMs + c.lowerResidualMs)),
          upperMs: Math.max(main.pointMs, main.pointMs + c.upperResidualMs),
          steps: c.steps,
          plans: c.plans,
        }
      : { status: 'UNAVAILABLE', reason: 'NO_EMPIRICAL_STEP_CALIBRATION' };
  return {
    metric: 'STEP_ACTIVE',
    observationUnit: 'STEP',
    pointEngine: 'RIDGE',
    pointMs: main.pointMs ?? null,
    status: main.status,
    reason: main.reason ?? null,
    forecastsByEngine,
    stepCount: artifact?.stepCount ?? 0,
    planCount: artifact?.planCount ?? 0,
    interval,
    modelRevisionId: revision.id ?? null,
    activationVersion: revision.version ?? 0,
    modelSourceValid: revision.sourceValid ?? null,
  };
}

export async function stepServingState(db, ownerId) {
  const row = await dbFirst(
    db,
    `SELECT a.model_id,a.version,h.valid,m.artifact_json,json_extract(m.bundle_json,'$.evaluation.calibration') AS calibration
    FROM atlm_step_activations a JOIN atlm_step_models m ON m.owner_id=a.owner_id AND m.id=a.model_id
    JOIN atlm_step_model_health h ON h.owner_id=m.owner_id AND h.id=m.id
    WHERE a.owner_id=? ORDER BY a.version DESC LIMIT 1`,
    ownerId,
  );
  return {
    id: row?.model_id ?? null,
    version: row?.version ?? 0,
    sourceValid: row ? Boolean(row.valid) : null,
    reason: row && !row.valid ? 'MODEL_SOURCES_CHANGED' : null,
    calibration: row?.calibration ? JSON.parse(row.calibration) : null,
    artifact: row?.valid ? JSON.parse(row.artifact_json) : null,
  };
}

export async function evaluateStepModel(dataset, artifact) {
  const available = dataset.rows.filter((r) => r.assignment === 'TRAIN' && r.eligibility === 'ELIGIBLE');
  const groups = [...new Map(available.map((r) => [r.planId, r.firstStartedAt])).entries()].sort(
    (a, b) => a[1] - b[1] || a[0].localeCompare(b[0]),
  );
  const test = new Set(groups.slice(Math.max(1, Math.floor(groups.length * 0.8))).map((g) => g[0]));
  const cutoff = Math.min(...groups.filter((g) => test.has(g[0])).map((g) => g[1]));
  const training = available.filter((r) => !test.has(r.planId) && r.sourceAvailableAt < cutoff);
  const control = available.filter((r) => test.has(r.planId));
  const stats = Object.fromEntries(STEP_ENGINES.map((e) => [e, { count: 0, absoluteMs: 0, actualMs: 0 }]));
  const residuals = [];
  if (training.length && control.length) {
    const fit = await trainStepModel({ ...dataset, rows: training }, artifact.datasetDigest);
    for (const row of control) {
      const points = predictStep(fit, row.features).forecastsByEngine;
      for (const key of STEP_ENGINES) {
        const predicted = points[key]?.pointMs;
        if (!nonnegative(predicted)) continue;
        const s = stats[key];
        s.count++;
        s.absoluteMs += Math.abs(predicted - row.actualMs);
        s.actualMs += row.actualMs;
        if (key === 'RIDGE') residuals.push(row.actualMs - predicted);
      }
    }
  }
  for (const s of Object.values(stats)) {
    s.wape = s.actualMs ? (100 * s.absoluteMs) / s.actualMs : null;
    s.maeMs = s.count ? s.absoluteMs / s.count : null;
  }
  residuals.sort((a, b) => a - b);
  const calibration =
    residuals.length >= 20 && test.size >= 5
      ? {
          status: 'AVAILABLE',
          method: 'GROUP_TIME_HOLDOUT_RESIDUALS',
          nominalCoverage: 0.8,
          steps: residuals.length,
          plans: test.size,
          lowerResidualMs: residuals[Math.floor(0.1 * (residuals.length - 1))],
          upperResidualMs: residuals[Math.ceil(0.9 * (residuals.length - 1))],
        }
      : { status: 'UNAVAILABLE', reason: 'INSUFFICIENT_CALIBRATION_GROUPS' };
  return {
    observationUnit: 'STEP',
    mode: 'CHRONOLOGICAL_PARENT_GROUPS',
    stepCount: artifact.stepCount,
    planCount: artifact.planCount,
    engineFits: Object.fromEntries(
      STEP_ENGINES.map((e) => [
        e,
        { status: artifact.engines[e].status, reason: artifact.engines[e].reason ?? null },
      ]),
    ),
    fitSteps: training.length,
    fitPlans: new Set(training.map((r) => r.planId)).size,
    controlSteps: control.length,
    controlPlans: test.size,
    cutoff: Number.isFinite(cutoff) ? cutoff : null,
    metrics: stats,
    calibration,
  };
}
