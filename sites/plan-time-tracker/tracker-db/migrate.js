import { appError } from '../worker/shared/index.js';

const checked = new WeakMap();
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const BASE_OBJECTS = [
  'estimation_training_snapshots', 'estimation_model_activations', 'atlm_operations_start',
  'atlm_capture_first_start', 'step_work_intervals',
];

export function pendingMigrations(files, schema) {
  const objects = new Set(schema.objects);
  if (!BASE_OBJECTS.every(name => objects.has(name))) throw new Error('Expected tracker schema 0031 or later');
  const pending = [];
  const installed = new Map(schema.ledger.map(row => [row.name, row.digest]));
  for (const { name, sql, digest, legacy } of files) {
    const found = legacy.filter(object => objects.has(object)).length;
    if (found && found !== legacy.length) throw new Error('Partial migration ' + name);
    if (installed.has(name)) {
      if (installed.get(name) !== digest || found !== legacy.length || pending.length) {
        throw new Error('Inconsistent migration ledger at ' + name);
      }
      installed.delete(name);
    } else {
      pending.push({ name, digest, sql: found ? null : sql });
    }
  }
  if (installed.size) throw new Error('Unknown installed migrations');
  return pending;
}

async function sign(secret, manifest) {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const digest = await crypto.subtle.sign('HMAC', key, bytes.encode('tracker-release-v1\n' + manifest));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function migrate(env, endpoint, timeout) {
  const { default: files } = await import('../dist/release/migrations.json', { with: { type: 'json' } });
  const signal = AbortSignal.timeout(timeout);
  async function send(body) {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'manual', signal,
      headers: { authorization: 'Bearer ' + env.DB_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 409 && body.mode === 'migrate') {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('SQLite migration failed: HTTP ' + response.status);
    }
    return response.json();
  }

  // A concurrent Worker may commit between inspection and BEGIN IMMEDIATE.
  for (let attempt = 0; attempt < 2; attempt++) {
    const schema = await send({ mode: 'schema' });
    const migrations = pendingMigrations(files, schema);
    if (!migrations.length) return;
    const manifest = JSON.stringify({ version: schema.version, migrations });
    const signature = await sign(env.DB_MIGRATION_KEY || env.DB_TOKEN, manifest);
    const result = await send({ mode: 'migrate', manifest, signature });
    if (result === null) continue;
    if (result.installed !== migrations.at(-1).name) throw new Error('Invalid SQLite migration result');
    return;
  }
  throw new Error('Concurrent SQLite migrations');
}

export function migrationGate(env, endpoint, timeout) {
  let pending;
  return () => {
    const last = checked.get(env);
    if (last?.url === endpoint.href && Date.now() - last.at < CHECK_INTERVAL_MS) return;
    pending ??= migrate(env, endpoint, timeout)
      .then(() => checked.set(env, { url: endpoint.href, at: Date.now() }))
      .catch(() => {
        throw appError('DB_MIGRATION_FAILED',
          'Не удалось обновить схему SQLite. Проверьте сервис БД и настройки подключения.',
          503, { retryable: true });
      });
    return pending;
  };
}
