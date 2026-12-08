import test from 'node:test';
import assert from 'node:assert/strict';
import { Tensor } from '../src/tensor.js';
import {
  createSourceImage,
  renderResize,
  composePadding,
  PreprocessCache,
  requestScopedKeyStrategy,
  batchScopedKeyStrategy,
  buildRequestCacheKey,
  normalizeResizeSpec,
} from '../src/index.js';

test('Tensor validates shape and data length', () => {
  assert.throws(() => new Tensor({ data: new Float32Array(3), shape: [2, 2] }), /does not match shape/);
  const tensor = new Tensor({ data: new Float32Array([1, 2, 3, 4]), shape: [1, 2, 2] });
  assert.equal(tensor.rank, 3);
  assert.equal(tensor.checksum().length, 64);
  assert.equal(tensor.stats().mean, 2.5);
});

test('synthetic pixels are deterministic but content-sensitive', () => {
  const metadataA = { imageId: 'a', tenantId: 't', width: 16, height: 12, channels: 3, contentHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  const metadataB = { imageId: 'b', tenantId: 't', width: 16, height: 12, channels: 3, contentHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
  const spec = normalizeResizeSpec({ strategy: 'fit', target: { width: 8, height: 8 } });
  const render = (metadata) => renderResize(createSourceImage(metadata), { resized: { width: 8, height: 6 }, crop: null });
  const a1 = render(metadataA);
  const a2 = render(metadataA);
  const b = render(metadataB);
  assert.equal(a1.checksum(), a2.checksum());
  assert.notEqual(a1.checksum(), b.checksum());
});

test('padding places content, fills with pad value and builds a valid mask', () => {
  const content = new Tensor({ data: new Float32Array(2 * 3 * 4).fill(1), shape: [2, 3, 4] });
  const padded = composePadding(content, { canvasWidth: 8, canvasHeight: 8, align: 'center', padValue: 0 });
  assert.deepEqual(padded.tensor.shape, [2, 8, 8]);
  assert.deepEqual(padded.roi, { x: 2, y: 2, width: 4, height: 3 });
  assert.equal(padded.mask.data.reduce((sum, value) => sum + value, 0), 12);
  assert.equal(padded.tensor.data[0], 0);
  const centerIndex = (0 * 8 + 3) * 8 + 3;
  assert.equal(padded.tensor.data[centerIndex], 1);

  const topLeft = composePadding(content, { canvasWidth: 8, canvasHeight: 8, align: 'top-left' });
  assert.deepEqual(topLeft.roi, { x: 0, y: 0, width: 4, height: 3 });

  assert.throws(
    () => composePadding(content, { canvasWidth: 2, canvasHeight: 8 }),
    /canvas .* cannot hold content/,
  );
});

test('cache tracks ownership and collision history on overwrite', () => {
  const cache = new PreprocessCache();
  const tensor = new Tensor({ data: new Float32Array([1]), shape: [1] });
  cache.set('key-1', tensor, { tenantId: 'a', contentHash: 'h1', paramsHash: 'p1', requestId: 'r1' });
  const entry = cache.get('key-1');
  assert.equal(entry.hits, 1);
  assert.equal(cache.size, 1);
  cache.set('key-1', tensor, { tenantId: 'b', contentHash: 'h2', paramsHash: 'p2', requestId: 'r2' });
  assert.equal(cache.collisions.length, 1);
  assert.equal(cache.collisions[0].previousOwner.tenantId, 'a');
  assert.equal(cache.collisions[0].nextOwner.tenantId, 'b');
  assert.equal(cache.delete('key-1'), true);
  assert.equal(cache.has('key-1'), false);
});

test('request keys are tenant/request/params scoped; batch keys collapse all requests', () => {
  const meta = { imageId: 'img', tenantId: 't', width: 64, height: 48, channels: 3, contentHash: 'c'.repeat(64) };
  const specA = normalizeResizeSpec({ strategy: 'fit', target: { width: 32, height: 32 } });
  const specB = normalizeResizeSpec({ strategy: 'fit', target: { width: 16, height: 16 } });

  const keyA = buildRequestCacheKey({ tenantId: 'tenant-a', requestId: 'req-1', meta, spec: specA });
  const keySameRequestOtherTenant = buildRequestCacheKey({ tenantId: 'tenant-b', requestId: 'req-1', meta, spec: specA });
  const keyDifferentParams = buildRequestCacheKey({ tenantId: 'tenant-a', requestId: 'req-1', meta, spec: specB });
  assert.match(keyA, /^pp:tenant-a:req-1:/);
  assert.notEqual(keyA, keySameRequestOtherTenant);
  assert.notEqual(keyA, keyDifferentParams);

  const requestStrategy = requestScopedKeyStrategy();
  const batchStrategy = batchScopedKeyStrategy();
  const contextA = { request: { requestId: 'r1', tenantId: 'a' }, batch: { batchId: 'b1' }, meta, spec: specA };
  const contextB = { request: { requestId: 'r2', tenantId: 'b' }, batch: { batchId: 'b1' }, meta, spec: specA };
  assert.notEqual(requestStrategy.keyFor(contextA), requestStrategy.keyFor(contextB));
  assert.equal(batchStrategy.keyFor(contextA), batchStrategy.keyFor(contextB));
  assert.equal(batchStrategy.keyFor(contextA), 'batch-cache:b1');
});
