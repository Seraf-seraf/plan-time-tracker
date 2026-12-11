import { appError, dbFirst } from '../shared/index.js';
import { normalizeSchedule } from './step-aggregation.js';

const installed = new WeakSet();
export async function stepSchemaReady(db) {
  if (installed.has(db)) return true;
  const row = await dbFirst(
    db,
    "SELECT count(*) AS present FROM sqlite_master WHERE type='trigger' AND name='atlm_capture_step_start'",
  );
  if (row?.present === 1) {
    installed.add(db);
    return true;
  }
  return false;
}
export async function requireStepSchema(db) {
  if (!(await stepSchemaReady(db)))
    throw appError('STEP_SCHEMA_PENDING', 'Для STEP требуется миграция SQLite 0034.', 503);
}
export async function observationUnitColumn(db) {
  return (await stepSchemaReady(db))
    ? "coalesce((SELECT observation_unit FROM atlm_plan_settings cfg WHERE cfg.owner_id=p.owner_id AND cfg.plan_id=p.plan_id),'PLAN')"
    : "'PLAN'";
}
export async function planSettings(db, ownerId, planId) {
  if (!(await stepSchemaReady(db)))
    return { observationUnit: 'PLAN', schedule: { mode: 'UNKNOWN' }, scheduleVersion: 0 };
  const row = await dbFirst(
    db,
    'SELECT observation_unit,schedule_json,schedule_version FROM atlm_plan_settings WHERE owner_id=? AND plan_id=?',
    ownerId,
    planId,
  );
  return {
    observationUnit: row?.observation_unit ?? 'PLAN',
    schedule: row?.schedule_json ? JSON.parse(row.schedule_json) : { mode: 'UNKNOWN' },
    scheduleVersion: row?.schedule_version ?? 0,
  };
}

export function nextStepSettings(payload, steps, previous) {
  const observationUnit = payload.observationUnit ?? previous?.observationUnit ?? 'STEP';
  if (
    (payload.observationUnit !== undefined && payload.observationUnit !== 'STEP') ||
    (observationUnit === 'STEP' && !steps.length) ||
    (payload.schedule !== undefined && observationUnit !== 'STEP')
  )
    throw appError('VALIDATION_ERROR', 'Оценивать можно только этапы. Укажите хотя бы один этап в документе.');
  let schedule;
  if (payload.schedule !== undefined) schedule = normalizeSchedule(payload.schedule, steps);
  else if (previous?.schedule && observationUnit === 'STEP') {
    try {
      schedule = normalizeSchedule(previous.schedule, steps);
    } catch {
      schedule = { mode: 'UNKNOWN' };
    }
  } else schedule = { mode: 'UNKNOWN' };
  const changed =
    previous?.observationUnit !== observationUnit ||
    JSON.stringify(previous?.schedule) !== JSON.stringify(schedule);
  return { observationUnit, schedule, scheduleVersion: (previous?.scheduleVersion ?? 0) + Number(changed) };
}

export function writeStepSettings(db, owner, planId, settings, guard, guardArgs) {
  return db
    .prepare(
      `INSERT INTO atlm_plan_settings(owner_id,plan_id,observation_unit,schedule_json,schedule_version)
    SELECT ?,?,?,?,? WHERE ${guard} ON CONFLICT(owner_id,plan_id) DO UPDATE SET observation_unit=excluded.observation_unit,
    schedule_json=excluded.schedule_json,schedule_version=excluded.schedule_version`,
    )
    .bind(
      owner,
      planId,
      settings.observationUnit,
      JSON.stringify(settings.schedule),
      settings.scheduleVersion,
      ...guardArgs,
    );
}
