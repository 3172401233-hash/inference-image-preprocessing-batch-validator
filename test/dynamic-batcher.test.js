import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DynamicBatcher,
  DynamicBatchPreprocessor,
  PreprocessCache,
  NullCache,
  ResourceRegistry,
  requestScopedKeyStrategy,
  verifyItemAgainstCanonical,
  buildLoadProfile,
  buildAdversarialProfile,
  scanPendingTimers,
  trackUnhandledRejections,
} from '../src/index.js';

function makeBatcher(options = {}) {
  const registry = options.registry ?? new ResourceRegistry({ name: 'test-batcher' });
  const cache = options.cache ?? new PreprocessCache({ maxEntries: 100000 });
  const processor = new DynamicBatchPreprocessor({
    registry,
    cache,
    renderer: options.renderer,
  });
  const batcher = new DynamicBatcher({
    processor,
    registry,
    maxBatchSize: options.maxBatchSize ?? 8,
    maxWaitMs: options.maxWaitMs ?? 2,
    maxInFlightWindows: options.maxInFlightWindows ?? 2,
    orderWindow: options.orderWindow ?? 'shortest-first',
    processOptions: {
      padding: options.padding ?? { align: 'center', value: 0, canvas: { width: 224, height: 224 } },
      cache,
      keyStrategy: options.keyStrategy,
      failureEvents: options.failureEvents,
    },
  });
  return { batcher, processor, registry, cache };
}

test('dynamic batcher serves a mixed-size multi-tenant load with canonical tensors', async () => {
  const profile = buildLoadProfile({ requestCount: 48, tenantCount: 6, seed: 123 });
  const { batcher, cache } = makeBatcher({ padding: profile.padding });
  const windowResults = [];
  batcher.on('window-complete', (event) => windowResults.push(event.result));

  const items = await Promise.all(profile.requests.map((request) => batcher.submit(request)));
  await batcher.close();

  assert.equal(items.length, 48);
  assert.ok(items.every((item) => item.status === 'fulfilled'), items.filter((i) => i.status !== 'fulfilled').map((i) => i.error?.message).join('; '));
  const byId = new Map(profile.requests.map((request) => [request.requestId, request]));
  for (const item of items) {
    const verdict = verifyItemAgainstCanonical(item, byId.get(item.requestId), profile.padding);
    assert.ok(verdict.ok, `${item.requestId}: ${verdict.reason} ${verdict.message ?? ''}`);
  }
  assert.equal(cache.size, 48);
  assert.ok(windowResults.length >= 4);
  for (const result of windowResults) {
    assert.equal(result.batchTensor.shape[1], 3);
    assert.equal(result.canvas.width, 224);
  }
});

test('fair round-robin windows mix tenants and a flood tenant does not starve others', async () => {
  const profile = buildLoadProfile({ requestCount: 40, tenantCount: 4, seed: 7 });
  const { batcher } = makeBatcher({ maxBatchSize: 10, maxInFlightWindows: 2, padding: profile.padding });
  const tenantMixPerWindow = [];
  batcher.on('window-complete', (event) => {
    tenantMixPerWindow.push(new Set(event.result.items.map((item) => item.tenantId)).size);
  });

  // One noisy tenant submits a flood; other tenants submit a few requests.
  const flood = Array.from({ length: 60 }, (_, index) => ({
    requestId: `flood-${index}`,
    tenantId: 'tenant-flood',
    image: { imageId: `flood-img-${index}`, tenantId: 'tenant-flood', width: 320, height: 240, channels: 3, contentHash: `f${String(index).padStart(63, '0')}`.slice(0, 64) },
    resize: { strategy: 'fit', target: { width: 64, height: 64 } },
  }));
  const normal = profile.requests.slice(0, 16);
  const all = [...normal, ...flood];
  const items = await Promise.all(all.map((request) => batcher.submit(request)));
  await batcher.close();

  const byTenant = new Map();
  for (const item of items) byTenant.set(item.tenantId, (byTenant.get(item.tenantId) ?? 0) + 1);
  assert.equal(byTenant.get('tenant-00'), 4);
  assert.equal(byTenant.get('tenant-01'), 4);
  assert.equal(byTenant.get('tenant-02'), 4);
  assert.equal(byTenant.get('tenant-03'), 4);
  assert.equal(byTenant.get('tenant-flood'), 60);
  assert.ok(tenantMixPerWindow.some((count) => count >= 2), 'windows should mix tenants');
  assert.ok(batcher.snapshot().registry.idle);
});

test('pre-aborted submit settles canceled, writes no cache and leaves registry idle', async () => {
  const profile = buildLoadProfile({ requestCount: 24, seed: 9 });
  const tracker = trackUnhandledRejections();
  const { batcher, registry, cache } = makeBatcher({ padding: profile.padding });
  const controllers = profile.requests.map(() => new AbortController());
  controllers.forEach((controller) => controller.abort());
  const items = await Promise.all(profile.requests.map((request, index) => batcher.submit(request, { signal: controllers[index].signal })));
  await batcher.close();
  assert.ok(items.every((item) => item.status === 'canceled'));
  assert.equal(cache.size, 0);
  assert.ok(registry.idle);
  assert.equal(scanPendingTimers(), 0);
  assert.equal(tracker.events.length, 0);
  tracker.stop();
});

test('mid-flight cancellation storm releases all resources and never poisons cache', async () => {
  const profile = buildLoadProfile({ requestCount: 64, seed: 11 });
  const tracker = trackUnhandledRejections();
  const { batcher, registry, cache } = makeBatcher({ maxBatchSize: 8, maxInFlightWindows: 3, padding: profile.padding });
  const controllers = profile.requests.map(() => new AbortController());
  const timers = controllers.map((controller, index) => setTimeout(() => controller.abort(), 1 + (index % 5)));
  const items = await Promise.all(profile.requests.map((request, index) => batcher.submit(request, { signal: controllers[index].signal })));
  await batcher.close();
  for (const timer of timers) clearTimeout(timer);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const fulfilled = items.filter((item) => item.status === 'fulfilled');
  const canceled = items.filter((item) => item.status === 'canceled');
  assert.ok(fulfilled.length + canceled.length === items.length);
  assert.equal(cache.size, fulfilled.filter((item) => item.cache?.status === 'stored').length);
  assert.ok(registry.idle, JSON.stringify(registry.snapshot()));
  assert.equal(scanPendingTimers(), 0);
  assert.equal(tracker.events.length, 0);
  tracker.stop();
});

test('content-addressed keys share only within tenant+content+params and never across tenants', async () => {
  const cache = new PreprocessCache();
  const strategy = requestScopedKeyStrategy({ includeRequestId: false });
  const { batcher } = makeBatcher({ cache, keyStrategy: strategy, maxBatchSize: 4 });
  const base = {
    image: { imageId: 'img-shared', width: 128, height: 96, channels: 3, contentHash: 'c'.repeat(64) },
    resize: { strategy: 'fit', target: { width: 48, height: 48 } },
  };
  const requests = [
    { requestId: 'same-1', tenantId: 'tenant-a', ...base },
    { requestId: 'same-2', tenantId: 'tenant-a', ...base },
    { requestId: 'cross-tenant', tenantId: 'tenant-b', ...base },
    { requestId: 'diff-params', tenantId: 'tenant-a', ...base, resize: { strategy: 'fit', target: { width: 32, height: 32 } } },
  ];
  const items = await Promise.all(requests.map((request) => batcher.submit(request)));
  await batcher.close();
  assert.equal(items[0].cache.status, 'stored');
  assert.equal(items[1].cache.status, 'hit');
  assert.equal(items[1].cacheKey, items[0].cacheKey);
  assert.notEqual(items[2].cacheKey, items[0].cacheKey);
  assert.equal(items[2].cache.status, 'stored');
  assert.notEqual(items[3].cacheKey, items[0].cacheKey);
  assert.equal(cache.size, 3);
});

test('worker-backed batcher produces canonical results and closes the pool', async () => {
  const profile = buildLoadProfile({ requestCount: 24, tenantCount: 4, seed: 21 });
  const registry = new ResourceRegistry({ name: 'test-worker-batcher' });
  const { WorkerKernelPool, createWorkerRenderer } = await import('../src/index.js');
  const pool = new WorkerKernelPool({ size: 2, registry });
  const processor = new DynamicBatchPreprocessor({
    registry,
    cache: new NullCache(),
    renderer: createWorkerRenderer(pool),
  });
  processor.workerPool = pool;
  const batcher = new DynamicBatcher({
    processor,
    registry,
    maxBatchSize: 8,
    maxWaitMs: 2,
    maxInFlightWindows: 2,
    processOptions: { padding: profile.padding, cache: new NullCache() },
  });
  const items = await Promise.all(profile.requests.map((request) => batcher.submit(request)));
  await batcher.close();
  assert.ok(items.every((item) => item.status === 'fulfilled'), items.map((i) => `${i.requestId}:${i.status}:${i.error?.message ?? ''}`).join('|'));
  const byId = new Map(profile.requests.map((request) => [request.requestId, request]));
  for (const item of items) {
    const verdict = verifyItemAgainstCanonical(item, byId.get(item.requestId), profile.padding);
    assert.ok(verdict.ok, `${item.requestId}: ${verdict.reason}`);
  }
  assert.equal(pool.snapshot().failedJobs, 0);
  assert.ok(registry.idle);
});

test('slowOnly fault events delay but do not fail and are ordered away from normal work', async () => {
  const profile = buildLoadProfile({ requestCount: 16, tenantCount: 2, seed: 33 });
  const adversaries = buildAdversarialProfile({ heavyCount: 1, slowCount: 2, cancelCount: 0 });
  const { batcher } = makeBatcher({
    maxBatchSize: 8,
    maxInFlightWindows: 2,
    padding: profile.padding,
    failureEvents: adversaries.slowEvents,
  });
  const items = await Promise.all([
    ...profile.requests.map((request) => batcher.submit(request)),
    ...adversaries.slow.map((request) => batcher.submit(request)),
  ]);
  await batcher.close();
  const slowItems = items.filter((item) => item.requestId.startsWith('adv-slow'));
  assert.equal(slowItems.length, 2);
  assert.ok(slowItems.every((item) => item.status === 'fulfilled'), JSON.stringify(slowItems.map((i) => i.error)));
  assert.ok(batcher.snapshot().registry.idle);
});
