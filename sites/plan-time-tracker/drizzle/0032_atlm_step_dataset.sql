-- An absent settings row is the original PLAN mode.
CREATE TABLE atlm_plan_settings (
 owner_id TEXT NOT NULL, plan_id TEXT NOT NULL,
 observation_unit TEXT NOT NULL CHECK(observation_unit IN ('PLAN','STEP')),
 schedule_json TEXT CHECK(schedule_json IS NULL OR json_valid(schedule_json)),
 schedule_version INTEGER NOT NULL DEFAULT 0 CHECK(schedule_version>=0),
 PRIMARY KEY(owner_id,plan_id), FOREIGN KEY(owner_id,plan_id) REFERENCES plans(owner_id,plan_id)
);
CREATE TABLE atlm_step_generations (
 owner_id TEXT NOT NULL,step_id TEXT NOT NULL,generation INTEGER NOT NULL CHECK(generation>0),
 PRIMARY KEY(owner_id,step_id)
);
CREATE TRIGGER atlm_step_window_insert AFTER INSERT ON step_work_intervals BEGIN
 INSERT INTO atlm_step_generations VALUES(NEW.owner_id,NEW.step_id,1)
 ON CONFLICT(owner_id,step_id) DO UPDATE SET generation=generation+1;
END;
CREATE TRIGGER atlm_step_window_update AFTER UPDATE ON step_work_intervals WHEN NEW.end_ms IS NOT OLD.end_ms OR NEW.start_ms IS NOT OLD.start_ms BEGIN
 INSERT INTO atlm_step_generations VALUES(NEW.owner_id,NEW.step_id,1)
 ON CONFLICT(owner_id,step_id) DO UPDATE SET generation=generation+1;
END;
CREATE TRIGGER atlm_step_window_delete AFTER DELETE ON step_work_intervals BEGIN
 INSERT INTO atlm_step_generations VALUES(OLD.owner_id,OLD.step_id,1)
 ON CONFLICT(owner_id,step_id) DO UPDATE SET generation=generation+1;
END;
CREATE TRIGGER atlm_step_assessment_insert AFTER INSERT ON assessment_revisions WHEN NEW.step_id IS NOT NULL BEGIN
 INSERT INTO atlm_step_generations VALUES(NEW.owner_id,NEW.step_id,1)
 ON CONFLICT(owner_id,step_id) DO UPDATE SET generation=generation+1;
END;
CREATE TABLE atlm_step_snapshots (
 owner_id TEXT NOT NULL, id TEXT NOT NULL,parent_id TEXT NOT NULL,captured_at INTEGER NOT NULL,
 PRIMARY KEY(owner_id,id), UNIQUE(owner_id,parent_id),
 FOREIGN KEY(owner_id,parent_id) REFERENCES estimation_training_snapshots(owner_id,snapshot_id)
);
CREATE TABLE atlm_step_snapshot_rows (
 owner_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,plan_id TEXT NOT NULL,step_id TEXT NOT NULL,
 source_json TEXT NOT NULL CHECK(json_valid(source_json)),
 PRIMARY KEY(owner_id,snapshot_id,step_id), UNIQUE(owner_id,snapshot_id,ordinal), UNIQUE(owner_id,snapshot_id,plan_id,step_id),
 FOREIGN KEY(owner_id,snapshot_id) REFERENCES atlm_step_snapshots(owner_id,id)
);
CREATE TABLE atlm_step_datasets (
 owner_id TEXT NOT NULL,id TEXT NOT NULL,snapshot_id TEXT NOT NULL,parent_id TEXT,created_at INTEGER NOT NULL,
 digest TEXT NOT NULL,header_json TEXT NOT NULL CHECK(json_valid(header_json)),
 PRIMARY KEY(owner_id,id), UNIQUE(owner_id,id,snapshot_id),
 FOREIGN KEY(owner_id,snapshot_id) REFERENCES atlm_step_snapshots(owner_id,id),
 FOREIGN KEY(owner_id,parent_id) REFERENCES atlm_step_datasets(owner_id,id)
);
CREATE TABLE atlm_step_dataset_rows (
 owner_id TEXT NOT NULL,dataset_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,plan_id TEXT NOT NULL,step_id TEXT NOT NULL,
 record_json TEXT NOT NULL CHECK(json_valid(record_json)),
 PRIMARY KEY(owner_id,dataset_id,step_id),UNIQUE(owner_id,dataset_id,ordinal),UNIQUE(owner_id,dataset_id,plan_id,step_id),
 FOREIGN KEY(owner_id,dataset_id,snapshot_id) REFERENCES atlm_step_datasets(owner_id,id,snapshot_id),
 FOREIGN KEY(owner_id,snapshot_id,plan_id,step_id) REFERENCES atlm_step_snapshot_rows(owner_id,snapshot_id,plan_id,step_id)
);
CREATE TRIGGER atlm_step_snapshots_no_update BEFORE UPDATE ON atlm_step_snapshots BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_snapshots_no_delete BEFORE DELETE ON atlm_step_snapshots BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_snapshot_rows_no_update BEFORE UPDATE ON atlm_step_snapshot_rows BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_snapshot_rows_no_delete BEFORE DELETE ON atlm_step_snapshot_rows BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_datasets_no_update BEFORE UPDATE ON atlm_step_datasets BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_datasets_no_delete BEFORE DELETE ON atlm_step_datasets BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_dataset_rows_no_update BEFORE UPDATE ON atlm_step_dataset_rows BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
CREATE TRIGGER atlm_step_dataset_rows_no_delete BEFORE DELETE ON atlm_step_dataset_rows BEGIN
 SELECT RAISE(ABORT,'IMMUTABLE_STEP_REVISION');
END;
