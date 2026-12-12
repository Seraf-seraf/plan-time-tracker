import { context } from './fixtures/tracker-db.mjs';
import { startService } from './fixtures/sqlite-service.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configuredDatabase } from '../tracker-db/index.js';

test('remote SQLite reads immutable parts after a lost response and executes a write once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tracker-parts-'));
  const token = 'integration-test-only'.repeat(2);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'data.sqlite3');
  const c = context(undefined, { databasePath });
  c.db.sqlite.exec('CREATE TABLE data(body TEXT)');
  c.close();
  const port = await startService(t, databasePath, token);
  const realFetch = globalThis.fetch;
  const attempts = new Map();
  let statements = 0;
  let corrupt = false;
  let released = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    const local = 'http://127.0.0.1:' + port + path;
    if (!path.endsWith('/parts')) {
      if (JSON.parse(options.body).statements) statements++;
      return realFetch(local, options);
    }
    const {id, index, release} = JSON.parse(options.body);
    if (release) {
      const response = await realFetch(local, options);
      assert.equal(response.status, 204);
      const consumed = await realFetch(local, { ...options, body: JSON.stringify({ id, index: 0 }) });
      assert.equal(consumed.status, 410);
      released++;
      return response;
    }
    attempts.set(index, (attempts.get(index) ?? 0) + 1);
    const response = await realFetch(local, options);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.ok(bytes.length <= 16384);
    if (index === 2 && attempts.get(index) === 1) throw new TypeError('dropped response');
    if (corrupt && index === 0) bytes[0] ^= 1;
    return new Response(bytes, { headers: response.headers, status: response.status });
  });
  const db = configuredDatabase({ DB_DRIVER: 'remote-sqlite', DB_URL: 'https://db.test/_tracker-db/', DB_TOKEN: token });
  const written = await db.prepare('INSERT INTO data VALUES (hex(randomblob(131072))) RETURNING body').first();
  assert.equal(written.body.length, 262144);
  assert.equal(statements, 1);
  assert.equal(attempts.get(2), 2);
  assert.equal(released, 1);
  const row = await db.prepare('SELECT count(*) AS n, body FROM data').first();
  assert.equal(row.n, 1);
  assert.equal(row.body, written.body);
  assert.equal(released, 2);
  const parts = [...attempts];
  assert.equal((await db.prepare('SELECT 1 AS n').first()).n, 1);
  assert.deepEqual([...attempts], parts);
  corrupt = true;
  await assert.rejects(db.prepare('SELECT body FROM data').first(), /checksum/);
  assert.equal(released, 2);
  assert.equal((await realFetch('http://127.0.0.1:' + port + '/_tracker-db/parts', {method:'POST'})).status, 403);
});
