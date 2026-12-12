import { startService } from './fixtures/sqlite-service.mjs';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../dist/server/index.js';
import { context, migrations, ok, PLAN } from './fixtures/tracker-db.mjs';

const files = JSON.parse(await readFile(new URL('../dist/release/migrations.json', import.meta.url)));
const headers = { 'oai-authenticated-user-id': 'source-evidence-owner' };
const env = {
  DB_DRIVER: 'remote-sqlite',
  DB_URL: 'https://worker-fixture.invalid/_tracker-db/',
  DB_TOKEN: 'worker-fixture-transport-only-token',
  DB_MIGRATION_KEY: 'worker-fixture-migration-only-key',
};

function sign(release, secret = env.DB_MIGRATION_KEY) {
  const manifest = JSON.stringify(release);
  const signature = createHmac('sha256', secret)
    .update('tracker-release-v1\n' + manifest).digest('hex');
  return { mode: 'migrate', manifest, signature };
}

async function fixture(t, secret = env.DB_MIGRATION_KEY) {
  const dir = await mkdtemp(join(tmpdir(), 'worker-migrations-'));
  const file = join(dir, 'tracker.sqlite3');
  const c = context(migrations.indexOf('0035_step_features.sql'), { databasePath: file });
  const sql = c.db.sqlite;
  sql.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  await ok(c, 'CreatePlan', {
    planId: PLAN, title: 'Before migration',
    planText: '## Этап 1. Проверка миграции',
    planCreatedAt: { precision: 'dateOnly', on: '2026-01-01', timeZone: 'UTC' },
  });
  // A previous packaged service has already recorded the 0032–0034 checksums.
  sql.exec('CREATE TABLE tracker_db_release_migrations(name TEXT PRIMARY KEY,digest TEXT NOT NULL)');
  const record = sql.prepare('INSERT INTO tracker_db_release_migrations VALUES(?, ?)');
  for (const { name, sql: source } of files.filter(file => file.name < '0035')) {
    record.run(name, createHash('sha256').update(source).digest('hex'));
  }
  t.after(async () => {
    c.close();
    await rm(dir, { recursive: true, force: true });
  });
  const port = await startService(t, file, env.DB_TOKEN, secret);
  const address = 'http://127.0.0.1:' + port + '/_tracker-db/';
  const localFetch = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(String(url), env.DB_URL);
    assert.equal(options.redirect, 'manual');
    assert.ok(!options.body.includes(env.DB_MIGRATION_KEY));
    calls.push(JSON.parse(options.body));
    return localFetch(address, options);
  });
  function send(body, token = env.DB_TOKEN) {
    return localFetch(address, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
    });
  }
  function installed() {
    return sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name='replace_step_features'").get().n;
  }
  assert.equal(installed(), 0, 'startup waits for the application');
  return { calls, dir, installed, send, sql };
}

function capabilities(config, identity = headers) {
  return worker.fetch(new Request('https://tracker.invalid/api/tracker/capabilities', {
    headers: identity,
  }), config);
}

test('built Worker upgrades 0034 once, including concurrent cold starts, before reporting capabilities', async t => {
  const { calls, dir, installed, sql } = await fixture(t);
  const config = { ...env };
  assert.equal((await capabilities(config, {})).status, 401);
  assert.equal(calls.length, 0);
  const responses = await Promise.all([capabilities(config), capabilities({ ...env })]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).assessments.stepFeatureEdits.available, true);
  }
  assert.equal(calls[0].mode, 'schema');
  const submission = calls.find(call => call.mode === 'migrate');
  const batch = JSON.parse(submission.manifest);
  assert.deepEqual(submission, sign(batch));
  assert.deepEqual(batch.migrations, files.slice(3).map(({ name, sql, digest }) => ({ name, sql, digest })));
  assert.equal(installed(), 1);
  assert.equal(sql.prepare('SELECT count(*) n FROM tracker_db_release_migrations').get().n, files.length);
  const migrated = calls.filter(r => r.mode === 'migrate').length;
  assert.ok(migrated >= 1 && migrated <= 2);
  assert.equal((await capabilities(config)).status, 200);
  assert.equal(calls.filter(r => r.mode === 'migrate').length, migrated);
  const backups = (await readdir(dir)).filter(n => n.includes('.before-'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT title FROM plans WHERE plan_id=?').get(PLAN).title, 'Before migration');
    assert.equal(backup.prepare("SELECT count(*) n FROM sqlite_master WHERE name='replace_step_features'").get().n, 0);
  } finally {
    backup.close();
  }
});

test('wrong keys and modified releases are rejected before application SQL, MCP retries cleanly', async t => {
  const { calls, installed, send } = await fixture(t);
  const signed = sign(files);
  assert.equal((await send(signed, 'invalid')).status, 403);
  assert.equal((await send(sign(files, env.DB_TOKEN))).status, 403);
  assert.equal((await send({ ...signed, manifest: signed.manifest + ' ' })).status, 403);
  assert.equal((await send({ ...signed, statements: [] })).status, 400);
  const config = { ...env, DB_MIGRATION_KEY: env.DB_MIGRATION_KEY + '-incorrect' };
  const failed = await capabilities(config);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error.code, 'DB_MIGRATION_FAILED');
  assert.deepEqual(calls.map(r => r.mode), ['schema', 'migrate']);
  assert.equal(installed(), 0);
  config.DB_MIGRATION_KEY = env.DB_MIGRATION_KEY;
  const response = await worker.fetch(new Request('https://tracker.invalid/mcp', {
    method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'GetTrackerInfo', arguments: {} },
    }),
  }), config);
  assert.equal((await response.json()).result.structuredContent.assessments.stepFeatureEdits.available, true);
  assert.equal(installed(), 1);
  for (const sql of ['DROP TABLE plans', 'DELETE FROM tracker_db_release_migrations']) {
    const denied = await send({ mode: 'run', statements: [{ sql, args: [] }] });
    assert.equal((await denied.json()).error, 'SQLITE_ERROR');
  }
});

test('the existing DB_TOKEN alone is sufficient for the default configuration', async t => {
  const { calls, installed } = await fixture(t, '');
  const { DB_MIGRATION_KEY, ...config } = env;
  assert.equal((await capabilities(config)).status, 200);
  assert.equal(installed(), 1);
  const batch = calls.find(r => r.mode === 'migrate');
  assert.deepEqual(batch, sign(JSON.parse(batch.manifest), env.DB_TOKEN));
  assert.ok(!JSON.stringify(calls).includes(config.DB_TOKEN));
});

test('the application chooses the next revision and the service rejects stale writes and rolls back failures', async t => {
  const { send, installed, sql } = await fixture(t);
  const { pendingMigrations } = await import('../tracker-db/migrate.js');
  const initial = await (await send({ mode: 'schema' })).json();
  const version = initial.version;
  const revision = Number(files.at(-1).name.slice(0, 4));
  function migration(index, sql) {
    return { name: String(revision + index).padStart(4, '0') + '_fixture.sql', sql,
      digest: createHash('sha256').update(sql).digest('hex'), legacy: [] };
  }
  const next = migration(1, 'CREATE TABLE fixture(value TEXT);');
  const release = [...files, next];
  for (const statement of ['SELECT missing_column FROM plans;', 'COMMIT;', 'PRAGMA foreign_keys=OFF;']) {
    const migrations = pendingMigrations([...release, migration(2, statement)], initial);
    assert.equal((await send(sign({ version, migrations }))).status, 500);
    assert.equal(installed(), 0);
    assert.equal(sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name='fixture'").get().n, 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM tracker_db_release_migrations').get().n, 3);
  }
  const migrations = pendingMigrations(release, initial);
  const request = sign({ version, migrations });
  assert.equal((await send(sign({ version, migrations }), env.DB_TOKEN)).status, 200);
  assert.equal((await send(request)).status, 409);
  const current = await (await send({ mode: 'schema' })).json();
  assert.deepEqual(pendingMigrations(release, current), []);
  assert.throws(() => pendingMigrations(files, current), /Unknown installed/);
  assert.throws(() => pendingMigrations([...files, migration(1, 'SELECT 1;')], current), /Inconsistent/);
  assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('after migration the real SQLite service accepts plan writes and still blocks missing features', async t => {
  const { sql } = await fixture(t, '');
  const config = { DB_URL: env.DB_URL, DB_DRIVER: env.DB_DRIVER, DB_TOKEN: env.DB_TOKEN };
  async function command(name, payload, expectedVersion) {
    const response = await worker.fetch(new Request('https://tracker.invalid/mcp', {
      method: 'POST', headers, body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: { commandId: crypto.randomUUID(), schemaVersion: 1, expectedVersion, payload } },
      }),
    }), config);
    return (await response.json()).result.structuredContent;
  }
  const created = await command('CreatePlan', {
    title: 'After migration', planText: '## Этап 1. Оценка',
    planCreatedAt: { precision: 'dateOnly', on: '2026-01-01', timeZone: 'UTC' },
  });
  assert.equal(created.applied, true, JSON.stringify(created));
  const planId = created.result.planId;
  assert.equal((await command('StartPlan', { planId }, 0)).code, 'ASSESSMENT_REQUIRED');
  assert.equal(sql.prepare('SELECT status FROM plans WHERE plan_id=?').get(planId).status, 'PLANNED');
});
