CREATE TABLE atlm_step_models (
 owner_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL, dataset_id TEXT NOT NULL,
 created_at INTEGER NOT NULL,artifact_json TEXT NOT NULL CHECK(json_valid(artifact_json)),
 bundle_json TEXT NOT NULL CHECK(json_valid(bundle_json)),
 PRIMARY KEY(owner_id,id), UNIQUE(owner_id,revision),
 FOREIGN KEY(owner_id,dataset_id) REFERENCES atlm_step_datasets(owner_id,id)
);
CREATE TABLE atlm_step_activations (
 owner_id TEXT NOT NULL,version INTEGER NOT NULL,model_id TEXT NOT NULL,previous_id TEXT,
 reason TEXT NOT NULL,activated_at INTEGER NOT NULL,
 PRIMARY KEY(owner_id,version),
 FOREIGN KEY(owner_id,model_id) REFERENCES atlm_step_models(owner_id,id),
 FOREIGN KEY(owner_id,previous_id) REFERENCES atlm_step_models(owner_id,id)
);
CREATE TRIGGER atlm_step_models_no_update BEFORE UPDATE ON atlm_step_models BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_MODEL');
END;
CREATE TRIGGER atlm_step_models_no_delete BEFORE DELETE ON atlm_step_models BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_MODEL');
END;
CREATE TRIGGER atlm_step_activations_no_update BEFORE UPDATE ON atlm_step_activations BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_ACTIVATION');
END;
CREATE TRIGGER atlm_step_activations_no_delete BEFORE DELETE ON atlm_step_activations BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_ACTIVATION');
END;
CREATE TABLE atlm_step_model_sources(
 owner_id TEXT NOT NULL,model_id TEXT NOT NULL,plan_id TEXT NOT NULL,step_id TEXT NOT NULL,source_generation TEXT NOT NULL,
 PRIMARY KEY(owner_id,model_id,step_id),
 FOREIGN KEY(owner_id,model_id) REFERENCES atlm_step_models(owner_id,id)
);
CREATE VIEW atlm_step_model_health AS
 SELECT m.owner_id,m.id,NOT EXISTS(
   SELECT 1 FROM atlm_step_model_sources src
   LEFT JOIN plans p ON p.owner_id=src.owner_id AND p.plan_id=src.plan_id
   LEFT JOIN estimation_jobs j ON j.owner_id=src.owner_id AND j.job_key='refresh:'||src.plan_id
   LEFT JOIN atlm_step_generations gen ON gen.owner_id=src.owner_id AND gen.step_id=src.step_id
   WHERE src.owner_id=m.owner_id AND src.model_id=m.id AND (p.plan_id IS NULL OR p.deleted_at IS NOT NULL
     OR src.source_generation<>printf('%d:%d',coalesce(j.generation,0),coalesce(gen.generation,0)))
 ) AS valid FROM atlm_step_models m;
CREATE TRIGGER atlm_step_sources_no_update BEFORE UPDATE ON atlm_step_model_sources BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_SOURCE');
END;
CREATE TRIGGER atlm_step_sources_no_delete BEFORE DELETE ON atlm_step_model_sources BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_SOURCE');
END;
