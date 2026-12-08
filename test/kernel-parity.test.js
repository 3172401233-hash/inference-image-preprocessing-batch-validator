import test from 'node:test';
import assert from 'node:assert/strict';

import {
  planResize,
  normalizeMetadata,
  createSourceImage,
  renderResize,
  cropTensor,
  normalizeTensor,
  composePadding,
  stackBatch,
  renderResizedFast,
  cropTensorFast,
  normalizeTensorFast,
  assembleFused,
  createInlineRenderer,
  WorkerKernelPool,
  createWorkerRenderer,
} from '../src/index.js';
import { SIZE_MATRIX } from '../src/load-profile.js';

function metadataFor(entry, index) {
  return normalizeMetadata({
    imageId: `img-${index}`,
    tenantId: 'tenant-parity',
    width: entry.width,
    height: entry.height,
    channels: 3,
    contentHash: `${(0x10000000 + index * 7919).toString(16).padStart(8, '0')}`.repeat(8),
  });
}

test('fast resize kernel is byte-identical to the reference kernel across the size matrix', async () => {
  for (let index = 0; index < SIZE_MATRIX.length; index += 1) {
    const entry = SIZE_MATRIX[index];
    const meta = metadataFor(entry, index);
    const plan = planResize(meta, entry.resize);
    const reference = renderResize(createSourceImage(meta), plan);
    const fast = await renderResizedFast(meta, plan, { yieldEveryRows: 0 });
    assert.equal(fast.shape.join(','), reference.shape.join(','), `shape for ${entry.key}`);
    assert.ok(
      Buffer.from(fast.data.buffer, fast.data.byteOffset, fast.data.byteLength).equals(
        Buffer.from(reference.data.buffer, reference.data.byteOffset, reference.data.byteLength),
      ),
      `resize bytes for ${entry.key}`,
    );
    if (plan.crop) {
      const refCropped = cropTensor(reference, plan.crop);
      const fastCropped = cropTensorFast(fast, plan.crop);
      assert.equal(fastCropped.checksum(), refCropped.checksum(), `crop bytes for ${entry.key}`);
    }
  }
});

test('fast normalize matches the reference normalize', () => {
  const tensor = renderResize(createSourceImage(metadataFor(SIZE_MATRIX[2], 2)), planResize(metadataFor(SIZE_MATRIX[2], 2), SIZE_MATRIX[2].resize));
  const normalize = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] };
  assert.equal(normalizeTensorFast(tensor, normalize).checksum(), normalizeTensor(tensor, normalize).checksum());
});

test('fused assembly is byte-identical to composePadding plus stackBatch with mixed alignment', () => {
  const cases = [
    { align: 'center', padValue: 0 },
    { align: 'top-left', padValue: 0 },
    { align: 'bottom-right', padValue: 7 },
  ];
  for (const config of cases) {
    const contents = [];
    const entries = [];
    const referencePadded = [];
    for (let index = 0; index < SIZE_MATRIX.length; index += 1) {
      const entry = SIZE_MATRIX[index];
      const meta = metadataFor(entry, index);
      const plan = planResize(meta, entry.resize);
      let content = renderResize(createSourceImage(meta), plan);
      if (plan.crop) content = cropTensor(content, plan.crop);
      contents.push(content);
      entries.push({ content, align: config.align, padValue: config.padValue });
      referencePadded.push(
        composePadding(content, { canvasWidth: 224, canvasHeight: 224, align: config.align, padValue: config.padValue }),
      );
    }
    const fused = assembleFused(entries, { width: 224, height: 224, channels: 3 });
    const stacked = stackBatch(referencePadded.map((placed) => ({ padded: placed.tensor, mask: placed.mask })));
    assert.equal(fused.tensor.checksum(), stacked.tensor.checksum(), `batch bytes ${config.align}/${config.padValue}`);
    assert.equal(fused.mask.checksum(), stacked.mask.checksum(), `mask bytes ${config.align}/${config.padValue}`);
    fused.placements.forEach((placement, index) => {
      assert.equal(placement.padded.checksum(), referencePadded[index].tensor.checksum(), `per-request view ${index}`);
      assert.deepEqual({ ...placement.roi }, referencePadded[index].roi);
      assert.equal(placement.mask.checksum(), referencePadded[index].mask.checksum());
    });
  }
});

test('inline renderer produces the canonical cached content including crop and normalize', async () => {
  const entry = SIZE_MATRIX[0];
  const meta = metadataFor(entry, 0);
  const plan = planResize(meta, entry.resize);
  const normalize = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] };
  const request = { resize: entry.resize, normalize };
  const rendered = await createInlineRenderer({ yieldEveryRows: 0 })({ meta, plan, normalize: request.normalize });
  const canonical = (() => {
    let tensor = renderResize(createSourceImage(meta), plan);
    if (plan.crop) tensor = cropTensor(tensor, plan.crop);
    return normalizeTensor(tensor, normalize);
  })();
  assert.equal(rendered.checksum(), canonical.checksum());
});

test('worker pool renderer returns byte-identical content and drains cleanly', async () => {
  const pool = new WorkerKernelPool({ size: 2 });
  const renderer = createWorkerRenderer(pool);
  try {
    for (let index = 0; index < SIZE_MATRIX.length; index += 1) {
      const entry = SIZE_MATRIX[index];
      const meta = metadataFor(entry, index + 100);
      const plan = planResize(meta, entry.resize);
      const workerContent = await renderer({ meta, plan, normalize: null, requestId: `w-${index}` });
      let canonical = renderResize(createSourceImage(meta), plan);
      if (plan.crop) canonical = cropTensor(canonical, plan.crop);
      assert.equal(workerContent.checksum(), canonical.checksum(), `worker content ${entry.key}`);
    }
    assert.equal(pool.snapshot().failedJobs, 0);
  } finally {
    await pool.close();
  }
  assert.equal(pool.workers.length, 0);
});
