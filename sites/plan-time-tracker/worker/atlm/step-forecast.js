import { appError, dbAll, dbFirst } from '../shared/index.js';
import { stepAssessmentRows, stepReadiness } from './readiness.js';
import { STEP_ENGINES, predictStep, stepServingState } from './step-model.js';
import { normalizeAgentTask } from './model.js';
import { aggregateSteps } from './step-aggregation.js';
import { readStepMeasurements } from '../tracker/step-time.js';

function totals(steps, schedule) {
  const forecastsByEngine = Object.fromEntries(
    STEP_ENGINES.map((engine) => {
      const point = aggregateSteps(steps, schedule, engine);
      return [
        engine,
        {
          ...point,
          status: point.pointMs === null ? 'UNAVAILABLE' : 'AVAILABLE',
          unavailableReason: point.reason,
        },
      ];
    }),
  );
  const main = forecastsByEngine.RIDGE;
  return {
    ...main,
    status: main.pointMs === null ? 'UNAVAILABLE' : 'AVAILABLE',
    pointEngine: 'RIDGE',
    forecastsByEngine,
    metric: 'PLAN_ACTIVE',
    observationUnit: 'STEP',
    interval: { status: 'UNAVAILABLE', reason: 'NO_PLAN_INTERVAL_CALIBRATION' },
  };
}

export async function plannedStepForecast(db, ownerId, planId, settings, nowMs) {
  const rows = await stepAssessmentRows(db, ownerId, planId);
  const assessmentReadiness = await stepReadiness(db, ownerId, planId, rows);
  const active = await stepServingState(db, ownerId);
  const steps = rows.map((r, i) => {
    const readiness = assessmentReadiness.steps[i],
      valid = readiness.status === 'READY';
    const features = valid
      ? normalizeAgentTask(JSON.parse(r.assessment_json).context.agentTask).features
      : null;
    const prediction = predictStep(valid ? active.artifact : null, features, active);
    if (!valid) for (const e of Object.values(prediction.forecastsByEngine)) e.reason = readiness.code;
    return {
      stepId: r.step_id,
      ordinal: r.ordinal,
      title: r.title,
      sequence: r.sequence,
      assessmentId: r.assessment_id,
      revision: r.revision,
      requirementsDigest: readiness.requirementsDigest,
      featureDigest: readiness.featureDigest,
      features,
      pointMs: prediction.pointMs,
      forecastsByEngine: prediction.forecastsByEngine,
      interval: prediction.interval,
      reason: valid ? prediction.reason : readiness.code,
    };
  });
  const snapshot = {
    snapshotVersion: 1,
    planId,
    observationUnit: 'STEP',
    scheduleVersion: settings.scheduleVersion,
    schedule: settings.schedule,
    modelRevisionId: active.id,
    activationVersion: active.version,
    sourceValid: active.sourceValid,
    calculatedAt: nowMs,
    trainingSteps: active.artifact?.stepCount ?? 0,
    trainingPlans: active.artifact?.planCount ?? 0,
    steps,
    serverEstimation: totals(steps, settings.schedule),
  };
  return { assessmentReadiness, snapshot };
}

// Keep the exact forecast issued at start. Only replace edited steps, using the
// predictions saved with their revisions, even if the active model changes later.
async function revisedForecast(db, ownerId, planId, snapshot) {
  const rows = await dbAll(db, `
    SELECT a.step_id, a.sequence, coalesce(json_extract(a.assessment_json,'$.featureVersion'),a.revision) AS revision, a.assessment_json
    FROM plan_steps s JOIN assessment_revisions a ON a.sequence=(
      SELECT max(sequence) FROM assessment_revisions
      WHERE owner_id=s.owner_id AND plan_id=s.plan_id AND step_id=s.step_id
    )
    WHERE s.owner_id=? AND s.plan_id=? AND json_extract(a.assessment_json,'$.serverEstimation.forecastScope')='STEP_REVISION'`,
    ownerId, planId);
  const latest = new Map(rows.map(row => [row.step_id, row]));
  let changed = false;
  const steps = snapshot.steps.map(step => {
    const row = latest.get(step.stepId);
    if (!row || row.revision <= step.revision) return step;
    const { context, serverEstimation: prediction } = JSON.parse(row.assessment_json);
    changed = true;
    return {
      ...step,
      sequence: row.sequence,
      revision: row.revision,
      featureDigest: prediction.featureDigest,
      requirementsDigest: prediction.requirementsDigest,
      features: normalizeAgentTask(context.agentTask).features,
      pointMs: prediction.pointMs,
      forecastsByEngine: prediction.forecastsByEngine,
      interval: prediction.interval,
      reason: prediction.reason,
      modelRevisionId: prediction.modelRevisionId,
      calculatedAt: prediction.calculatedAt,
    };
  });
  return changed ? { steps, serverEstimation: totals(steps, snapshot.schedule) } : null;
}

export async function savedStepEstimate(db, ownerId, planId, settings, nowMs) {
  const row = await dbFirst(
    db,
    `SELECT p.first_started_at,p.deleted_at,x.snapshot_json FROM plans p
    LEFT JOIN atlm_step_starts x USING(owner_id,plan_id) WHERE p.owner_id=? AND p.plan_id=?`,
    ownerId,
    planId,
  );
  if (!row || row.deleted_at !== null) throw appError('PLAN_NOT_FOUND', 'План не найден.', 404);
  if (row.first_started_at === null) {
    const { snapshot, assessmentReadiness } = await plannedStepForecast(db, ownerId, planId, settings, nowMs);
    return {
      ...snapshot,
      isStale: false,
      source: 'CURRENT_INPUT',
      assessmentReadiness,
      forecastsByEngine: snapshot.serverEstimation.forecastsByEngine,
      forecastAvailability: { canCalculate: snapshot.serverEstimation.pointMs !== null },
      serverNow: nowMs,
    };
  }
  if (!row.snapshot_json) throw appError('SOURCE_UNAVAILABLE', 'Отсутствует исходный прогноз этапов.', 503);
  const snapshot = JSON.parse(row.snapshot_json);
  const current = await revisedForecast(db, ownerId, planId, snapshot);
  const measurements = await readStepMeasurements(db, ownerId, planId, { startMs: 0, endMs: nowMs }, nowMs);
  const byId = new Map(measurements.map((s) => [s.stepId, s]));
  const steps = (current ?? snapshot).steps.map((s) => {
    const m = byId.get(s.stepId),
      status = m?.statusAtTime ?? 'PENDING';
    const pending = status === 'PENDING',
      done = status === 'DONE';
    const remaining = Object.fromEntries(
      STEP_ENGINES.map((e) => {
        const initial = s.forecastsByEngine[e],
          point = initial.pointMs;
        const work = done
          ? 0
          : point == null
            ? null
            : pending
              ? point
              : m?.coverageFromStart
                ? Math.max(0, point - m.activeMs)
                : null;
        return [
          e,
          {
            pointMs: work,
            status: work === null ? 'UNAVAILABLE' : 'AVAILABLE',
            reason: work !== null ? null : point == null ? initial.reason : 'UNMEASURED_STEP_TIME',
          },
        ];
      }),
    );
    return {
      stepId: s.stepId,
      status,
      stepActiveMs: m?.activeMs ?? null,
      measurementQuality: m?.measurementQuality ?? 'UNMEASURED',
      pointMs: remaining.RIDGE.pointMs,
      reason: remaining.RIDGE.reason,
      forecastsByEngine: remaining,
      exhausted: !done && !pending && remaining.RIDGE.pointMs === 0,
    };
  });
  let schedule = snapshot.schedule;
  if (schedule.mode === 'GROUPS') {
    schedule = {
      mode: 'GROUPS',
      groups: schedule.groups.map((group) => {
        const elapsed = Math.max(
          0,
          ...group.flatMap(({ stepId, offsetMs }) => {
            const m = byId.get(stepId);
            return m?.firstMeasuredAt == null ? [] : [offsetMs + m.parentActiveSinceStart];
          }),
        );
        return group.map(({ stepId, offsetMs }) => ({
          stepId,
          offsetMs: byId.get(stepId)?.statusAtTime === 'PENDING' ? Math.max(0, offsetMs - elapsed) : 0,
        }));
      }),
    };
  }
  const estimate = totals(steps, schedule);
  if (steps.every((s) => s.status === 'DONE')) {
    estimate.pointMs = 0;
    estimate.reason = null;
    estimate.unavailableReason = null;
    estimate.status = 'AVAILABLE';
    for (const result of Object.values(estimate.forecastsByEngine))
      Object.assign(result, { pointMs: 0, status: 'AVAILABLE', reason: null, unavailableReason: null });
  }
  return {
    ...snapshot,
    isStale: false,
    source: 'FROZEN_INPUT',
    ...(current ? { current } : {}),
    serverNow: nowMs,
    forecastsByEngine: snapshot.serverEstimation.forecastsByEngine,
    remaining: { asOf: nowMs, steps, ...estimate },
  };
}
