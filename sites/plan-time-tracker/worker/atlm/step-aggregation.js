import { appError, isPlainRecord, unionIntervals, UUID } from '../shared/index.js';

function invalid() {
  throw appError('VALIDATION_ERROR', 'Расписание должно охватывать каждый этап ровно один раз.');
}
export function normalizeSchedule(schedule, steps) {
  if (schedule === undefined || schedule === null) return { mode: 'UNKNOWN' };
  if (!isPlainRecord(schedule)) invalid();
  if (['UNKNOWN', 'SEQUENTIAL'].includes(schedule.mode) && Object.keys(schedule).length === 1)
    return { mode: schedule.mode };
  if (
    schedule.mode !== 'GROUPS' ||
    Object.keys(schedule).length !== 2 ||
    !Array.isArray(schedule.groups) ||
    !schedule.groups.length
  )
    invalid();
  const ids = new Set(steps.map((s) => s.stepId)),
    seen = new Set();
  const groups = schedule.groups.map((group) => {
    if (!Array.isArray(group) || !group.length) invalid();
    return group.map((item) => {
      if (
        !isPlainRecord(item) ||
        Object.keys(item).some((k) => !['stepId', 'ordinal', 'offsetMs'].includes(k)) ||
        (item.stepId === undefined) === (item.ordinal === undefined)
      )
        invalid();
      const id = item.stepId ?? steps.find((s) => s.ordinal === item.ordinal)?.stepId,
        offsetMs = item.offsetMs ?? 0;
      if (!UUID.test(id) || !ids.has(id) || seen.has(id) || !Number.isSafeInteger(offsetMs) || offsetMs < 0)
        invalid();
      seen.add(id);
      return { stepId: id, offsetMs };
    });
  });
  if (seen.size !== ids.size) invalid();
  return { mode: 'GROUPS', groups };
}

export function aggregateSteps(steps, schedule, method = 'RIDGE') {
  const values = steps.map((s) => s.forecastsByEngine?.[method]?.pointMs ?? null);
  const missing = steps
    .filter((_, i) => !Number.isSafeInteger(values[i]) || values[i] < 0)
    .map((s) => s.stepId);
  const result = {
    method,
    aggregation: schedule.mode,
    pointMs: null,
    lowerBoundMs: null,
    upperBoundMs: null,
    missingStepIds: missing,
  };
  if (!steps.length || missing.length) return { ...result, reason: 'MISSING_STEP_FORECAST' };
  const byId = new Map(steps.map((s, i) => [s.stepId, values[i]]));
  const sum = values.reduce((a, b) => a + b, 0),
    max = Math.max(...values);
  if (!Number.isSafeInteger(sum)) return { ...result, reason: 'DURATION_OVERFLOW' };
  if (schedule.mode === 'UNKNOWN')
    return { ...result, lowerBoundMs: max, upperBoundMs: sum, reason: 'UNKNOWN_SCHEDULE' };
  if (schedule.mode === 'SEQUENTIAL') return { ...result, pointMs: sum, reason: null };
  let active = 0;
  for (const group of schedule.groups) {
    const windows = group.map(({ stepId, offsetMs }) => [offsetMs, offsetMs + byId.get(stepId)]);
    if (windows.some(([, end]) => !Number.isSafeInteger(end)))
      return { ...result, reason: 'DURATION_OVERFLOW' };
    active += unionIntervals(windows).reduce((a, [start, end]) => a + end - start, 0);
  }
  return { ...result, pointMs: active, reason: null };
}
