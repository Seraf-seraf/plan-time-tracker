// SQLite transport for the local nginx upstream. The Worker owns the migration list.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { backup, constants as C, DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';

const PART_BYTES = 16 * 1024;
const CACHE_BYTES = 32 * 1024 * 1024;
const CACHE_TTL_MS = 120_000;
const MAX_RESULTS = 512;
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const BUSY_TIMEOUT_MS = 5_000;
const MIN_SECRET_LENGTH = 32;
const LEDGER = 'tracker_db_release_migrations';
const token = process.env.DB_TOKEN;
const signingKey = process.env.DB_MIGRATION_KEY || token;
if (!token || token.length < MIN_SECRET_LENGTH || signingKey.length < MIN_SECRET_LENGTH) {
  throw new Error('Invalid SQLite credentials');
}
if (typeof DatabaseSync.prototype.setAuthorizer !== 'function') throw new Error('Update Node.js for SQLite authorization');
process.umask(0o077);
const file = realpathSync(process.env.DB_FILE);
const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
db.prepare("SELECT value FROM json_each('[]')").all();

const sha256 = value => createHash('sha256').update(value).digest('hex');
function equal(left, right) {
  if (typeof left !== 'string') return false;
  const bytes = Buffer.from(left);
  const expected = Buffer.from(right);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

class HttpError extends Error {
  constructor(status) {
    super();
    this.status = status;
  }
}

const parts = new Map();
let used = 0;
function release(id) {
  const entry = parts.get(id);
  if (entry) {
    used -= entry.bytes.length;
    parts.delete(id);
  }
}
function expire() {
  for (const [id, entry] of parts) {
    if (entry.expires > Date.now()) break;
    release(id);
  }
}
setInterval(expire, CACHE_TTL_MS).unref();

function pack(body) {
  const bytes = gzipSync(body, { level: 1 });
  expire();
  if (parts.size >= MAX_RESULTS || bytes.length > CACHE_BYTES - used) throw new HttpError(503);
  const id = randomBytes(24).toString('hex');
  parts.set(id, { bytes, expires: Date.now() + CACHE_TTL_MS });
  used += bytes.length;
  return { id, bytes: bytes.length, sha256: sha256(bytes), releasable: true };
}

const allowed = new Set([C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_INSERT, C.SQLITE_UPDATE,
  C.SQLITE_DELETE, C.SQLITE_RECURSIVE, C.SQLITE_FUNCTION]);
const forbidden = new Set([C.SQLITE_TRANSACTION, C.SQLITE_SAVEPOINT, C.SQLITE_PRAGMA,
  C.SQLITE_ATTACH, C.SQLITE_DETACH, C.SQLITE_CREATE_VTABLE, C.SQLITE_DROP_VTABLE]);
function authorize(action, table, column) {
  if (table?.toLowerCase() === LEDGER && action !== C.SQLITE_READ) return C.SQLITE_DENY;
  if (action === C.SQLITE_FUNCTION && ['load_extension', 'readfile', 'writefile'].includes(column?.toLowerCase())) {
    return C.SQLITE_DENY;
  }
  return allowed.has(action) ? C.SQLITE_OK : C.SQLITE_DENY;
}
function authorizeMigration(action, table, column) {
  if (forbidden.has(action) || table?.toLowerCase() === LEDGER) return C.SQLITE_DENY;
  return action === C.SQLITE_FUNCTION ? authorize(action, table, column) : C.SQLITE_OK;
}

function execute({ mode, statements }, allowParts) {
  if (!['first', 'all', 'run', 'batch'].includes(mode) || !Array.isArray(statements)
      || (mode !== 'batch' && statements.length !== 1)) throw new HttpError(400);
  const changes = db.prepare('SELECT total_changes() AS total, changes() AS n, last_insert_rowid() AS id');
  let transfer;
  db.exec(mode === 'run' || mode === 'batch' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    db.setAuthorizer(authorize);
    const results = statements.map(item => {
      if (typeof item?.sql !== 'string' || !Array.isArray(item.args)) throw new HttpError(400);
      const before = changes.get().total;
      const statement = db.prepare(item.sql);
      const rows = statement.all(...item.args.map(arg => typeof arg === 'boolean' ? Number(arg) : arg));
      const { total, n, id } = changes.get();
      return { success: true, results: mode === 'first' ? rows.slice(0, 1) : rows,
        meta: { changes: total === before ? 0 : n, last_row_id: id } };
    });
    db.setAuthorizer(null);
    let body = Buffer.from(JSON.stringify({ results }));
    if (allowParts && body.length > PART_BYTES) {
      transfer = pack(body);
      body = Buffer.from(JSON.stringify({ transfer }));
    }
    db.exec('COMMIT');
    return body;
  } catch (error) {
    db.setAuthorizer(null);
    if (db.isTransaction) db.exec('ROLLBACK');
    if (transfer) release(transfer.id);
    throw error;
  }
}

function schema() {
  const objects = db.prepare('SELECT name FROM sqlite_master ORDER BY name').all().map(row => row.name);
  const ledger = objects.includes(LEDGER)
    ? db.prepare('SELECT name,digest FROM tracker_db_release_migrations ORDER BY name').all() : [];
  const version = sha256(JSON.stringify([db.prepare('PRAGMA schema_version').get(), ledger]));
  return { objects, ledger, version };
}

function checkIntegrity(connection) {
  const rows = connection.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('Integrity check failed');
}

async function snapshot(revision) {
  const destination = file + '.' + randomBytes(8).toString('hex') + '.before-' + revision + '-' + Date.now() + '.sqlite3';
  const temporary = destination + '.tmp';
  // A separate reader includes committed WAL pages while the writer holds BEGIN IMMEDIATE.
  const source = new DatabaseSync(file, { readOnly: true });
  try {
    await backup(source, temporary);
    chmodSync(temporary, 0o600);
    const copy = new DatabaseSync(temporary);
    try {
      copy.exec('PRAGMA journal_mode=DELETE');
      checkIntegrity(copy);
    } finally { copy.close(); }
    renameSync(temporary, destination);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* No backup file was created. */ }
    throw error;
  } finally { source.close(); }
}

function parse(text) {
  try { return JSON.parse(text); } catch { throw new HttpError(400); }
}

async function migrate(request) {
  const { manifest, signature } = request;
  if (Object.keys(request).length !== 3 || typeof manifest !== 'string') throw new HttpError(400);
  const expected = createHmac('sha256', signingKey).update('tracker-release-v1\n' + manifest).digest('hex');
  if (!equal(signature, expected)) throw new HttpError(403);
  const { version, migrations } = parse(manifest) ?? {};
  if (!Array.isArray(migrations) || migrations.length === 0) throw new HttpError(400);
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = schema();
    if (version !== current.version) throw new HttpError(409);
    let previous = current.ledger.at(-1)?.name;
    for (const item of migrations) {
      if (!item || !/^\d{4}_[a-z0-9_]+\.sql$/.test(item.name) || !/^[a-f0-9]{64}$/.test(item.digest)
          || (previous && Number(item.name.slice(0, 4)) !== Number(previous.slice(0, 4)) + 1)
          || (item.sql !== null && (typeof item.sql !== 'string' || !item.sql.trim() || sha256(item.sql) !== item.digest))) {
        throw new HttpError(400);
      }
      previous = item.name;
    }
    await snapshot(previous.slice(0, 4));
    db.exec('CREATE TABLE IF NOT EXISTS tracker_db_release_migrations(name TEXT PRIMARY KEY,digest TEXT NOT NULL)');
    for (const { name, sql, digest } of migrations) {
      if (sql !== null) {
        db.setAuthorizer(authorizeMigration);
        try { db.exec(sql); } finally { db.setAuthorizer(null); }
      }
      db.prepare('INSERT INTO tracker_db_release_migrations VALUES(?,?)').run(name, digest);
    }
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Foreign key check failed');
    checkIntegrity(db);
    db.exec('COMMIT');
    console.log('Installed SQLite migrations:', migrations.length);
    return { installed: previous };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const safeErrors = ['ATLM_CLIENT_RETIRED', 'ASSESSMENT_SCHEMA_RETIRED', 'WORK_INTERVAL_OVERLAP',
  'ASSESSMENT_CONTEXT_CHANGED', 'ASSESSMENT_REQUIRED', 'CHECK constraint failed'];
function reply(res, status, value = {}, headers = {}) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Content-Length': bytes.length, ...headers });
  res.end(bytes);
}

function servePart(res, { id, index, release: remove }) {
  if (typeof id !== 'string') throw new HttpError(400);
  if (remove === true) {
    release(id);
    return reply(res, 204, Buffer.alloc(0));
  }
  const entry = parts.get(id);
  if (!entry || entry.expires <= Date.now()) throw new HttpError(410);
  const start = index * PART_BYTES;
  if (!Number.isSafeInteger(index) || index < 0 || start >= entry.bytes.length) throw new HttpError(400);
  reply(res, 200, entry.bytes.subarray(start, start + PART_BYTES),
    { 'Content-Type': 'application/octet-stream', 'X-Part-Index': String(index) });
}

let writer;
const server = createServer(async (req, res) => {
  const isPart = req.url === '/_tracker-db/parts';
  if (req.method !== 'POST' || (!isPart && req.url !== '/_tracker-db/')) return reply(res, 404);
  if (!equal(req.headers.authorization, 'Bearer ' + token)) return reply(res, 403);
  let mode;
  try {
    const limit = isPart ? 1024 : MAX_REQUEST_BYTES;
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > limit) throw new HttpError(413);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object') throw new HttpError(400);
    if (isPart) return servePart(res, body);
    mode = body.mode;
    // All operations are synchronous except the backup inside a migration.
    while (writer) await writer;
    if (mode === 'schema') return reply(res, 200, schema());
    if (mode === 'migrate') {
      const result = migrate(body);
      writer = result.then(() => {}, () => {}).finally(() => { writer = undefined; });
      return reply(res, 200, await result);
    }
    return reply(res, 200, execute(body, req.headers['x-result-parts'] === '1'));
  } catch (error) {
    if (error instanceof HttpError) return reply(res, error.status);
    console.error('SQLite request failed', error.code ?? error.name);
    if (mode === 'migrate' || mode === 'schema') return reply(res, 500);
    const code = safeErrors.find(text => error.message.includes(text)) ?? 'SQLITE_ERROR';
    return reply(res, 200, { error: code });
  }
});
server.listen(Number(process.env.DB_PORT || 18643), '127.0.0.1', () => {
  console.log('tracker SQLite ready on port', server.address().port);
});
