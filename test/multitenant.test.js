import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runValidation,
  RecoveryManager,
  PreprocessCache,
} from '../src/index.js';

function tenantBatch() {
  return {
    batchId: 'mt-batch',
    requests: [
      {
        requestId: 'mt-a',
        tenantId: 'tenant-alpha',
        image: { imageId: 'img-alpha', width: 64, height: 48, contentHash: 'a1'.repeat(32) },
        resize: { strategy: 'fit', target: { width: 32, height: 32 } },
      },
      {
        requestId: 'mt-b',
        tenantId: 'tenant-beta',
        image: { imageId: 'img-beta', width: 48, height: 64, contentHash: 'b2'.repeat(32) },
        resize: { strategy: 'fit', target: { width: 32, height: 32 } },
      },
    ],
  };
}

test('request-scoped keys isolate tenants and repeat requests hit their own ownership', async () => {
  const cache = new PreprocessCache();
  const run = await runValidation({ batch: tenantBatch(), cache });
  assert.equal(run.report.cachePollution.length, 0);
  assert.equal(run.report.wrongSizes.length, 0);

  const [alpha, beta] = run.result.items;
  assert.match(alpha.cacheKey, /^pp:tenant-alpha:mt-a:/);
  assert.match(beta.cacheKey, /^pp:tenant-beta:mt-b:/);
  assert.notEqual(alpha.cacheKey, beta.cacheKey);
  assert.equal(cache.size, 2);
  assert.notEqual(alpha.content.checksum(), beta.content.checksum());
  assert.equal(alpha.cache.owner.tenantId, 'tenant-alpha');
  assert.equal(beta.cache.owner.tenantId, 'tenant-beta');

  const repeatAlpha = await runValidation({
    batch: { batchId: 'mt-repeat-alpha', requests: [tenantBatch().requests[0]] },
    cache,
  });
  const repeatItem = repeatAlpha.result.items[0];
  assert.equal(repeatItem.cache.status, 'hit');
  assert.equal(repeatItem.cache.owner.tenantId, 'tenant-alpha');
  assert.equal(repeatItem.cache.owner.requestId, 'mt-a');

  // Same requestId string reused by two tenants across batches must not collide.
  const sharedRequest = (tenantId, imageId, hashPrefix) => ({
    requestId: 'req-shared',
    tenantId,
    image: { imageId, width: 32, height: 32, contentHash: hashPrefix.repeat(32) },
    resize: { strategy: 'fit', target: { width: 16, height: 16 } },
  });
  const sharedA = await runValidation({
    batch: { batchId: 'shared-1', requests: [sharedRequest('tenant-alpha', 'shared-img-a', 'a3')] },
    cache,
  });
  const sharedB = await runValidation({
    batch: { batchId: 'shared-2', requests: [sharedRequest('tenant-beta', 'shared-img-b', 'b4')] },
    cache,
  });
  assert.notEqual(sharedA.result.items[0].cacheKey, sharedB.result.items[0].cacheKey);
  assert.equal(sharedB.result.items[0].cache.status, 'stored');
  assert.equal(cache.size, 4);
});

test('legacy batch key causes cross-tenant collision; recovery switches keys and recomputes', async () => {
  const cache = new PreprocessCache();
  const run = await runValidation({
    batch: tenantBatch(),
    cache,
    cacheKey: 'batch',
    collisionPolicy: 'reject',
  });

  assert.equal(run.result.status, 'partial');
  const [alpha, beta] = run.result.items;
  assert.equal(alpha.status, 'fulfilled');
  assert.equal(beta.status, 'rejected');
  assert.equal(beta.error.code, 'CACHE_OWNERSHIP_MISMATCH');

  const collision = run.report.cachePollution.find((finding) => finding.kind === 'key-collision');
  assert.ok(collision, 'key-collision finding should be reported');
  assert.equal(collision.key, 'batch-cache:mt-batch');
  assert.deepEqual([...collision.tenantIds].sort(), ['tenant-alpha', 'tenant-beta']);
  assert.deepEqual(collision.requestIds, ['mt-a', 'mt-b']);

  const actionTypes = run.recoveryActions.map((action) => action.type);
  assert.ok(actionTypes.includes('switch-key-strategy'));
  assert.ok(actionTypes.includes('invalidate-cache-key'));
  assert.ok(actionTypes.includes('purge-polluted-keys'));
  assert.ok(actionTypes.includes('recompute-request'));

  const manager = new RecoveryManager({ cache, processor: run.processor });
  const recovery = await manager.execute(run.recoveryActions, {
    batch: tenantBatch(),
    cache,
    processor: run.processor,
    padding: {},
    failureEvents: [],
  });
  const failedActions = recovery.actions.filter((action) => action.status === 'failed');
  assert.deepEqual(failedActions, []);

  const recomputedBeta = recovery.recoveredResults[0].items[0];
  assert.equal(recomputedBeta.status, 'fulfilled');
  assert.match(recomputedBeta.cacheKey, /^pp:tenant-beta:mt-b:/);
  assert.equal(cache.has('batch-cache:mt-batch'), false);

  const healed = await runValidation({
    batch: tenantBatch(),
    cache,
    keyStrategy: run.processor.keyStrategy,
  });
  assert.equal(healed.result.status, 'completed');
  assert.equal(healed.result.summary.fulfilled, 2);
  assert.equal(healed.report.cachePollution.length, 0);
  assert.equal(healed.report.wrongSizes.length, 0);
});

test('serve collision policy materializes foreign tensors and is detected as wrong content', async () => {
  const cache = new PreprocessCache();
  const run = await runValidation({
    batch: tenantBatch(),
    cache,
    cacheKey: 'batch',
    collisionPolicy: 'serve',
  });
  assert.ok(run.report.cachePollution.some((finding) => finding.kind === 'key-collision'));
  const betaFinding = run.report.wrongSizes.find((finding) => finding.requestId === 'mt-b');
  assert.ok(betaFinding, 'tenant-b served tenant-a tensor must be a wrong-size finding');
  assert.ok(['dimension-mismatch', 'cache-content-mismatch'].includes(betaFinding.kind));
  const beta = run.result.items.find((item) => item.requestId === 'mt-b');
  assert.equal(beta.servedForeign, true);
  assert.equal(beta.cache.status, 'hit-foreign-served');
  assert.equal(beta.content.checksum(), run.result.items[0].content.checksum());
  assert.notEqual(beta.meta.contentHash, run.result.items[0].meta.contentHash);
});
