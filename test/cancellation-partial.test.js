import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  runValidation,
  RecoveryManager,
  PreprocessCache,
  PreprocessEventBus,
  EVENT_TYPES,
  buildValidationReport,
} from '../src/index.js';
import { mixedBatch } from './helpers.js';

function cancellationBatch(count = 8) {
  return {
    batchId: 'cancel-batch',
    requests: Array.from({ length: count }, (_, index) => ({
      requestId: `cancel-${index}`,
      tenantId: 'tenant-cancel',
      image: { imageId: `img-cancel-${index}`, width: 120 + index * 10, height: 90 + index * 6 },
      resize: { strategy: 'fit', target: { width: 48, height: 48 } },
    })),
  };
}

test('pre-aborted signal cancels every request, writes no cache and retry recovers all', async () => {
  const cache = new PreprocessCache();
  const controller = new AbortController();
  controller.abort();

  const run = await runValidation({ batch: cancellationBatch(4), signal: controller.signal, cache });
  assert.equal(run.result.status, 'canceled');
  assert.equal(run.result.summary.canceled, 4);
  assert.equal(run.result.summary.fulfilled, 0);
  assert.equal(cache.size, 0);
  assert.equal(run.report.failures.length, 4);
  assert.ok(run.report.failures.every((event) => event.canceled && event.code === 'CANCELED'));
  assert.ok(run.recoveryActions.some((action) => action.type === 'retry-canceled'));

  const manager = new RecoveryManager({ cache, processor: run.processor });
  const recovery = await manager.execute(run.recoveryActions, {
    batch: cancellationBatch(4),
    cache,
    processor: run.processor,
    padding: {},
    signal: new AbortController().signal,
    failureEvents: [],
  });
  assert.ok(recovery.actions.every((action) => action.status === 'executed'));
  assert.equal(recovery.recoveredResults.length, 4);
  assert.ok(recovery.recoveredResults.every((result) => result.status === 'completed'));
  assert.equal(cache.size, 4);
});

test('aborting after first completion yields partial success with cache only for winners', async () => {
  const bus = new PreprocessEventBus();
  const cache = new PreprocessCache();
  const batch = cancellationBatch(8);
  const controller = new AbortController();

  const completed = once(bus, EVENT_TYPES.REQUEST_COMPLETED);
  const validationPromise = runValidation({ batch, signal: controller.signal, bus, cache });
  const [firstEvent] = await completed;
  assert.equal(firstEvent.requestId, 'cancel-0');

  controller.abort();
  const run = await validationPromise;

  assert.ok(run.result.summary.fulfilled >= 1, 'at least the first request should finish');
  assert.ok(run.result.summary.canceled >= 1, 'later requests should be canceled');
  assert.equal(
    run.result.summary.fulfilled + run.result.summary.canceled,
    8,
    'every request settles as fulfilled or canceled',
  );
  assert.equal(cache.size, run.result.summary.fulfilled);
  for (const item of run.result.items.filter((candidate) => candidate.status === 'fulfilled')) {
    assert.ok(item.padded, 'fulfilled item has final padded tensor');
    assert.equal(item.cache?.status, 'stored');
  }
  assert.ok(run.report.failures.every((event) => event.canceled));
  assert.ok(run.recoveryActions.some((action) => action.type === 'retry-canceled'));
});

test('scripted failure events produce partial preprocessing and targeted recompute', async () => {
  const cache = new PreprocessCache();
  const batch = mixedBatch();
  const failureEvents = [
    {
      requestId: 'mix-4x3',
      stage: 'resize',
      code: 'SIMULATED_RESIZE_FAULT',
      message: 'scripted resize failure',
    },
  ];

  const run = await runValidation({ batch, padding: { align: 'center' }, cache, failureEvents });
  assert.equal(run.result.status, 'partial');
  assert.equal(run.result.summary.fulfilled, 4);
  const failed = run.result.items.find((item) => item.requestId === 'mix-4x3');
  assert.equal(failed.status, 'rejected');
  assert.equal(failed.error.stage, 'resize');
  assert.equal(failed.error.code, 'SIMULATED_RESIZE_FAULT');
  assert.equal(run.report.failures.length, 1);
  assert.equal(cache.size, 4);
  assert.ok(!cache.entries().some((entry) => entry.owner?.requestId === 'mix-4x3'));

  const recomputeAction = run.recoveryActions.find(
    (action) => action.type === 'recompute-request' && action.target.requestId === 'mix-4x3',
  );
  assert.ok(recomputeAction);
  const manager = new RecoveryManager({ cache, processor: run.processor });
  const recovery = await manager.execute(run.recoveryActions, {
    batch,
    cache,
    processor: run.processor,
    padding: { align: 'center' },
    failureEvents: [],
  });
  assert.equal(recomputeAction.status, 'executed');
  const recomputed = recovery.recoveredResults[0].items[0];
  assert.equal(recomputed.status, 'fulfilled');
  assert.equal(cache.size, 5);

  const singleRequestBatch = { batchId: 'recovery-mix-4x3', requests: [batch.requests.find((r) => r.requestId === 'mix-4x3')] };
  const recoveryReport = buildValidationReport(recovery.recoveredResults[0], singleRequestBatch);
  assert.equal(recoveryReport.wrongSizes.length, 0);
  assert.equal(recoveryReport.failures.length, 0);
});
