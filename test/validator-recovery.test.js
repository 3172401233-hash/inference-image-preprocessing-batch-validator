import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runValidation,
  RecoveryManager,
  PreprocessCache,
  createAspectLeakPlanner,
  buildValidationReport,
} from '../src/index.js';

function leakBatch() {
  return {
    batchId: 'leak-batch',
    requests: [
      {
        requestId: 'min-edge-writer',
        tenantId: 'tenant-alpha',
        image: { imageId: 'img-landscape', width: 1920, height: 1080, channels: 3 },
        resize: { strategy: 'min_edge', shortSide: 256 },
      },
      {
        requestId: 'fit-victim',
        tenantId: 'tenant-beta',
        image: { imageId: 'img-portrait', width: 1080, height: 1920, channels: 3 },
        resize: { strategy: 'fit', target: { width: 224, height: 224 } },
      },
    ],
  };
}

test('validator detects min_edge aspect-ratio override and recovery resets planner + recomputes', async () => {
  const planner = createAspectLeakPlanner();
  const batch = leakBatch();
  const cache = new PreprocessCache();
  const run = await runValidation({ batch, cache, planner });

  const finding = run.report.wrongSizes.find(
    (candidate) => candidate.kind === 'aspect-ratio-override' && candidate.requestId === 'fit-victim',
  );
  assert.ok(finding, 'aspect-ratio-override finding expected');
  assert.equal(finding.actual.content.width, 126);
  assert.equal(finding.actual.content.height, 71);
  assert.equal(finding.expected.content.width, 126);
  assert.equal(finding.expected.content.height, 224);
  assert.equal(finding.actual.leak.writerRequestId, 'min-edge-writer');

  assert.ok(run.recoveryActions.some((action) => action.type === 'reset-planner-state'));
  assert.ok(
    run.recoveryActions.some(
      (action) => action.type === 'recompute-request' && action.target.requestId === 'fit-victim',
    ),
  );

  const manager = new RecoveryManager({ cache, processor: run.processor });
  const recovery = await manager.execute(run.recoveryActions, {
    batch,
    cache,
    processor: run.processor,
    planner,
    padding: {},
    failureEvents: [],
  });
  assert.ok(recovery.actions.every((action) => action.status === 'executed'));

  const healedItem = recovery.recoveredResults[0].items[0];
  assert.equal(healedItem.status, 'fulfilled');
  assert.equal(healedItem.requestId, 'fit-victim');
  assert.equal(healedItem.plan.content.width, 126);
  assert.equal(healedItem.plan.content.height, 224);
  assert.equal(healedItem.plan.leak, null);
  assert.equal(planner.state.leaks, 0);

  const victimBatch = { batchId: 'healed-victim', requests: [batch.requests[1]] };
  const healedReport = buildValidationReport(recovery.recoveredResults[0], victimBatch);
  assert.equal(healedReport.wrongSizes.length, 0);
  assert.equal(healedReport.cachePollution.length, 0);
});

test('batch-key serve policy produces pollution and wrong sizes; recovery purges and heals', async () => {
  const batch = {
    batchId: 'serve-batch',
    requests: [
      {
        requestId: 'tenant-a-first',
        tenantId: 'tenant-alpha',
        image: { imageId: 'img-a', width: 128, height: 96, channels: 3 },
        resize: { strategy: 'fit', target: { width: 64, height: 64 } },
      },
      {
        requestId: 'tenant-b-second',
        tenantId: 'tenant-beta',
        image: { imageId: 'img-b', width: 96, height: 128, channels: 3 },
        resize: { strategy: 'fit', target: { width: 64, height: 64 } },
      },
    ],
  };
  const cache = new PreprocessCache();
  const run = await runValidation({ batch, cache, cacheKey: 'batch', collisionPolicy: 'serve' });

  assert.ok(run.report.cachePollution.some((finding) => finding.kind === 'key-collision'));
  const wrongForB = run.report.wrongSizes.find((finding) => finding.requestId === 'tenant-b-second');
  assert.ok(wrongForB);

  const manager = new RecoveryManager({ cache, processor: run.processor });
  const recovery = await manager.execute(run.recoveryActions, {
    batch,
    cache,
    processor: run.processor,
    padding: {},
    failureEvents: [],
  });
  const failed = recovery.actions.filter((action) => action.status === 'failed');
  assert.deepEqual(failed, []);
  assert.equal(cache.has('batch-cache:serve-batch'), false);
  assert.ok(recovery.recoveredResults.every((result) => result.status === 'completed'));

  const healed = await runValidation({ batch, cache, keyStrategy: run.processor.keyStrategy });
  assert.equal(healed.result.status, 'completed');
  assert.equal(healed.report.cachePollution.length, 0);
  assert.equal(healed.report.wrongSizes.length, 0);
});

test('report and recovery plan are empty for a clean correct run', async () => {
  const batch = leakBatch();
  const run = await runValidation({ batch, cache: new PreprocessCache() });
  assert.equal(run.result.status, 'completed');
  assert.equal(run.report.wrongSizes.length, 0);
  assert.equal(run.report.cachePollution.length, 0);
  assert.equal(run.report.failures.length, 0);
  assert.deepEqual(run.recoveryActions, []);
});
