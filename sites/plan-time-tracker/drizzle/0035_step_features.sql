-- A step has one editable input. The original issue in atlm_step_starts,
-- historical assessment IDs, plan assessments and work intervals stay immutable.
DROP TRIGGER assessment_immutable_update;
CREATE TRIGGER assessment_immutable_update BEFORE UPDATE ON assessment_revisions
WHEN OLD.step_id IS NULL OR NEW.sequence<>OLD.sequence OR NEW.owner_id<>OLD.owner_id
 OR NEW.assessment_id<>OLD.assessment_id OR NEW.revision<>OLD.revision
 OR NEW.previous_revision IS NOT OLD.previous_revision OR NEW.plan_id<>OLD.plan_id
 OR NEW.step_id IS NOT OLD.step_id OR NEW.author_id<>OLD.author_id
 OR NEW.recorded_at<>OLD.recorded_at OR NEW.command_id<>OLD.command_id
 OR NOT EXISTS(
   SELECT 1 FROM command_receipts c WHERE c.owner_id=OLD.owner_id AND c.plan_id=OLD.plan_id
     AND c.command_type='RecordAssessment' AND c.outcome_code='REPLACE_STEP_FEATURES'
     AND c.expected_version=coalesce(json_extract(OLD.assessment_json,'$.featureVersion'),OLD.revision)
     AND json_extract(c.payload_json,'$.assessmentId')=OLD.assessment_id
     AND json_extract(c.payload_json,'$.stepId')=OLD.step_id
     AND json_extract(c.payload_json,'$.assessmentJson')=NEW.assessment_json)
BEGIN SELECT RAISE(ABORT,'ASSESSMENT_IMMUTABLE'); END;

CREATE TRIGGER replace_step_features AFTER INSERT ON command_receipts
WHEN NEW.command_type='RecordAssessment' AND NEW.outcome_code='REPLACE_STEP_FEATURES'
BEGIN
  UPDATE assessment_revisions SET
    assessment_json=json_extract(NEW.payload_json,'$.assessmentJson'),
    requirements_json=json_extract(NEW.payload_json,'$.requirementsJson'),
    requirements_digest=json_extract(NEW.payload_json,'$.requirementsDigest')
  WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id
    AND assessment_id=json_extract(NEW.payload_json,'$.assessmentId')
    AND step_id=json_extract(NEW.payload_json,'$.stepId')
    AND coalesce(json_extract(assessment_json,'$.featureVersion'),revision)=NEW.expected_version
    AND EXISTS(SELECT 1 FROM assessment_targets t WHERE t.owner_id=NEW.owner_id AND t.plan_id=NEW.plan_id
      AND t.step_id=json_extract(NEW.payload_json,'$.stepId')
      AND t.requirements_json=json_extract(NEW.payload_json,'$.requirementsJson'))
    AND NOT EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.sources') src
      WHERE NOT EXISTS(SELECT 1 FROM assessment_targets t WHERE t.owner_id=NEW.owner_id
        AND t.plan_id=json_extract(src.value,'$.planId') AND t.step_id IS json_extract(src.value,'$.stepId')));

  UPDATE command_receipts SET
    outcome_code=CASE WHEN changes()=1 THEN 'OK' ELSE 'ASSESSMENT_CONTEXT_CHANGED' END,
    result_version=NEW.expected_version+changes(),
    result_json=json_object('planId',NEW.plan_id,'stepId',json_extract(NEW.payload_json,'$.stepId'),
      'assessmentId',json_extract(NEW.payload_json,'$.assessmentId'),'revision',NEW.expected_version+changes(),
      'serverNow',NEW.server_now_ms),
    payload_json='{}'
  WHERE owner_id=NEW.owner_id AND command_id=NEW.command_id;

  INSERT INTO atlm_step_generations(owner_id,step_id,generation)
  SELECT NEW.owner_id,json_extract(NEW.payload_json,'$.stepId'),1
    WHERE EXISTS(SELECT 1 FROM command_receipts WHERE owner_id=NEW.owner_id AND command_id=NEW.command_id AND outcome_code='OK')
  ON CONFLICT(owner_id,step_id) DO UPDATE SET generation=generation+1;

  -- The initial receipt on older installations can contain a copy of the input.
  UPDATE command_receipts SET payload_json='{}'
    WHERE owner_id=NEW.owner_id AND command_type='RecordAssessment'
      AND command_id=(SELECT command_id FROM assessment_revisions
        WHERE owner_id=NEW.owner_id AND plan_id=NEW.plan_id
          AND assessment_id=json_extract(NEW.payload_json,'$.assessmentId')
          AND step_id=json_extract(NEW.payload_json,'$.stepId')
        ORDER BY sequence DESC LIMIT 1)
      AND EXISTS(SELECT 1 FROM command_receipts WHERE owner_id=NEW.owner_id
        AND command_id=NEW.command_id AND outcome_code='OK');
END;

CREATE TRIGGER discard_initial_feature_payload AFTER UPDATE OF outcome_code ON command_receipts
WHEN NEW.command_type='RecordAssessment' AND OLD.outcome_code='PENDING'
 AND json_extract(NEW.payload_json,'$.stepId') IS NOT NULL
BEGIN
  UPDATE command_receipts SET payload_json='{}' WHERE owner_id=NEW.owner_id AND command_id=NEW.command_id;
END;

-- Retry needs only the request hash and response. Discard failed edits too.
CREATE TRIGGER discard_step_feature_payload AFTER INSERT ON command_receipts
WHEN NEW.command_type='RecordAssessment' AND NEW.outcome_code NOT IN ('PENDING','REPLACE_STEP_FEATURES')
 AND json_extract(NEW.payload_json,'$.stepId') IS NOT NULL
BEGIN
  UPDATE command_receipts SET payload_json='{}' WHERE owner_id=NEW.owner_id AND command_id=NEW.command_id;
END;

-- A change to evidence alone may leave the numeric feature digest identical.
CREATE TRIGGER check_step_feature_versions BEFORE INSERT ON command_receipts
WHEN NEW.command_type='StartPlan' AND NEW.outcome_code='PENDING'
 AND EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.stepStart.steps') entry
   JOIN assessment_revisions a ON a.owner_id=NEW.owner_id AND a.plan_id=NEW.plan_id
     AND a.sequence=json_extract(entry.value,'$.sequence')
   WHERE json_extract(entry.value,'$.revision') IS NOT coalesce(json_extract(a.assessment_json,'$.featureVersion'),a.revision))
BEGIN SELECT RAISE(ABORT,'ASSESSMENT_CONTEXT_CHANGED'); END;
