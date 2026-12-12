"""Build the SQLite service and its ordered SQL migrations as one executable Python archive."""
import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

site = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("output", type=Path)
output = parser.parse_args().output
sources = {name:(site / "tracker-db" / name).read_bytes() for name in ("server.py", "result_parts.py", "release_migrations.py")}
sources["tracker_schema/__init__.py"] = b""
for name in ("0032_atlm_step_dataset.sql", "0033_atlm_step_models.sql", "0034_atlm_step_start.sql", "0035_step_features.sql"):
    sources["tracker_schema/" + name] = (site / "drizzle" / name).read_bytes()
sources["__main__.py"] = b"""import argparse
import json
import os
parser = argparse.ArgumentParser()
parser.add_argument('--migrate-only', action='store_true')
args = parser.parse_args()
if args.migrate_only:
    from release_migrations import migrate_release
    print(json.dumps(migrate_release(os.environ['DB_FILE'])))
else:
    from server import serve
    serve()
"""
with ZipFile(output, "w") as archive:
    for name, data in sorted(sources.items()):
        entry = ZipInfo(name, date_time=(1980,1,1,0,0,0))
        entry.compress_type = ZIP_DEFLATED
        entry.external_attr = 0o644 << 16
        archive.writestr(entry,data)
