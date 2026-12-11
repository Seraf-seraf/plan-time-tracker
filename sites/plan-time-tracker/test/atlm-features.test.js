import test from "node:test";
import assert from "node:assert/strict";
import { legacyPlanContext as context, command, ok, mcp, legacyAtlmTask, taskV4, atlmAssessment, PLAN } from "./fixtures/tracker-db.mjs";

test("v4 normalizer rejects the retired task schema", async () => {
  const { normalizeAgentTask } = await import("../worker/index.js");
  assert.equal(typeof normalizeAgentTask, "function");
  assert.throws(() => normalizeAgentTask(legacyAtlmTask()), error => error.code === "VALIDATION_ERROR");
});

test("ATLM v4 distinguishes confirmed empty facts from missing facts", async () => {
  const { normalizeAgentTask } = await import("../worker/index.js");
  const input = taskV4();
  const original = structuredClone(input);
  const result = normalizeAgentTask(input);
  assert.deepEqual(input, original);
  assert.deepEqual(result.agentTask.components, []);
  assert.deepEqual(result.agentTask.learningTargets, []);
  assert.equal(result.features.reuseLevel, 2);
  assert.equal(result.features.requiredReviewPasses, 0);
  assert.equal(result.features["workUnits.MODIFY"], 1);
  assert.equal(result.features["components.CREATE"], 0);
  assert.equal(result.features["learningTargets.OTHER"], 0);
  assert.equal(result.features["verificationKinds.UNIT"], 1);
  assert.equal(result.features["verificationKinds.UI_E2E"], 0);
  const badDebug = structuredClone(input);
  badDebug.workUnits[0].kind = "DEBUG";
  assert.throws(() => normalizeAgentTask(badDebug), error => error.code === "VALIDATION_ERROR");
  const badMigration = structuredClone(input);
  badMigration.migrationEntities = [{ key: "entity", evidence: "Migration" }];
  assert.throws(() => normalizeAgentTask(badMigration), error => error.code === "VALIDATION_ERROR");
  const duplicates = structuredClone(input);
  duplicates.workUnits.push({ ...duplicates.workUnits[0] });
  assert.equal(normalizeAgentTask(duplicates).features["workUnits.MODIFY"], 1);
  duplicates.workUnits[1].evidence = "Conflicting evidence";
  assert.throws(() => normalizeAgentTask(duplicates), error => error.code === "VALIDATION_ERROR");
  for (const placeholder of ["из задачи", "проверено", "неизвестно", " TODO ", "Evidence", "TBD", "…"]) {
    const task = structuredClone(input); task.evidence.doneBoundary = placeholder;
    assert.throws(() => normalizeAgentTask(task), error => error.details?.readiness === "INCOMPLETE");
  }
  const many = structuredClone(input);
  many.components = Array.from({ length: 101 }, (_, i) => ({ key: `component-${i}`, change: "MODIFY", evidence: "Requirement" }));
  delete many.evidence.components;
  assert.equal(normalizeAgentTask(many).features["components.MODIFY"], 101);
  const knownId = structuredClone(input);
  knownId.execution.modelId = "UNKNOWN";
  knownId.evidence["execution.modelId"] = "Known literal ID";
  delete knownId.unknownReasons["execution.modelId"];
  assert.equal(normalizeAgentTask(knownId).features.modelId, "UNKNOWN");
  const unicode = taskV4(); unicode.evidence.doneBoundary = '😀'.repeat(400);
  assert.equal(normalizeAgentTask(unicode).agentTask.evidence.doneBoundary, unicode.evidence.doneBoundary);
  unicode.evidence.doneBoundary += '😀';
  assert.throws(() => normalizeAgentTask(unicode), error => error.code === "VALIDATION_ERROR");
});

test("v4 preprocessing fits imputation and open categories on the training prefix", async () => {
  const { fitAtlmV4Preprocessor, encodeAtlmV4Features, normalizeAgentTask } = await import("../worker/atlm/model.js");
  const base = normalizeAgentTask(taskV4()).features;
  const prefix = [
    { "components.MODIFY": 0, reuseLevel: 1, modelId: "known" },
    { "components.MODIFY": 3, reuseLevel: 2, modelId: "known" },
    { "components.MODIFY": 1, reuseLevel: 3, modelId: "known" },
    { "components.MODIFY": 1, reuseLevel: 2, modelId: null },
  ].map(row => ({ ...base, ...row }));
  const result = fitAtlmV4Preprocessor(prefix);
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.manifest.imputations.reuseLevel, 2);
  assert.equal(result.manifest.imputations["components.MODIFY"], Math.log1p(1));
  assert.deepEqual(result.manifest.openCategories.modelId, ["known"]);
  const before = encodeAtlmV4Features({ ...prefix[0], modelId: "unseen" }, result.manifest);
  assert.equal(before.status, "AVAILABLE");
  assert.notDeepEqual(before.row, encodeAtlmV4Features({ ...prefix[0], modelId: null }, result.manifest).row);
  const after = fitAtlmV4Preprocessor([...prefix, { ...prefix[0], modelId: "future" }]);
  assert.deepEqual(encodeAtlmV4Features({ ...prefix[0], modelId: "unseen" }, result.manifest), before);
  assert.notDeepEqual(after.manifest, result.manifest);
  assert.ok(result.manifest.droppedColumns.some(column => column.kind === "missing" && column.field === "reuseLevel"));
  const reserved = fitAtlmV4Preprocessor(["OTHER", "OTHER", "OTHER", "UNKNOWN", "UNKNOWN", "UNKNOWN", null].map(modelId => ({ ...base, modelId })));
  assert.deepEqual(reserved.manifest.openCategories.modelId, ["OTHER", "UNKNOWN"]);
  assert.notDeepEqual(encodeAtlmV4Features({ ...base, modelId: "UNKNOWN" }, reserved.manifest).row,
    encodeAtlmV4Features({ ...base, modelId: null }, reserved.manifest).row);
  assert.equal(new Set(reserved.manifest.columns.map(column => column.level)).size, reserved.manifest.columns.length);
  assert.equal(fitAtlmV4Preprocessor([{ modelId: "known" }]).reason, "INVALID_FEATURES");
  assert.equal(encodeAtlmV4Features(base, { formatVersion: 1, fields: Object.keys(base), columns: [{ kind: "category", field: "modelId" }] }).reason, "INVALID_ARTIFACT");
  const reordered = structuredClone(result.manifest);
  [reordered.columns[0], reordered.columns[1]] = [reordered.columns[1], reordered.columns[0]];
  assert.equal(encodeAtlmV4Features(base, reordered).reason, "INVALID_ARTIFACT");
});

test('OLS preserves an observed categorical reference through serialization', async () => {
  const { fitAtlmOls, normalizeAgentTask, predictAtlmOls } = await import('../worker/atlm/model.js');
  const base = normalizeAgentTask(taskV4()).features;
  const makeRows = (levels, field = 'doneBoundary') => Array.from({ length: 10 }, (_, index) => ({
    sampleId: `sample-${index}`, planId: `plan-${index}`, capturedAt: index * 2,
    sourceAvailableAt: index * 2 + 1, features: { ...base, [field]: levels[index % 2] },
    actualMs: index % 2 ? 480000 : 120000,
  }));
  const rows = makeRows(['LOCAL_VERIFIED', 'LOCAL_STAGED']);
  const fit = await fitAtlmOls(rows);
  assert.equal(fit.status, 'AVAILABLE', JSON.stringify(fit));
  assert.equal(fit.artifact.p, 2);
  assert.equal(fit.artifact.rank, 2);
  assert.equal(fit.artifact.preprocessor.olsReferenceLevels.doneBoundary, 'LOCAL_VERIFIED');
  assert.deepEqual(await fitAtlmOls([...rows].reverse()), fit);

  const restored = JSON.parse(JSON.stringify(fit.artifact));
  assert.equal(predictAtlmOls(restored, rows[0].features).pointMs, 120000);
  assert.equal(predictAtlmOls(restored, rows[1].features).pointMs, 480000);
  assert.equal(predictAtlmOls(restored, { ...base, doneBoundary: 'ANALYSIS' }).pointMs, 120000);
  const invalid = structuredClone(restored);
  for (const reference of ['INVALID_LEVEL', 'LOCAL_STAGED']) {
    invalid.preprocessor.olsReferenceLevels.doneBoundary = reference;
    assert.equal(predictAtlmOls(invalid, rows[0].features).reason, 'INVALID_ARTIFACT');
  }

  const withDefault = await fitAtlmOls(makeRows(['ANALYSIS', 'LOCAL_STAGED']));
  assert.equal(withDefault.artifact.p, 2);
  assert.equal(withDefault.artifact.preprocessor.olsReferenceLevels?.doneBoundary, undefined);
  const onlyOne = await fitAtlmOls(makeRows(['LOCAL_STAGED', 'LOCAL_STAGED']));
  assert.equal(onlyOne.artifact.p, 1);
  assert.equal(onlyOne.artifact.preprocessor.olsReferenceLevels.doneBoundary, 'LOCAL_STAGED');

  const openRows = makeRows([null, 'observed-model'], 'modelId');
  const open = await fitAtlmOls(openRows);
  assert.equal(open.artifact.p, 2);
  assert.equal(open.artifact.preprocessor.olsReferenceLevels.modelId, 'UNKNOWN');
  assert.equal(predictAtlmOls(open.artifact, { ...base, modelId: 'new-model' }).pointMs, 120000);
  assert.equal(predictAtlmOls(open.artifact, openRows[1].features).pointMs, 480000);
});

test("v4 OLS and ridge use the full feature manifest and log1p target", async () => {
  const { fitAtlmV4Regression, predictAtlmV4Regression, predictAtlmOls, predictAtlmRidge, fitHybridAtlm, predictHybridAtlm, normalizeAgentTask } = await import("../worker/atlm/model.js");
  const base = normalizeAgentTask(taskV4()).features;
  const rows = [0, 1, 3].map((value, index) => ({
    sampleId: `sample-${index}`, planId: `plan-${index}`, capturedAt: index * 2,
    sourceAvailableAt: index * 2 + 1, features: { ...base, "components.MODIFY": value }, actualMs: value * 60000,
  }));
  const ols = await fitAtlmV4Regression(rows, "OLS");
  assert.equal(ols.status, "AVAILABLE");
  assert.equal(predictAtlmV4Regression(ols.artifact, rows[1].features).pointMs, 60000);
  const expectedFields = Object.keys(base).sort();
  for (const field of ["writeRatio", "writeCount", "work.MODIFY", "role.SDK", "learningTargets.TOOLING", "idempotency.EXISTING", "recovery.IMPLEMENT"])
    assert.ok(expectedFields.includes(field), field);
  assert.deepEqual(ols.artifact.preprocessor.fields, expectedFields);
  const represented = new Set([...ols.artifact.preprocessor.columns, ...ols.artifact.preprocessor.droppedColumns].map(column => column.field));
  for (const field of expectedFields) assert.ok(represented.has(field), field);
  const ridge = await fitAtlmV4Regression(rows, "RIDGE");
  assert.equal(ridge.status, "AVAILABLE");
  assert.equal(predictAtlmV4Regression(ridge.artifact, rows[0].features).status, "AVAILABLE");
  const logs = [0, Math.log(2), Math.log(4)], mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const variance = logs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / logs.length;
  const expected = Math.round(Math.expm1(mean + variance / (variance + 1) * (logs[1] - mean)) * 60000);
  assert.equal(predictAtlmV4Regression(ridge.artifact, rows[1].features).pointMs, expected);
  assert.equal((await fitAtlmV4Regression([{ ...rows[0], features: { modelId: "partial" } }], "RIDGE")).reason, "INVALID_FEATURES");
  const corrupt = structuredClone(ridge.artifact);
  corrupt.preprocessor.imputations["components.MODIFY"] = -1;
  assert.equal(predictAtlmV4Regression(corrupt, rows[0].features).reason, "INVALID_ARTIFACT");
  const hybrid = await fitHybridAtlm(rows);
  assert.equal(hybrid.status, "AVAILABLE", JSON.stringify(hybrid));
  assert.equal(predictHybridAtlm(hybrid.artifact, rows[1].features).status, "AVAILABLE");
  assert.equal(predictAtlmOls(ridge.artifact, rows[1].features).reason, "INVALID_ARTIFACT");
  assert.equal(predictAtlmRidge(ols.artifact, rows[1].features).reason, "INVALID_ARTIFACT");
  const swapped = structuredClone(hybrid.artifact);
  swapped.candidates.ridge.artifact = swapped.candidates.ols.artifact;
  assert.equal(predictHybridAtlm(swapped, rows[1].features).reason, "INVALID_ARTIFACT");
});

test("MCP accepts a v4 task for a planned assessment", async () => {
  const c = context();
  try {
    await ok(c, "CreatePlan", { planId: PLAN, title: "ATLM v4", planText: "# ATLM v4\n\n## Этап 1. Проверка\nИзменение", planCreatedAt: { precision: "dateOnly", on: "2027-01-01", timeZone: "UTC" } });
    const response = await command(c, "RecordAssessment", await atlmAssessment(c, PLAN, taskV4(), { predictionRequest: { method: "ATLM", methodVersion: 1 } }), 0);
    assert.equal(response.status, 200, JSON.stringify(response.value));
    const old = await command(c, "RecordAssessment", await atlmAssessment(c, PLAN, legacyAtlmTask()), 0);
    assert.equal(old.status, 400);
    const digest = (await mcp(c, "GetAssessment", { planId: PLAN })).value.result.structuredContent.currentRequirementsDigest;
    const estimate = await mcp(c, "EstimatePlanTime", { planId: PLAN, expectedRequirementsDigest: digest, agentTask: taskV4() });
    assert.equal(estimate.value.result.isError, undefined, JSON.stringify(estimate.value));
    const incomplete = taskV4(); incomplete.workUnits = null; incomplete.unknownReasons.workUnits = "Results not specified";
    const missing = await mcp(c, "EstimatePlanTime", { planId: PLAN, expectedRequirementsDigest: digest, agentTask: incomplete });
    assert.equal(missing.value.result.isError, true);
  } finally { c.close(); }
});

test("v4 assessment stores normalized facts and keeps receipt identity", async () => {
  const c = context();
  try {
    await ok(c, "CreatePlan", { planId: PLAN, title: "ATLM v4", planText: "# ATLM v4\n\n## Этап 1. Проверка\nИзменение", planCreatedAt: { precision: "dateOnly", on: "2027-01-01", timeZone: "UTC" } });
    const task = taskV4();
    task.workUnits.push({ ...task.workUnits[0] });
    const assessment = await atlmAssessment(c, PLAN, task);
    const commandId = crypto.randomUUID();
    const first = await command(c, "RecordAssessment", assessment, 0, commandId);
    const retry = await command(c, "RecordAssessment", assessment, 0, commandId);
    assert.equal(first.status, 200); assert.equal(retry.value.replayed, true);
    const read = (await mcp(c, "GetAssessment", { planId: PLAN, assessmentId: assessment.assessmentId })).value.result.structuredContent;
    assert.equal(read.assessment.context.agentTask.workUnits.length, 1);
    const invalid = taskV4(); invalid.count = 42;
    assert.equal((await command(c, "RecordAssessment", await atlmAssessment(c, PLAN, invalid), 0)).status, 400);
    assert.equal(c.db.sqlite.prepare("SELECT first_started_at FROM plans WHERE plan_id=?").get(PLAN).first_started_at, null);
  } finally { c.close(); }
});

test("v4 environmentId is a closed enum and missing is explicit", async () => {
  const { normalizeAgentTask } = await import("../worker/index.js");
  for (const value of ["local", "cloud_workspace"]) {
    const task = taskV4(); task.execution.environmentId = value;
    assert.equal(normalizeAgentTask(task).agentTask.execution.environmentId, value);
  }
  for (const value of [null, "UNKNOWN", "local workspace", " local ", "", { name: "local" }]) {
    const task = taskV4(); task.execution.environmentId = value;
    assert.throws(() => normalizeAgentTask(task), error => error.code === "VALIDATION_ERROR");
  }
});

test("v4 schema requires bounded operations and independent learning targets", async () => {
  const { AGENT_TASK_SCHEMA: schema } = await import("../worker/index.js");
  const { goldenCases, exceptionalCases } = await import("./fixtures/atlm-v4-golden.mjs");
  assert.ok(goldenCases.length + exceptionalCases.length >= 20);
  assert.deepEqual(schema.properties.schemaVersion.enum, ["agent-task-v4"]);
  assert.deepEqual(schema.required.slice().sort(), Object.keys(schema.properties).sort());
  const operation = schema.properties.systemBoundaries.items.properties.operations.items;
  assert.deepEqual(operation.required.slice().sort(), Object.keys(operation.properties).sort());
  assert.deepEqual(operation.properties.action.enum, ["READ","WRITE"]);
  assert.equal(operation.additionalProperties, false);
  assert.equal(schema.properties.learningTargets.type, "array");
});

test("canonical operation features distinguish volume, mix and ownership", async () => {
  const { goldenCases, goldenBoundary, exceptionalCases } = await import("./fixtures/atlm-v4-golden.mjs");
  const { normalizeAgentTask } = await import("../worker/index.js");
  function input(row) {
    const task = taskV4();
    task.systemBoundaries = goldenBoundary(row);
    if (task.systemBoundaries.length) delete task.evidence.systemBoundaries;
    return task;
  }
  for (const row of goldenCases) {
    const task = input(row);
    const normalized = normalizeAgentTask(task);
    const [, , control, , reads, writes] = row;
    assert.deepEqual([normalized.features.readCount, normalized.features.writeCount, normalized.features.foreignWriteCount],
      [reads, writes, control === "FOREIGN" ? writes : 0], row[0]);
    assert.equal(normalized.features.writeRatio, writes / (reads + writes || 1));
    task.systemBoundaries[0]?.operations.reverse();
    assert.deepEqual(normalizeAgentTask(task), normalized);
  }
  for (const [requirement, mutate, expected] of exceptionalCases) {
    const task = input(goldenCases[0]);
    mutate(task, task.systemBoundaries[0].operations[0]);
    if (expected === "READY") assert.equal(normalizeAgentTask(task).features.operationCount, 10);
    else assert.throws(() => normalizeAgentTask(task), err => err.details?.readiness === expected, requirement);
  }
});

test("diagnostics keep unrecognized evidence keys out of field paths", async () => {
  const {normalizeAgentTask} = await import("../worker/index.js");
  const task = taskV4();
  const unknownKey = "untrusted\nfield";
  task.unknownReasons[unknownKey] = {};
  assert.throws(() => normalizeAgentTask(task), error =>
    error.code === "VALIDATION_ERROR" && error.details?.path === "agentTask.unknownReasons");
});
