import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createWorker, executeCommand } from "../../worker/index.js";
export const OWNER = "source-evidence-owner", PLAN = "11111111-1111-4111-8111-111111111111";
export const DIGEST_A = "sha256:" + "a".repeat(64), DIGEST_B = "sha256:" + "b".repeat(64);
export const source = (digest = DIGEST_A) => ({ kind: "SOURCE_SNAPSHOT", formatVersion: 2, digest });
const directory = new URL("../../drizzle/", import.meta.url);
export const migrations = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
export const migration = name => readFileSync(new URL(name, directory), "utf8");
class Statement {
  constructor(db, sql, args = []) { Object.assign(this, { db, sql, args }); }
  bind(...args) { return new Statement(this.db, this.sql, args); }
  async run() { return { meta: { changes: Number(this.db.sqlite.prepare(this.sql).run(...this.args).changes) } }; }
  async first() { return this.db.sqlite.prepare(this.sql).get(...this.args) || null; }
  async all() { return { results: this.db.sqlite.prepare(this.sql).all(...this.args) }; }
}
// Build historical PLAN fixtures using the last schema that accepted whole-plan annotations.
export const planSchemaEnd = migrations.indexOf('0032_atlm_step_dataset.sql');
export function legacyPlanContext(until = planSchemaEnd, options) {
  return context(until, options);
}
export function upgradeToSteps(c) {
  for (const name of migrations.slice(planSchemaEnd)) c.db.sqlite.exec(migration(name));
}
export function context(until = migrations.length, { databasePath = ":memory:" } = {}) {
  const sqlite = new DatabaseSync(databasePath);
  sqlite.exec("PRAGMA foreign_keys=ON");
  for (const name of migrations.slice(0, until)) {
    sqlite.exec("BEGIN");
    try { sqlite.exec(migration(name)); sqlite.exec("COMMIT"); }
    catch (error) { sqlite.exec("ROLLBACK"); sqlite.close(); throw error; }
  }
  const db = { sqlite, prepare(sql) { return new Statement(this, sql); }, async batch(statements) {
    sqlite.exec("SAVEPOINT d1_batch");
    try {
      const result = statements.map(item => {
        if (!(item instanceof Statement) || item.db !== this) throw new Error("batch statement belongs to another database");
        const statement = sqlite.prepare(item.sql);
        if (statement.columns().length) return { results: statement.all(...item.args), success: true, meta: {} };
        const applied = statement.run(...item.args);
        return { results: [], success: true, meta: { changes: Number(applied.changes), last_row_id: Number(applied.lastInsertRowid) } };
      });
      sqlite.exec("RELEASE d1_batch");
      return result;
    } catch (error) { sqlite.exec("ROLLBACK TO d1_batch; RELEASE d1_batch"); throw error; }
  } };
  let now = 1800000000000;
  const worker = createWorker(() => now);
  return { db, worker, now: () => now, advance: ms => { now += ms; }, close: () => sqlite.close() };
}
export async function call(c, path, body, owner = OWNER, method = body === undefined ? "GET" : "POST") {
  const response = await c.worker.fetch(new Request("http://localhost" + path, {
    method, headers: { "content-type": "application/json", ...(owner ? { "oai-authenticated-user-id": owner } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), { DB: c.db });
  return { status: response.status, value: await response.json() };
}
export function envelope(commandType, payload, expectedVersion, commandId = crypto.randomUUID()) {
  return { schemaVersion: 1, commandId, commandType, payload, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
}
export const command = (c, type, payload, version, id, owner) => call(c, "/api/commands", envelope(type, payload, version, id), owner);
export async function ok(c, type, payload, version) {
  const response = await command(c, type, payload, version);
  assert.equal(response.status, 200, JSON.stringify(response.value));
  return response.value.result;
}
export async function mcp(c, name, args = {}, owner) {
  return call(c, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, owner);
}
export async function running(c, requiredChecks = ["unit"], planId = PLAN) {
  await ok(c, "CreatePlan", { planId, title: "Source evidence", planText:"# Source evidence\n\n## Этап 1. Verify source\nChecked source", planCreatedAt: { precision: "dateOnly", on: "2026-10-01", timeZone: "UTC" } });
  const stepId = c.db.sqlite.prepare("SELECT step_id FROM plan_steps WHERE plan_id=?").get(planId).step_id;
  await assessForStart(c, planId);
  await ok(c, "StartPlan", { planId }, 0);
  await ok(c, "SetStepStatus", {stepId,status:"RUNNING"}, 1);
  return {stepId};
}
export async function result(c, lease, digest = DIGEST_A, version = 2) {
  return ok(c, "SetStepStatus", { stepId:lease.stepId,status:"DONE" }, version);
}
export const check = (stepId, status = "PASSED", digest = DIGEST_A, revision = 1, key = "unit") => ({ stepId, resultRevision: revision, checkKey: key, status, testedSnapshotDigest: digest, ...(status === "NOT_RUN" ? {} : { exitCode: status === "PASSED" ? 0 : 1 }) });
export const execution = async c => (await call(c, "/api/tracker/plans/" + PLAN + "/execution")).value;
export function rows(c) {
  const names = c.db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  return Object.fromEntries(names.map(name => [name, c.db.sqlite.prepare('SELECT * FROM "' + name + '"').all().map(row => JSON.stringify(row)).sort()]));
}
export const internalCommand = (c, type, payload, version, id) => executeCommand(c.db, { ownerId: OWNER }, envelope(type, payload, version, id), "ui", c.now());

export function taskV4() {
  return {
    schemaVersion: "agent-task-v4",
    workUnits: [{ id: "feature", kind: "MODIFY", description: "Update behavior", evidence: "Requirement" }],
    doneBoundary: "LOCAL_VERIFIED", reuseLevel: 2,
    components: [], contracts: [], systemBoundaries: [], migrationEntities: [], dataVolumeBand: "NONE",
    requirementsUncertainty: 0, solutionUncertainty: 1, diagnosisState: "NOT_APPLICABLE",
    learningTargets: [], scopeChangeRisk: 0, verificationKinds: ["UNIT"],
    verificationScenarios: [{ id: "check", description: "Check behavior", evidence: "Requirement" }],
    verificationReadiness: "ADAPT", requiredReviewPasses: 0, environmentReadiness: "READY",
    accessReadiness: "AVAILABLE", deploymentTargets: [],
    execution: { mode: "AI_AGENT", modelId: null, reasoningEffort: null, environmentId: "cloud_workspace", plannedParallelAgents: 1, codebaseFamiliarity: "MAPPED" },
    evidence: Object.fromEntries(["systemBoundaries", "learningTargets", "components", "contracts", "migrationEntities", "deploymentTargets", "verificationKinds.UNIT", "doneBoundary", "reuseLevel", "dataVolumeBand", "requirementsUncertainty", "solutionUncertainty", "diagnosisState", "scopeChangeRisk", "verificationReadiness", "requiredReviewPasses", "environmentReadiness", "accessReadiness", "execution.mode", "execution.environmentId", "execution.plannedParallelAgents", "execution.codebaseFamiliarity"].map(key => [key, "Acceptance criteria for local handler change"])),
    unknownReasons: { "execution.modelId": {reason:"Model not disclosed", checkedSource:"Executor metadata"}, "execution.reasoningEffort": {reason:"Effort not disclosed", checkedSource:"Executor metadata"} },
  };
}

export function legacyAtlmTask() {
  return { schemaVersion: "agent-task-v1", profile: { workKind: "MODIFY_MECHANISM", reuseState: "PARTIAL", doneBoundary: "LOCAL_VERIFIED" },
    outcomes: [{ id: "feature", description: "Change existing behavior", evidence: "Synthetic requirement" }], changedContracts: [], verificationKinds: ["UNIT"],
    profileEvidence: { workKind: "Existing behavior changes", reuseState: "Existing mechanism needs modification", doneBoundary: "Local checked result" },
    runtimeContext: { modelId: null, reasoningEffort: null, environmentId: null, plannedParallelAgents: null, provenance: "UNKNOWN" } };
}
export function atlmTask() { return taskV4(); }
export async function atlmAssessment(c, planId = PLAN, task = atlmTask(), overrides = {}, owner = OWNER) {
  const response = await mcp(c, "GetAssessment", { planId }, owner);
  const expectedRequirementsDigest = response.value.result.structuredContent.currentRequirementsDigest;
  return { assessmentId: crypto.randomUUID(), planId, expectedRequirementsDigest, phase: "planning", context: { agentTask: task },
    method: { id: "agent-task-features", version: "4", scale: { schema: "agent-task-v4" } },
    complexity: { status: "UNKNOWN", value: null, rationale: "Descriptive inputs only" }, unknowns: [], assumptions: [], dependencies: [],
    forecast: { status: "UNKNOWN", metric: "PLAN_ACTIVE", lowerMs: null, upperMs: null, confidence: "UNKNOWN", basis: "No model yet", sampleCount: 0 },
    sources: [], approach: { description: "Modify and verify", rationale: "Existing mechanism" }, ...overrides };
}
export async function plannedAtlm(c, planId = PLAN, task = atlmTask()) {
  await ok(c, "CreatePlan", { planId, title: "ATLM synthetic feature", planText:"# ATLM synthetic feature\n\n## Этап 1. Feature\nChecked change", planCreatedAt: { precision: "dateOnly", on: "2027-01-01", timeZone: "UTC" } });
  const step = {stepId:c.db.sqlite.prepare("SELECT step_id FROM plan_steps WHERE plan_id=?").get(planId).step_id};
  const assessment = await atlmAssessment(c, planId, task, {predictionRequest:{method:"ATLM",methodVersion:1}});
  await ok(c, "RecordAssessment", assessment, 0);
  return { step, assessment, planId };
}
export async function completeAtlm(c, planned, elapsed = 1000) {
  await ok(c, "StartPlan", { planId: planned.planId }, 0);
  const lease = {stepId:planned.step.stepId};
  await ok(c, "SetStepStatus", {...lease,status:"RUNNING"}, 1);
  c.advance(elapsed);
  await result(c, lease);
  await ok(c, "FinishPlan", { planId: planned.planId }, 1);
  return lease;
}

export async function assessForStart(c, planId = PLAN, owner = OWNER) {
  const assessment = await atlmAssessment(c, planId, taskV4(), {predictionRequest:{method:"ATLM",methodVersion:1}},owner);
  const saved=await command(c,"RecordAssessment",assessment,0,undefined,owner);
  assert.equal(saved.status,200,JSON.stringify(saved.value));
  return assessment;
}
