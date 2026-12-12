import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {context,migrations,ok,PLAN} from './fixtures/tracker-db.mjs';
import {createWorker} from '../worker/index.js';

const packageScript=fileURLToPath(new URL('../scripts/package-db-release.py',import.meta.url));
test('one packaged release backs up the old WAL, migrates before HTTP readiness, and serves the same rows',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'atlm-step-release-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,'tracker-db.pyz'),file=join(dir,'tracker.sqlite3');
  const packaged=spawnSync('python3',[packageScript,archive],{encoding:'utf8'});
  assert.equal(packaged.status,0,packaged.stderr);
  const c=context(migrations.indexOf('0032_atlm_step_dataset.sql'),{databasePath:file});
  t.after(()=>c.close());c.db.sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  await ok(c,'CreatePlan',{planId:PLAN,title:'Before 0034',planCreatedAt:{precision:'dateOnly',on:'2026-01-01',timeZone:'UTC'}});
  const env={...process.env,DB_FILE:file,DB_PORT:'0',DB_TOKEN:'isolated-release-verification-token-123'};
  const service=spawn('python3',[archive],{env,stdio:['ignore','pipe','pipe']});
  const exit=once(service,'exit');
  t.after(async()=>{if(service.exitCode===null && !service.killed)service.kill();await exit;});
  let port;const lines=createInterface({input:service.stdout});
  for await(const line of lines){const match=line.match(/ready on port (\d+)/);if(match){port=match[1];break;}}
  assert.ok(port,'packaged service must open its socket after the migration');
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(request,options)=>{
    const endpoint=new URL(request);assert.equal(endpoint.origin,'https://release-fixture.invalid');
    return localFetch('http://127.0.0.1:'+port+endpoint.pathname,options);
  });
  const dbEnv={DB_DRIVER:'remote-sqlite',DB_URL:'https://release-fixture.invalid/_tracker-db/',DB_TOKEN:env.DB_TOKEN};
  const worker=createWorker(c.now);
  async function get(route){
    const res=await worker.fetch(new Request('http://localhost'+route,{headers:{'oai-authenticated-user-id':'source-evidence-owner'}}),dbEnv);
    assert.equal(res.status,200);return res.json();
  }
  assert.equal((await get('/api/tracker/capabilities')).assessments.atlm.stepSchemaStatus,'READY');
  assert.equal((await get('/api/plans/'+PLAN)).plan.title,'Before 0034');
  const backups=(await readdir(dir)).filter(n=>n.includes('.before-0035-'));
  assert.equal(backups.length,1);
  const backup=new DatabaseSync(join(dir,backups[0]),{readOnly:true});
  assert.equal(backup.prepare('SELECT title FROM plans WHERE plan_id=?').get(PLAN).title,'Before 0034');
  assert.equal(backup.prepare("SELECT count(*) n FROM sqlite_master WHERE name='atlm_step_starts'").get().n,0);
  backup.close();
  assert.equal(c.db.sqlite.prepare('SELECT count(*) n FROM tracker_db_release_migrations').get().n,4);
  const repeated=spawnSync('python3',[archive,'--migrate-only'],{env,encoding:'utf8'});
  assert.equal(repeated.status,0,repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout),{schema:'0035',applied:[],backup:null});
  assert.equal((await readdir(dir)).filter(n=>n.includes('.before-0035-')).length,1);
});

test('migration errors roll back the entire release and preserve the original database',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'atlm-step-release-failure-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,'tracker-db.pyz'),file=join(dir,'tracker.sqlite3');
  assert.equal(spawnSync('python3',[packageScript,archive]).status,0);
  const c=context(migrations.indexOf('0032_atlm_step_dataset.sql'),{databasePath:file});t.after(()=>c.close());
  // Inject a late failure into a copy of the test artifact, after 0032 has executed.
  const broken=join(dir,'fixture-broken.pyz');
  const inject=spawnSync('python3',['-c',[
    'import sys,zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as src,zipfile.ZipFile(sys.argv[2],"w") as dst:',
    ' for item in src.infolist():',
    '  data=src.read(item)',
    '  if item.filename.endswith("0033_atlm_step_models.sql"):data+=b"SELECT missing_fixture_column FROM plans;\\n"',
    '  dst.writestr(item,data)',
  ].join('\n'),archive,broken],{encoding:'utf8'});
  assert.equal(inject.status,0,inject.stderr);
  const res=spawnSync('python3',[broken,'--migrate-only'],{env:{...process.env,DB_FILE:file},encoding:'utf8'});
  assert.notEqual(res.status,0);assert.match(res.stderr,/missing_fixture_column/);
  assert.equal((await readdir(dir)).filter(n=>n.includes('.before-0035-')).length,1);
  assert.equal(c.db.sqlite.prepare("SELECT count(*) n FROM sqlite_master WHERE name='atlm_step_snapshots'").get().n,0);
  assert.equal(c.db.sqlite.prepare("SELECT count(*) n FROM sqlite_master WHERE name='atlm_step_starts'").get().n,0);
  assert.equal(c.db.sqlite.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});
