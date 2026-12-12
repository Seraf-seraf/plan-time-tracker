"""Install the schema bundled with this release before starting the SQLite transport."""
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import importlib.resources
import os
import re
import sqlite3
import tempfile

FILES = (
    "0032_atlm_step_dataset.sql",
    "0033_atlm_step_models.sql",
    "0034_atlm_step_start.sql",
    "0035_step_features.sql",
)
CREATED = re.compile(r"^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|VIEW|TRIGGER|INDEX)\s+(\w+)", re.I | re.M)
LEGACY_TRIGGERS = {"atlm_operations_start", "atlm_capture_first_start", "assessment_immutable_update"}


def bundled_files():
    try:
        directory = importlib.resources.files("tracker_schema")
    except ModuleNotFoundError:
        directory = Path(__file__).resolve().parents[1] / "drizzle"
    return [(name, (directory / name).read_bytes()) for name in FILES]


def statements(sql):
    pending = ""
    for line in sql.splitlines(keepends=True):
        pending += line
        if sqlite3.complete_statement(pending):
            yield pending
            pending = ""
    if pending.strip():
        raise ValueError("Incomplete migration statement")


def backup_database(path):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    os.close(descriptor)
    target = Path(temporary).with_suffix(".before-0035-" + stamp + ".sqlite3")
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as src:
            with closing(sqlite3.connect(temporary)) as dst:
                src.backup(dst)
                dst.execute("PRAGMA journal_mode=DELETE")
                if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("Backup integrity check failed")
        os.replace(temporary, target)
        return target
    finally:
        Path(temporary).unlink(missing_ok=True)


def migrate_release(database):
    path = Path(database).resolve(strict=True)
    release = bundled_files()
    backup = None
    applied = []
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=30, isolation_level=None)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        try:
            objects = {row[0] for row in db.execute("SELECT name FROM sqlite_master")}
            required = {"estimation_training_snapshots", "estimation_model_activations",
                        "atlm_operations_start", "atlm_capture_first_start", "step_work_intervals"}
            if not required.issubset(objects):
                raise RuntimeError("Expected the plan-time-tracker SQLite schema at revision 0031 or later")
            ledger = dict(db.execute("SELECT name,digest FROM tracker_db_release_migrations")) if "tracker_db_release_migrations" in objects else {}
            pending = []
            for name, payload in release:
                digest = hashlib.sha256(payload).hexdigest()
                sql = payload.decode("utf-8")
                names = set(CREATED.findall(sql)) - LEGACY_TRIGGERS
                if not names:
                    raise RuntimeError("Missing migration objects for " + name)
                if name in ledger and (ledger[name] != digest or not names.issubset(objects)):
                    raise RuntimeError("Installed migration differs from release: " + name)
                if names.intersection(objects) and not names.issubset(objects):
                    raise RuntimeError("Partially installed migration: " + name)
                if name not in ledger:
                    pending.append((name, digest, sql, names.issubset(objects)))
            if pending:
                backup = backup_database(path)
                db.execute("CREATE TABLE IF NOT EXISTS tracker_db_release_migrations(name TEXT PRIMARY KEY,digest TEXT NOT NULL)")
                for name, digest, sql, existing in pending:
                    if not existing:
                        for statement in statements(sql):
                            db.execute(statement)
                        applied.append(name)
                    db.execute("INSERT INTO tracker_db_release_migrations VALUES(?,?)", (name,digest))
                if db.execute("PRAGMA foreign_key_check").fetchone() or db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("Migrated database failed integrity checks")
            db.commit()
        except BaseException:
            db.rollback()
            raise
    return {"schema": "0035", "applied": applied, "backup": str(backup) if backup else None}
