import { appError, dbFirst, messageFor, unionIntervals } from '../shared/index.js';

function groupedByStep(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.stepId)) groups.set(row.stepId, []);
    groups.get(row.stepId).push(row);
  }
  return groups;
}

export function clippedParentWindows(intervals, range, asOf) {
  const end = Math.min(range.endMs, asOf);
  return unionIntervals(
    intervals
      .map(([start, stop]) => [Math.max(start, range.startMs), Math.min(stop ?? asOf, end)])
      .filter(([start, stop]) => stop > start),
  );
}

export function measureStepWindows(recorded, movements, parent, asOf) {
  if (!recorded.length) return { activeMs: null, firstMeasuredAt: null, measurementQuality: 'UNMEASURED' };
  const complete =
    movements.at(-1)?.status === 'DONE' &&
    recorded.every((w) => w.end !== null && w.end <= asOf) &&
    movements
      .filter((e) => e.status === 'RUNNING')
      .every((e) => recorded.some((w) => w.start <= e.time && (w.end ?? asOf) >= e.time));
  const activeWindows = unionIntervals(recorded.map((w) => [w.start, Math.min(w.end ?? asOf, asOf)]));
  let activeMs = 0,
    i = 0,
    j = 0;
  while (i < activeWindows.length && j < parent.length) {
    const [a, b] = activeWindows[i],
      [c, d] = parent[j];
    activeMs += Math.max(0, Math.min(b, d) - Math.max(a, c));
    if (b <= d) i++;
    else j++;
  }
  return {
    activeMs,
    firstMeasuredAt: activeWindows[0][0],
    measurementQuality: complete ? 'COMPLETE' : 'PARTIAL',
  };
}

// All three inputs use the same SQLite read snapshot. Quality describes the lifetime
// of the stage up to asOf; only the numeric duration is clipped to the requested dates.
export async function readStepMeasurements(db, ownerId, planId, range, asOf) {
  const row = await dbFirst(
    db,
    `SELECT
    (SELECT json_group_array(json_object('stepId',step_id,'ordinal',ordinal,'title',title)) FROM
      (SELECT step_id,ordinal,title FROM plan_steps WHERE owner_id=?1 AND plan_id=?2 AND created_at<=?3 ORDER BY ordinal)) AS steps,
    (SELECT json_group_array(json_object('stepId',i.step_id,'start',i.start_ms,'end',i.end_ms))
      FROM step_work_intervals i JOIN plan_steps s ON s.owner_id=i.owner_id AND s.step_id=i.step_id
      WHERE s.owner_id=?1 AND s.plan_id=?2 AND i.start_ms<=?3) AS windows,
    (SELECT json_group_array(json_array(start_ms,end_ms)) FROM work_intervals
      WHERE owner_id=?1 AND plan_id=?2 AND start_ms<=?3) AS intervals,
    (SELECT json_group_array(json_object('stepId',step_id,'status',status,'time',server_now_ms)) FROM
      (SELECT json_extract(result_json,'$.stepId') AS step_id, json_extract(result_json,'$.status') AS status,server_now_ms
       FROM command_receipts WHERE owner_id=?1 AND plan_id=?2 AND command_type='SetStepStatus'
       AND outcome_code='OK' AND server_now_ms<=?3 ORDER BY server_now_ms,rowid)) AS events
    FROM plans WHERE owner_id=?1 AND plan_id=?2 AND deleted_at IS NULL`,
    ownerId,
    planId,
    asOf,
  );
  if (!row) throw appError('PLAN_NOT_FOUND', messageFor('PLAN_NOT_FOUND'), 404);
  const windows = groupedByStep(JSON.parse(row.windows)),
    events = groupedByStep(JSON.parse(row.events));
  const parent = clippedParentWindows(JSON.parse(row.intervals), range, asOf);
  return JSON.parse(row.steps).map((step) => {
    const observed = windows.get(step.stepId) ?? [],
      movements = events.get(step.stepId) ?? [];
    const fact = measureStepWindows(observed, movements, parent, asOf);
    const starts = movements.filter((e) => e.status === 'RUNNING');
    const coverageFromStart =
      observed.length > 0 &&
      starts.length > 0 &&
      starts.every((e) => observed.some((w) => w.start <= e.time && (w.end ?? asOf) >= e.time));
    const parentActiveSinceStart =
      fact.firstMeasuredAt === null
        ? null
        : parent.reduce(
            (total, [from, to]) => total + Math.max(0, to - Math.max(from, fact.firstMeasuredAt)),
            0,
          );
    return {
      ...step,
      ...fact,
      coverageFromStart,
      parentActiveSinceStart,
      statusAtTime: movements.at(-1)?.status ?? 'PENDING',
    };
  });
}
