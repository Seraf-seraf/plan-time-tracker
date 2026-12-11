DROP TRIGGER atlm_operations_start;
CREATE TRIGGER atlm_operations_start BEFORE INSERT ON command_receipts
WHEN NEW.command_type='StartPlan' AND NEW.outcome_code='PENDING'
 AND NOT EXISTS(SELECT 1 FROM atlm_plan_settings WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id AND observation_unit='STEP')
 AND EXISTS(SELECT 1 FROM plans WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id
    AND status='PLANNED' AND first_started_at IS NULL AND deleted_at IS NULL)
 AND NOT EXISTS(SELECT 1 FROM assessment_revisions a JOIN assessment_targets t
   ON t.owner_id=a.owner_id AND t.plan_id=a.plan_id AND t.step_id IS NULL
   WHERE a.owner_id=NEW.owner_id AND a.plan_id=NEW.plan_id AND a.step_id IS NULL
   AND a.sequence=(SELECT MAX(r.sequence) FROM assessment_revisions r WHERE r.owner_id=a.owner_id AND r.plan_id=a.plan_id AND r.step_id IS NULL)
   AND a.sequence=json_extract(NEW.payload_json,'$.atlmStartForecast.assessmentSequence')
   AND a.requirements_json=t.requirements_json
   AND a.requirements_digest=json_extract(NEW.payload_json,'$.atlmStartForecast.estimation.requirementsDigest')
   AND json_extract(a.assessment_json,'$.context.agentTask.schemaVersion')='agent-task-v4'
   AND json_extract(a.assessment_json,'$.predictionRequest.method')='ATLM'
   AND json_extract(a.assessment_json,'$.serverEstimation.featureDigest')=json_extract(NEW.payload_json,'$.atlmStartForecast.estimation.featureDigest')
   AND json_extract(NEW.payload_json,'$.atlmStartForecast.snapshotVersion')=5)
BEGIN SELECT RAISE(ABORT,'ATLM_CLIENT_RETIRED'); END;
DROP TRIGGER atlm_capture_first_start;

CREATE TRIGGER atlm_capture_first_start AFTER UPDATE OF first_started_at ON plans
WHEN OLD.first_started_at IS NULL AND NEW.first_started_at IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM atlm_plan_settings WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id AND observation_unit='STEP')
BEGIN
 INSERT INTO plan_estimation_inputs(owner_id,plan_id,assessment_sequence,requirements_digest,requirements_json,
   first_started_at,captured_receipt_rowid,selection_status,forecast_json)
 SELECT NEW.owner_id,NEW.plan_id,a.sequence,a.requirements_digest,a.requirements_json,NEW.first_started_at,
   r.rowid,'CAPTURED',json_extract(r.payload_json,'$.atlmStartForecast.estimation')
 FROM command_receipts r JOIN assessment_revisions a ON a.sequence=json_extract(r.payload_json,'$.atlmStartForecast.assessmentSequence')
 WHERE r.owner_id=NEW.owner_id AND r.plan_id=NEW.plan_id AND r.command_type='StartPlan' AND r.outcome_code='PENDING'
 ORDER BY r.rowid DESC LIMIT 1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'ASSESSMENT_REQUIRED') END;
END;
CREATE TABLE atlm_step_starts(
 owner_id TEXT NOT NULL, plan_id TEXT NOT NULL, command_id TEXT NOT NULL, captured_at INTEGER NOT NULL,
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),PRIMARY KEY(owner_id,plan_id),
 FOREIGN KEY(owner_id,plan_id) REFERENCES plans(owner_id,plan_id)
);
CREATE TRIGGER atlm_step_starts_no_update BEFORE UPDATE ON atlm_step_starts BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_START');
END;
CREATE TRIGGER atlm_step_starts_no_delete BEFORE DELETE ON atlm_step_starts BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_START');
END;
CREATE TRIGGER atlm_check_step_start BEFORE INSERT ON command_receipts
WHEN NEW.command_type='StartPlan' AND NEW.outcome_code='PENDING'
 AND EXISTS(SELECT 1 FROM plans p JOIN atlm_plan_settings cfg USING(owner_id,plan_id)
   WHERE p.owner_id=NEW.owner_id AND p.plan_id=NEW.plan_id AND cfg.observation_unit='STEP'
   AND p.status='PLANNED' AND p.first_started_at IS NULL AND p.deleted_at IS NULL)
BEGIN
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.stepStart.snapshotVersion') IS NOT 1
   OR json_extract(NEW.payload_json,'$.stepStart.scheduleVersion') IS NOT
      (SELECT schedule_version FROM atlm_plan_settings WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id)
   OR json_extract(NEW.payload_json,'$.stepStart.schedule') IS NOT
      (SELECT schedule_json FROM atlm_plan_settings WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id)
   OR json_extract(NEW.payload_json,'$.stepStart.activationVersion') IS NOT coalesce(
      (SELECT max(version) FROM atlm_step_activations WHERE owner_id=NEW.owner_id),0)
   OR json_extract(NEW.payload_json,'$.stepStart.modelRevisionId') IS NOT
      (SELECT model_id FROM atlm_step_activations WHERE owner_id=NEW.owner_id ORDER BY version DESC LIMIT 1)
   OR json_extract(NEW.payload_json,'$.stepStart.sourceValid') IS NOT
      (SELECT h.valid FROM atlm_step_activations a JOIN atlm_step_model_health h ON h.owner_id=a.owner_id AND h.id=a.model_id
       WHERE a.owner_id=NEW.owner_id ORDER BY version DESC LIMIT 1)
   OR coalesce(json_array_length(NEW.payload_json,'$.stepStart.steps'),0)=0
   OR json_array_length(NEW.payload_json,'$.stepStart.steps') IS NOT
      (SELECT count(*) FROM plan_steps WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id)
   OR EXISTS(SELECT 1 FROM plan_steps s WHERE s.owner_id=NEW.owner_id AND s.plan_id=NEW.plan_id
      AND NOT EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.stepStart.steps') entry
       JOIN assessment_targets t ON t.owner_id=s.owner_id AND t.plan_id=s.plan_id AND t.step_id=s.step_id
       JOIN assessment_revisions a ON a.owner_id=t.owner_id AND a.plan_id=t.plan_id AND a.step_id=t.step_id
       WHERE json_extract(entry.value,'$.stepId')=s.step_id AND json_extract(entry.value,'$.sequence')=a.sequence
       AND a.sequence=(SELECT max(r.sequence) FROM assessment_revisions r WHERE r.owner_id=s.owner_id AND r.plan_id=s.plan_id AND r.step_id=s.step_id)
       AND a.requirements_json=t.requirements_json AND a.requirements_digest=json_extract(entry.value,'$.requirementsDigest')
       AND json_extract(a.assessment_json,'$.context.agentTask.schemaVersion')='agent-task-v4'
       AND json_extract(a.assessment_json,'$.predictionRequest.method')='ATLM'
       AND json_extract(a.assessment_json,'$.serverEstimation.featureDigest')=json_extract(entry.value,'$.featureDigest')))
 THEN RAISE(ABORT,'ASSESSMENT_CONTEXT_CHANGED') END;
END;
CREATE TRIGGER atlm_capture_step_start AFTER UPDATE OF first_started_at ON plans
WHEN OLD.first_started_at IS NULL AND NEW.first_started_at IS NOT NULL
 AND EXISTS(SELECT 1 FROM atlm_plan_settings WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id AND observation_unit='STEP')
BEGIN
 INSERT INTO atlm_step_starts(owner_id,plan_id,command_id,captured_at,snapshot_json)
 SELECT NEW.owner_id,NEW.plan_id,r.command_id,NEW.first_started_at,json_extract(r.payload_json,'$.stepStart')
 FROM command_receipts r WHERE r.owner_id=NEW.owner_id AND r.plan_id=NEW.plan_id
 AND r.command_type='StartPlan' AND r.outcome_code='PENDING' ORDER BY r.rowid DESC LIMIT 1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'ASSESSMENT_REQUIRED') END;
END;
