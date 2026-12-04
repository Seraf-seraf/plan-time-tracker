import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ATLM_MS_PER_MINUTE, atlmFitCandidates, fitAtlmRidge, normalizeAgentTask, predictAtlmRidge,
} from '../worker/atlm/model.js';
import { parseAtlmTeacherRecipe } from '../worker/atlm/teacher-dataset.js';
import { taskV4 } from './fixtures/tracker-db.mjs';

const datasetRevisionId = 'ridge-lambda-test';
const datasetDigest = 'sha256:' + 'a'.repeat(64);
const recipe = {
  schemaVersion: 1,
  recipeId: 'atlm-teacher-hybrid-v4',
  datasetRevisionId,
  datasetDigest,
  selection: { mode: 'ALL_ELIGIBLE' },
};
const grid = [1, 5, 10, 20, 50, 100];
const invalidLambdas = [null, '10', 0, -1, NaN, Infinity, -Infinity, undefined];
const baseFeatures = normalizeAgentTask(taskV4()).features;
const rows = [1, 7].map((minutes, index) => ({
  sampleId: 'sample-' + index,
  planId: 'plan-' + index,
  capturedAt: index,
  sourceAvailableAt: index + 1,
  actualMs: minutes * ATLM_MS_PER_MINUTE,
  features: { ...baseFeatures, requirementsUncertainty: index },
}));

function parse(value) {
  return parseAtlmTeacherRecipe(value, datasetRevisionId, datasetDigest);
}

test('only v4 accepts an explicit positive finite Ridge lambda', () => {
  assert.deepEqual(parse(recipe), recipe);
  for (const ridgeLambda of [...grid, 0.125]) {
    const configured = { ...recipe, ridgeLambda };
    assert.deepEqual(parse(configured), configured);
  }
  for (const ridgeLambda of invalidLambdas) {
    assert.throws(() => parse({ ...recipe, ridgeLambda }), { code: 'INVALID_RECIPE' });
  }
  for (const version of [1, 2, 3]) {
    const declaration = version === 1 ? { holdoutUse: 'FIRST_REPORTED', holdoutUseNote: 'Test' }
      : version === 2 ? { backtestUse: 'FIRST_REPORTED', backtestUseNote: 'Test' } : {};
    const legacy = { ...recipe, recipeId: 'atlm-teacher-hybrid-v' + version, ...declaration };
    assert.deepEqual(parse(legacy), legacy);
    assert.throws(() => parse({ ...legacy, ridgeLambda: 10 }), { code: 'INVALID_RECIPE' });
  }
  assert.throws(() => parse({ ...recipe, ridgeLambda: 10, extra: true }), { code: 'INVALID_RECIPE' });
});

test('Ridge uses n times lambda and leaves the intercept unpenalized', async () => {
  const baseline = await fitAtlmRidge(rows);
  assert.deepEqual(baseline, await fitAtlmRidge(rows, { ridgeLambda: 1 }));
  for (const ridgeLambda of grid) {
    const fit = await fitAtlmRidge(rows, { ridgeLambda });
    assert.equal(fit.status, 'AVAILABLE');
    const artifact = JSON.parse(JSON.stringify(fit.artifact));
    assert.equal(artifact.lambda, ridgeLambda);
    assert.deepEqual(artifact.manifest, baseline.artifact.manifest);
    assert.deepEqual(artifact.preprocessor, baseline.artifact.preprocessor);
    // The standardized inputs are -1 and +1, with targets log(2) and log(8).
    // Their mean determines the intercept. Penalizing the slope adds 2λ to its normal equation.
    const intercept = Math.log(4);
    const slope = Math.log(2) / (1 + ridgeLambda);
    assert.equal(artifact.p, 2);
    assert.ok(Math.abs(artifact.coefficients[0] - intercept) < 1e-12);
    assert.ok(Math.abs(artifact.coefficients[1] - slope) < 1e-12);
    assert.equal(predictAtlmRidge(artifact, rows[1].features).pointMs,
      Math.round(Math.expm1(intercept + slope) * ATLM_MS_PER_MINUTE));
  }
  const defaultCandidates = await atlmFitCandidates(rows);
  const configuredCandidates = await atlmFitCandidates(rows, { ridgeLambda: 10 });
  assert.deepEqual(configuredCandidates.ols, defaultCandidates.ols);
  assert.deepEqual(configuredCandidates.bayesian, defaultCandidates.bayesian);
  assert.deepEqual(configuredCandidates.ridge, await fitAtlmRidge(rows, { ridgeLambda: 10 }));
});

test('Ridge rejects invalid fit settings, damaged artifacts, and an overflowing penalty', async () => {
  const { artifact } = await fitAtlmRidge(rows);
  for (const ridgeLambda of invalidLambdas) {
    if (ridgeLambda !== undefined) {
      assert.equal((await fitAtlmRidge(rows, { ridgeLambda })).reason, 'INVALID_RIDGE_LAMBDA');
    }
    assert.equal(predictAtlmRidge({ ...artifact, lambda: ridgeLambda }, rows[0].features).reason,
      'INVALID_ARTIFACT');
  }
  const result = await fitAtlmRidge(rows, { ridgeLambda: Number.MAX_VALUE });
  assert.equal(result.reason, 'NUMERICAL_FAILURE');
  assert.equal(result.artifact, undefined);
});
