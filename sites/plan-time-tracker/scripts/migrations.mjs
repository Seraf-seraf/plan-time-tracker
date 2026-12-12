import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';

const directory = new URL('../drizzle/', import.meta.url);
const first = 32;
const lastLegacy = 35;
const replaced = new Set(['atlm_operations_start', 'atlm_capture_first_start', 'assessment_immutable_update']);
const names = (await readdir(directory)).filter(name => name.endsWith('.sql') && name >= '0032_').sort();
if (names.length < lastLegacy - first + 1) throw new Error('Missing SQLite migrations');
const files = [];
for (const [index, name] of names.entries()) {
  const revision = first + index;
  if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name) || Number(name.slice(0, 4)) !== revision) {
    throw new Error('Unexpected migration order at ' + name);
  }
  const sql = await readFile(new URL(name, directory), 'utf8');
  if (!sql.trim()) throw new Error('Empty migration ' + name);
  const digest = createHash('sha256').update(sql).digest('hex');
  // Older installations can have these objects without a migration ledger.
  const legacy = [];
  if (revision <= lastLegacy) {
    const created = /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|VIEW|TRIGGER|INDEX)\s+(\w+)/gim;
    for (const [, object] of sql.matchAll(created)) if (!replaced.has(object)) legacy.push(object);
    if (!legacy.length) throw new Error('Cannot identify legacy migration ' + name);
  }
  files.push({ name, sql, digest, legacy });
}
await writeFile(new URL('../dist/release/migrations.json', import.meta.url), JSON.stringify(files));
