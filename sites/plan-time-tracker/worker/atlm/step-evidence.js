import { dbAll, dbFirst } from '../shared/index.js';
import { clippedParentWindows, measureStepWindows } from '../tracker/step-time.js';

function counts() {
  return { issuedCount: 0, comparedCount: 0, absoluteMs: 0, actualMs: 0 };
}

function compare(totals, pointMs, actualMs) {
  totals.comparedCount++;
  totals.absoluteMs += Math.abs(pointMs - actualMs);
  totals.actualMs += actualMs;
}

function accuracy({ issuedCount, comparedCount, absoluteMs, actualMs }) {
  return {
    issuedCount,
    comparedCount,
    maeMs: comparedCount ? absoluteMs / comparedCount : null,
    wapePercent: actualMs ? 100 * absoluteMs / actualMs : null,
  };
}

export async function readStepIssuedPerformance(db, ownerId, modelRevisionId, nowMs) {
  const release = await dbFirst(db, `SELECT activated_at FROM atlm_step_activations
    WHERE owner_id=? AND model_id=? ORDER BY version LIMIT 1`, ownerId, modelRevisionId);
  const plan = counts();
  const step = counts();
  let plansWithForecasts = 0;
  const releasedAt = release?.activated_at ?? null;
  if (releasedAt !== null) {
    const rows = await dbAll(db, `SELECT p.first_started_at,p.finished_at,
      CASE WHEN json_extract(s.snapshot_json,'$.serverEstimation.status')='AVAILABLE'
        AND json_extract(s.snapshot_json,'$.serverEstimation.metric')='PLAN_ACTIVE'
        AND json_type(s.snapshot_json,'$.serverEstimation.pointMs')='integer'
        AND json_extract(s.snapshot_json,'$.serverEstimation.pointMs')>=0
        THEN json_extract(s.snapshot_json,'$.serverEstimation.pointMs') END AS plan_point,
      CASE WHEN p.status='COMPLETED' AND p.finished_at<=?4
        THEN (SELECT json_group_array(json_array(start_ms,end_ms))
          FROM work_intervals WHERE owner_id=p.owner_id AND plan_id=p.plan_id) END AS parent_windows,
      (SELECT json_group_array(json_object(
        'pointMs',json_extract(issued.value,'$.pointMs'),
        'windows',json(CASE WHEN p.status='COMPLETED' AND p.finished_at<=?4 THEN
          (SELECT json_group_array(json_object('start',start_ms,'end',end_ms))
          FROM step_work_intervals WHERE owner_id=p.owner_id
            AND step_id=json_extract(issued.value,'$.stepId') AND start_ms<=p.finished_at) ELSE '[]' END),
        'movements',json(CASE WHEN p.status='COMPLETED' AND p.finished_at<=?4 THEN
          (SELECT json_group_array(json_object('status',status,'time',server_now_ms)) FROM
            (SELECT json_extract(r.result_json,'$.status') AS status,r.server_now_ms
            FROM command_receipts r WHERE r.owner_id=p.owner_id AND r.plan_id=p.plan_id
              AND r.recorded_at BETWEEN p.registered_at AND p.finished_at
              AND r.command_type='SetStepStatus' AND r.outcome_code='OK' AND r.server_now_ms<=p.finished_at
              AND json_extract(r.result_json,'$.stepId')=json_extract(issued.value,'$.stepId')
            ORDER BY r.server_now_ms,r.rowid)) ELSE '[]' END)))
        FROM json_each(s.snapshot_json,'$.steps') issued
        WHERE json_type(issued.value,'$.pointMs')='integer'
          AND json_extract(issued.value,'$.pointMs')>=0) AS steps
      FROM plans p JOIN atlm_step_starts s USING(owner_id,plan_id)
      WHERE p.owner_id=?1 AND p.registered_at>?3 AND p.deleted_at IS NULL
        AND s.captured_at=p.first_started_at AND s.captured_at>=p.registered_at AND s.captured_at<=?4
        AND json_extract(s.snapshot_json,'$.modelRevisionId')=?2
        AND json_extract(s.snapshot_json,'$.sourceValid')=1`, ownerId, modelRevisionId, releasedAt, nowMs);
    for (const row of rows) {
      const forecastSteps = JSON.parse(row.steps);
      if (row.plan_point === null && !forecastSteps.length) continue;
      plansWithForecasts++;
      if (row.plan_point !== null) plan.issuedCount++;
      step.issuedCount += forecastSteps.length;
      if (row.parent_windows === null) continue;

      const intervals = JSON.parse(row.parent_windows);
      const startMs = row.first_started_at;
      const endMs = row.finished_at;
      if (!intervals.length || !intervals.some(([start]) => start === startMs)
          || intervals.some(([start, end]) => start < startMs || end === null || end > endMs)) continue;
      const parent = clippedParentWindows(intervals, { startMs, endMs }, endMs);
      if (row.plan_point !== null) {
        compare(plan, row.plan_point, parent.reduce((total, [start, end]) => total + end - start, 0));
      }
      for (const { pointMs, windows, movements } of forecastSteps) {
        const fact = measureStepWindows(windows, movements, parent, endMs);
        if (fact.measurementQuality === 'COMPLETE') compare(step, pointMs, fact.activeMs);
      }
    }
  }
  return { releasedAt, plansWithForecasts, plan: accuracy(plan), step: accuracy(step) };
}
