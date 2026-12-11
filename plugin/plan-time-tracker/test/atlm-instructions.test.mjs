import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import {
  mergeAtlmTeacherAnnotations, parseAtlmTeacherRecipe,
} from '../../../sites/plan-time-tracker/worker/atlm/teacher-dataset.js';
import { call, context, mcp, ok, PLAN, taskV4 } from '../../../sites/plan-time-tracker/test/fixtures/tracker-db.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const features = read('../skills/assess-task/references/features.md');
const assessmentExamples = read('../skills/assess-task/references/examples.md');
const assess = read('../skills/assess-task/SKILL.md');
const track = read('../skills/track-plan/SKILL.md');
const train = read('../skills/train-model/SKILL.md');
const execution = read('../skills/track-plan/references/execution.md');
const blockedStep = read('../skills/track-plan/references/blocked-step.md');
const dataset = read('../skills/train-model/references/dataset.md');
const transfer = read('../skills/train-model/references/transfer.md');
const training = read('../skills/train-model/references/training.md');
const registryGuide = read('../skills/train-model/references/registry.md');
const embedded = '../../../sites/plan-time-tracker/skill/plan-time-tracker/';
const catalog = read('../../../docs/mcp-naming-review.md');

async function invoke(c, name, args = {}) {
  const response = await mcp(c, name, args);
  assert.equal(response.status, 200);
  assert.equal(response.value.result?.isError, undefined, JSON.stringify(response.value));
  return response.value.result.structuredContent;
}

test('the standalone and packaged tracker skills describe the same workflow', () => {
  assert.equal(read(embedded + 'SKILL.md'), track.replace('name: track-plan\n', 'name: plan-time-tracker\n'));
  const references = new URL('../skills/track-plan/references/', import.meta.url);
  const names = readdirSync(references).sort();
  assert.deepEqual(readdirSync(new URL(embedded + 'references/', import.meta.url)).sort(), names);
  for (const name of names) {
    assert.equal(read(embedded + 'references/' + name), readFileSync(new URL(name, references), 'utf8'), name);
  }
});

test('the tracker skill pauses when its confirmed BLOCKED command stops the whole plan', () => {
  const section = blockedStep;
  assert.ok(section, 'the BLOCKED workflow must have explicit instructions');
  assert.match(section, /SetStepStatus[^\n]+BLOCKED[^\n]+верси[а-я]+ этапа/u);
  assert.match(section, /`GetCommandResult` с тем же `commandId` или повторите исходный запрос без изменений/u);
  assert.match(section, /`result` квитанции со статусом `FINAL`[^\n]+`planId`, `stepId` и `status:'BLOCKED'`/u);
  assert.match(section, /После подтверждения вызовите `GetPlanProgress` для того же плана/u);
  assert.match(section, /есть работа, которую можно продолжить, оставьте `RUNNING`/u);
  assert.match(section, /ваша блокировка остановила весь план[^\n]+BLOCKED[^\n]+на подтверждённой версии[^\n]+RUNNING[^\n]+PausePlan[^\n]+новым UUID[^\n]+payload:\{planId,reason\}/u);
  assert.match(section, /VERSION_CONFLICT[^\n]+заново проверьте условия шага 3[^\n]+новым UUID/u);
  assert.match(section, /При отказе сообщите фактические статусы и причину/u);
  assert.deepEqual([...execution.matchAll(/^- ([A-Z_]+) —/gmu)].map((match) => match[1]),
    ['PENDING', 'RUNNING', 'BLOCKED', 'DONE']);
});

test('the MCP reference matches the public tool inventory and the advertised task schema', async () => {
  const c = context();
  try {
    const tracker = await invoke(c, 'GetTrackerInfo');
    const capability = tracker.assessments.atlm;
    assert.deepEqual(tracker.planDocuments.statuses, ['PENDING', 'RUNNING', 'BLOCKED', 'DONE']);
    const response = await call(c, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listing = response.value.result.tools;
    const statusSchema = listing.find((tool) => tool.name === 'SetStepStatus').inputSchema.properties.payload.properties.status;
    assert.deepEqual(statusSchema.enum, tracker.planDocuments.statuses);
    const documentedNames = catalog
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .flatMap((line) => [...line.split('|')[1].matchAll(/`([^`]+)`/g)].map((match) => match[1]));
    assert.deepEqual(documentedNames.sort(), listing.map((tool) => tool.name).sort());
    for (const tool of listing) {
      assert.ok(tool.description?.trim(), tool.name);
    }

    const estimate = listing.find((tool) => tool.name === capability.calculateTool);
    const save = listing.find((tool) => tool.name === 'SaveTaskAssessment');
    const props = capability.agentTaskSchema.properties;
    assert.deepEqual(estimate.inputSchema.properties.agentTask, capability.agentTaskSchema);
    assert.deepEqual(
      save.inputSchema.properties.payload.properties.context.properties.agentTask,
      capability.agentTaskSchema,
    );
    assert.deepEqual(props.schemaVersion.enum, [capability.inputSchemaVersion]);
    for (const field of capability.agentTaskSchema.required) {
      assert.ok(features.includes('`' + field + '`'), field);
    }
    assert.deepEqual(props.execution.properties.environmentId.enum, ['local', 'cloud_workspace']);
    const operations = props.systemBoundaries.items.properties.operations;
    const fields = operations.items.properties;
    assert.deepEqual(fields.action.enum, ['READ', 'WRITE']);
    assert.match(operations.description, /проверяем/u);
    for (const field of ['action', 'work', 'evidence', 'verificationScenarioIds']) {
      assert.ok(fields[field].description?.trim(), field);
    }
    const savedEstimate = listing.find((tool) => tool.name === 'GetSavedEstimate');
    assert.match(savedEstimate.description, /assessmentReadiness\.operations/u);
  } finally {
    c.close();
  }
});

test('training skill uses the discovered revision tools and keeps assessment independent', async () => {
  const c = context();
  try {
    const info = await invoke(c, 'GetTrackerInfo');
    const plugin = JSON.parse(read('../plugin.json'));
    assert.equal(info.version, plugin.version);
    const { registry } = info.assessments.atlm;
    assert.equal(registry.schemaVersion, 1);
    assert.equal(registry.trainingExecution, 'LOCAL');
    assert.equal(registry.activation, 'EXPLICIT');
    const { featureSchemaPath, featureSource } = registry.teacherDataset;
    assert.equal(featureSchemaPath.split('.').reduce((value, key) => value[key], info), info.assessments.atlm.agentTaskSchema);
    for (const key of ['featureSchemaPath', 'featureSource', 'featurePolicies', 'whenUnconfirmed.value',
      'whenUnconfirmed.evidencePath', featureSource + '.unknownReasons']) {
      assert.ok(dataset.includes(key), key);
    }
    assert.ok(features.includes('registry.teacherDataset.featurePolicies'));
    assert.match(train, /registry\.teacherRecipeIds/u);
    const recipe = JSON.parse(training.match(/```json\n([\s\S]*?)```/u)[1]);
    assert.equal(recipe.recipeId, 'atlm-teacher-hybrid-v4');
    assert.equal(registry.defaultTeacherRecipeId, recipe.recipeId);
    assert.ok(registry.teacherRecipeIds.includes(recipe.recipeId));
    assert.deepEqual(recipe.selection, { mode: 'ALL_ELIGIBLE' });
    assert.deepEqual(parseAtlmTeacherRecipe(recipe, recipe.datasetRevisionId, recipe.datasetDigest), recipe);
    const listing = (await call(c, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      .value.result.tools;
    const entries = [...registryGuide.matchAll(/^\| `([^`]+)` \|/gm)].map(([, name]) => name);
    assert.equal(entries.length, 6);
    assert.deepEqual(entries.sort(), Object.keys(registry.tools).sort());
    for (const name of entries) {
      assert.deepEqual(listing.find((tool) => tool.name === name)?.inputSchema, registry.tools[name]);
    }
    const repair = registry.tools.CreateTrainingSnapshot.oneOf.find((branch) => branch.properties.mode.enum.includes('repair'));
    assert.deepEqual([...repair.required].sort(), ['commandId', 'mode', 'planIds', 'schemaVersion']);
    assert.equal(repair.properties.planIds.maxItems, 25);
    assert.match(dataset, /\{schemaVersion:1,mode:'create',commandId\}[^\n]+новым UUID/u);
    assert.match(dataset, /mode:'repair'` выполняется по отдельному поручению/u);
    assert.match(dataset, /contract:'atlm-teacher-annotations-v2'/u);
    assert.match(dataset, /atlm-teacher-dataset-v2/u);
    assert.match(dataset, /Перепроверьте \*\*каждый признак\*\*/u);
    assert.match(dataset, /Ноль подходит, когда источник подтверждает/u);
    const annotations = dataset.match(/```js\n([\s\S]*?)```/u)[1];
    const readExample = new Function('agentTask', 'fieldEvidence', annotations + '\nreturn rows;');
    const [eligible, excluded] = readExample(taskV4(), { verificationKinds: 'Проверки записаны в отчёте.' });
    assert.equal(eligible.eligibility, 'ELIGIBLE');
    assert.equal(eligible.annotation.actualTime.actualMs, 180000);
    assert.ok(eligible.annotation.actualTime.evidence);
    assert.equal(excluded.eligibility, 'EXCLUDED');
    assert.deepEqual(excluded.reasons, ['USER_REQUESTED_SKIP']);
    assert.ok(excluded.exclusionEvidence.userDecision);
    const frozen = [eligible, excluded].map(({ rowId }, index) => ({
      rowId, planId: rowId, rawReasons: ['SOURCE_REFRESH_FAILED'],
      source: {
        planId: rowId, planStatus: 'COMPLETED', deletedAt: null, sourceGeneration: 1,
        ...(index === 0 ? { status: 'UNAVAILABLE', actualMs: null } : {
          status: 'AVAILABLE', actualMs: 30_000, firstStartedAt: 0, finishedAt: 60_000, sourceAvailableAt: 60_000,
        }),
      },
    }));
    const reviewed = mergeAtlmTeacherAnnotations(frozen, [eligible, excluded], { teacherReviewed: true });
    assert.equal(reviewed[0].annotation.actualTime.actualMs, 180000);
    assert.equal(reviewed[0].source.actualMs, null);
    assert.equal(reviewed[1].eligibility, 'EXCLUDED');
    const silentSkip = { ...excluded, reasons: ['ACTUAL_FEATURES_UNVERIFIED'], exclusionEvidence: undefined };
    assert.throws(() => mergeAtlmTeacherAnnotations(frozen, [eligible, silentSkip], { teacherReviewed: true }),
      (error) => error.details?.reason === 'USER_DECISION_REQUIRED' && error.details.rowId === excluded.rowId);
    for (const guide of [train, dataset, training, registryGuide]) {
      assert.doesNotMatch(guide, /backtestUse|holdoutUse|historicalAvailability/u);
    }
    const saveDescription = listing.find((tool) => tool.name === 'SaveDatasetRevision').description;
    for (const term of ['ELIGIBLE', 'ACTUAL', 'EXCLUDED', 'snapshotId', 'parentDatasetRevisionId']) {
      assert.ok(saveDescription.includes(term), 'SaveDatasetRevision must describe ' + term);
    }
    const retired = ['StartTraining', 'ContinueTraining', 'GetTrainingStatus', 'GetTrainingData', 'GetTrainingHistory'];
    for (const name of retired) {
      assert.equal(listing.some((tool) => tool.name === name), false);
      assert.equal(assess.includes(name), false);
      assert.equal(train.includes(name), false);
    }
    assert(assess.includes('../train-model/SKILL.md'));
  } finally {
    c.close();
  }
});

test('the documented transfer code forwards complete parts, rejects truncation and accepts final replays', async () => {
  const example = transfer.match(/```js\n([\s\S]*?)```/u)?.[1];
  assert(example);
  const init = new Function('tools', 'callTool', 'site', example + '\nreturn { receivePart, sendPart };');
  const partSize = 49_152;
  const content = Buffer.alloc(partSize, 8);
  const contentBase64 = content.toString('base64');
  const file = {
    sha256: 'sha256:' + 'a'.repeat(64), byteLength: partSize, partSize, partCount: 1,
  };
  const upload = { datasetRevisionId: 'revision', commandId: 'command',
    file: { sha256: file.sha256, byteLength: file.byteLength } };
  const calls = [];
  let complete = true;
  let uploadReceipt;
  const tools = { async exec_command(input) {
    calls.push(input);
    const part = input.cmd.includes("'read-part'")
      ? { partIndex: 0, byteLength: partSize, contentBase64: complete ? contentBase64 : contentBase64.slice(0, -4) }
      : { partIndex: 0, byteLength: partSize };
    return { exit_code: 0, output: JSON.stringify(part) };
  } };
  const callTool = async (name, args) => {
    calls.push({ name, args });
    return { structuredContent: args.view === 'filePart'
      ? { fileSha256: file.sha256, partIndex: 0, contentBase64 }
      : uploadReceipt ?? { state: 'UPLOADING', partIndex: args.partIndex } };
  };
  const { receivePart, sendPart } = init(tools, callTool, '/checkout/sites/plan-time-tracker');
  assert.deepEqual(await sendPart('RegisterModelRevision', upload, '/private/bundle.json', file, 0),
    { partIndex: 0, byteLength: partSize });
  assert.equal(calls[0].max_output_tokens, 80000);
  assert.deepEqual(calls[1], {
    name: 'RegisterModelRevision', args: { schemaVersion: 1, ...upload, phase: 'putPart', partIndex: 0, contentBase64 },
  });
  complete = false;
  await assert.rejects(sendPart('RegisterModelRevision', upload, '/private/bundle.json', file, 0), /INVALID_FILE_PART/u);
  assert.equal(calls.length, 3);
  assert.deepEqual(await receivePart('GetDatasetRevision', { datasetRevisionId: 'revision' }, file, 0, '/private/data.partial'),
    { partIndex: 0, byteLength: partSize });
  assert.equal(calls[3].args.view, 'filePart');
  assert(calls[4].cmd.startsWith("'node' 'scripts/atlm-transfer.mjs' 'write-part'"));

  complete = true;
  uploadReceipt = { state: 'REGISTERED', modelRevisionId: upload.commandId, replayed: true };
  assert.deepEqual(await sendPart('RegisterModelRevision', upload, '/private/bundle.json', file, 0), uploadReceipt);
  const save = { snapshotId: 'snapshot', commandId: 'save-command', file: upload.file };
  uploadReceipt = { state: 'SAVED', datasetRevisionId: save.commandId, replayed: true };
  assert.deepEqual(await sendPart('SaveDatasetRevision', save, '/private/annotations.json', file, 0), uploadReceipt);
});

const examplePlans = [...assessmentExamples.matchAll(/^```text\n([\s\S]*?)^```/gm)]
  .map((match) => match[1].trimEnd());
const [trackerTask, dateTask, saveRequest] = [...assessmentExamples.matchAll(/```json\s*([\s\S]*?)```/g)]
  .map((match) => JSON.parse(match[1]));

for (const [label, planText, agentTask, expectedOperations] of [
  ['with separate save and read operations', examplePlans[0], trackerTask, { readCount: 1, writeCount: 1, writeRatio: 0.5 }],
  ['with no system boundaries', examplePlans[1], dateTask, { readCount: 0, writeCount: 0, writeRatio: 0 }],
]) {
  test('the documented request saves, reads and freezes an estimate ' + label, async () => {
    const c = context();
    try {
      await ok(c, 'CreatePlan', {
        planId: PLAN,
        title: 'Документированный пример',
        planText,
        planCreatedAt: { precision: 'dateOnly', on: '2026-11-11', timeZone: 'UTC' },
      });
      const { steps } = await invoke(c, 'GetPlanProgress', { planId: PLAN });
      const stepId = steps[0].step_id;
      const { currentRequirementsDigest: expectedRequirementsDigest } =
        await invoke(c, 'GetTaskAssessment', { planId: PLAN, stepId });
      const preview = await invoke(c, 'EstimatePlanTime', {
        planId: PLAN, stepId, expectedRequirementsDigest, agentTask,
      });
      assert.equal(preview.status, 'UNAVAILABLE');

      const request = structuredClone(saveRequest);
      const { assessmentId } = request.payload;
      Object.assign(request.payload, { planId: PLAN, stepId, expectedRequirementsDigest });
      request.payload.context.agentTask = agentTask;
      const receipt = await invoke(c, 'SaveTaskAssessment', request);
      assert.equal(receipt.result.assessmentId, assessmentId);
      assert.equal(receipt.result.revision, 1);
      const saved = await invoke(c, 'GetTaskAssessment', { planId: PLAN, assessmentId });
      assert.deepEqual(saved.assessment.context.agentTask, agentTask);
      assert.equal(saved.assessmentId, assessmentId);
      assert.equal(saved.revision, receipt.result.revision);
      assert.equal(saved.assessmentReadiness.status, 'READY');

      const planned = await invoke(c, 'GetSavedEstimate', { planId: PLAN });
      assert.equal(planned.assessmentReadiness.status, 'READY');
      assert.deepEqual(planned.assessmentReadiness.steps[0].operations, expectedOperations);
      await ok(c, 'StartPlan', { planId: PLAN }, 0);
      const frozen = await invoke(c, 'GetSavedEstimate', { planId: PLAN });
      assert.equal(frozen.source, 'FROZEN_INPUT');
    } finally {
      c.close();
    }
  });
}

test('the tracker example links each operation to the acceptance check for its result', () => {
  const [boundary] = trackerTask.systemBoundaries;
  for (const [action, tool] of [['WRITE', 'SaveTaskAssessment'], ['READ', 'GetTaskAssessment']]) {
    const operation = boundary.operations.find((item) => item.action === action);
    const checks = trackerTask.verificationScenarios.filter((scenario) =>
      operation.verificationScenarioIds.includes(scenario.id));
    assert.ok(checks.some((scenario) => scenario.description.includes(tool)), tool);
    assert.equal(operation.work, 'USE');
    assert.equal(operation.authType, 'OTHER');
    assert.equal(operation.accessState, 'AVAILABLE');
  }
});

test('STEP guides use the advertised observation unit, original evidence and parent-grouped controls',async()=>{
  const c=context();
  try{
    const info=(await mcp(c,'GetTrackerInfo',{})).value.result.structuredContent;
    assert.deepEqual(info.assessments.atlm.observationUnits,['STEP']);
    assert.equal(info.assessments.atlm.stageForecast.pointEngine,'RIDGE');
    for(const text of [assess,track,train])assert.match(text,/STEP/);
    assert.match(dataset,/originalPlanDigest/);assert.match(dataset,/holdoutPlanIds/);
    assert.match(training,/atlm-step-ridge-v1/);assert.match(registryGuide,/expectedActivationVersion/);
    assert.match(features,/неопределённость решения и требований/);assert.match(assessmentExamples,/solutionUncertainty/);
  }finally{c.close();}
});
