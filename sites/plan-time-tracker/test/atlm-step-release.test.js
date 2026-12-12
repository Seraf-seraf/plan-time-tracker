import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { context, migrations, ok, PLAN } from './fixtures/tracker-db.mjs';
import { startService } from './fixtures/sqlite-service.mjs';
import worker from '../dist/server/index.js';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'atlm-step-release-'));
  const file = join(dir, 'tracker.sqlite3');
  const c = context(migrations.indexOf('0032_atlm_step_dataset.sql'), { databasePath: file });
  t.after(async () => {
    c.close();
    await rm(dir, { recursive: true, force: true });
  });
  const sql = c.db.sqlite;
  sql.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  await ok(c, 'CreatePlan', {
    planId: PLAN, title: 'Before 0032',
    planCreatedAt: { precision: 'dateOnly', on: '2026-01-01', timeZone: 'UTC' },
  });
  const env = {
    DB_DRIVER: 'remote-sqlite', DB_URL: 'https://release-fixture.invalid/_tracker-db/',
    DB_TOKEN: 'isolated-release-verification-token-123',
  };
  const port = await startService(t, file, env.DB_TOKEN);
  const localFetch = globalThis.fetch;
  const endpoint = 'http://127.0.0.1:' + port + '/_tracker-db/';
  const calls = [];
  t.mock.method(globalThis, 'fetch', (request, options) => {
    assert.equal(String(request), env.DB_URL);
    calls.push(JSON.parse(options.body));
    return localFetch(endpoint, options);
  });
  const raw = body => localFetch(endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + env.DB_TOKEN }, body: JSON.stringify(body),
  });
  const get = route => worker.fetch(new Request('https://tracker.invalid' + route, {
    headers: { 'oai-authenticated-user-id': 'source-evidence-owner' },
  }), { ...env });
  const backups = async () => (await readdir(dir)).filter(n => n.includes('.before-')).map(name => join(dir, name));
  return { sql, raw, calls, get, backups };
}

test('the first application request migrates 0031 with its WAL, keeping older clients and cold starts safe', async t => {
  const { get, raw, sql, calls, backups } = await setup(t);
  const previous = await raw({ mode: 'first', statements: [{ sql: 'SELECT title FROM plans', args: [] }] });
  assert.equal((await previous.json()).results[0].results[0].title, 'Before 0032');
  assert.equal((await backups()).length, 0);
  const response = await get('/api/tracker/capabilities');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).assessments.stepFeatureEdits.available, true);
  assert.equal((await (await get('/api/plans/' + PLAN)).json()).plan.title, 'Before 0032');
  assert.equal(calls.filter(item => item.mode === 'migrate').length, 1);
  const copies = await backups();
  assert.equal(copies.length, 1);
  const copy = new DatabaseSync(copies[0], { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT title FROM plans WHERE plan_id=?').get(PLAN).title, 'Before 0032');
    assert.equal(copy.prepare("SELECT count(*) n FROM sqlite_master WHERE name='atlm_step_starts'").get().n, 0);
  } finally { copy.close(); }
  assert.equal(sql.prepare('SELECT count(*) n FROM tracker_db_release_migrations').get().n,
    migrations.filter(name => name >= '0032_').length);
});

test('a late migration failure rolls back the full release and a new request retries safely', async t => {
  const { sql, get, backups } = await setup(t);
  // A conflict outside the names used for legacy detection fails after the first migration.
  sql.exec('DROP TRIGGER assessment_immutable_update');
  const failed = await get('/api/tracker/capabilities');
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error.code, 'DB_MIGRATION_FAILED');
  assert.equal((await backups()).length, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('atlm_step_snapshots','atlm_step_starts','tracker_db_release_migrations')").get().n, 0);
  assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  sql.exec("CREATE TRIGGER assessment_immutable_update BEFORE UPDATE ON assessment_revisions BEGIN SELECT RAISE(ABORT,'ASSESSMENT_IMMUTABLE'); END;");
  assert.equal((await get('/api/tracker/capabilities')).status, 200);
});
