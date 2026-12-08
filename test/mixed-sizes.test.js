import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runValidation,
  PreprocessCache,
  normalizeResizeSpec,
  planResize,
  renderCanonicalContent,
} from '../src/index.js';
import { mixedBatch, MIXED_EXPECTED_ROI, makeRequest } from './helpers.js';

test('mixed-size batch is resized per request and padded onto one shared canvas', async () => {
  const cache = new PreprocessCache();
  const run = await runValidation({ batch: mixedBatch(), padding: { align: 'center', value: 0 }, cache });
  const { result, report } = run;

  assert.equal(result.status, 'completed');
  assert.equal(result.summary.fulfilled, 5);
  assert.deepEqual(result.canvas, { width: 224, height: 224, channels: 3 });
  assert.deepEqual(result.batchTensor.shape, [5, 3, 224, 224]);
  assert.deepEqual(result.maskTensor.shape, [5, 1, 224, 224]);

  for (const item of result.items) {
    assert.deepEqual({ ...item.roi }, MIXED_EXPECTED_ROI[item.requestId], `ROI for ${item.requestId}`);
    assert.deepEqual(item.padded.shape, [3, 224, 224], `padded shape for ${item.requestId}`);
    const validPixels = item.mask.data.reduce((sum, value) => sum + value, 0);
    assert.equal(validPixels, item.roi.width * item.roi.height, `mask area for ${item.requestId}`);

    const request = mixedBatch().requests.find((candidate) => candidate.requestId === item.requestId);
    const spec = normalizeResizeSpec(request.resize);
    const canonicalPlan = planResize(item.meta, spec);
    const expectedContent = renderCanonicalContent(request, item.meta, canonicalPlan);
    assert.equal(item.content.checksum(), expectedContent.checksum(), `content bytes for ${item.requestId}`);
  }

  const small = result.items.find((item) => item.requestId === 'mix-small');
  assert.equal(small.padded.data[0], 0, 'top-left padding corner is zero');
  const roiPixelIndex = (0 * 224 + (small.roi.y + 1)) * 224 + (small.roi.x + 1);
  assert.notEqual(small.padded.data[roiPixelIndex], 0, 'pixel inside valid ROI carries content');

  assert.equal(report.wrongSizes.length, 0);
  assert.equal(report.cachePollution.length, 0);
  assert.equal(report.failures.length, 0);
  assert.equal(run.recoveryActions.length, 0);
});

test('the same mixed batch is deterministic and warm cache serves every request by key', async () => {
  const first = await runValidation({ batch: mixedBatch(), padding: { align: 'center' }, cache: new PreprocessCache() });
  const second = await runValidation({ batch: mixedBatch(), padding: { align: 'center' }, cache: new PreprocessCache() });
  assert.equal(second.result.batchTensor.checksum(), first.result.batchTensor.checksum());

  const sharedCache = new PreprocessCache();
  await runValidation({ batch: mixedBatch(), padding: { align: 'center' }, cache: sharedCache });
  const warm = await runValidation({ batch: mixedBatch(), padding: { align: 'center' }, cache: sharedCache });
  assert.equal(warm.result.summary.cacheHits, 5);
  assert.equal(warm.result.summary.cacheStored, 0);
  assert.equal(warm.result.batchTensor.checksum(), first.result.batchTensor.checksum());
  assert.equal(warm.report.cachePollution.length, 0);
});

test('explicit canvas and top-left alignment place small contents without distortion', async () => {
  const batch = {
    batchId: 'align-batch',
    requests: [
      makeRequest({
        requestId: 'top-left-small',
        image: { imageId: 'align-img', tenantId: 'tenant-a', width: 40, height: 40 },
        resize: { strategy: 'fit', target: { width: 10, height: 10 } },
      }),
    ],
  };
  const topLeft = await runValidation({
    batch,
    padding: { align: 'top-left', canvas: { width: 20, height: 20 } },
    cache: new PreprocessCache(),
  });
  assert.deepEqual(topLeft.result.canvas, { width: 20, height: 20, channels: 3 });
  assert.deepEqual(topLeft.result.items[0].roi, { x: 0, y: 0, width: 10, height: 10 });

  const centered = await runValidation({
    batch,
    padding: { align: 'center', canvas: { width: 20, height: 20 } },
    cache: new PreprocessCache(),
  });
  assert.deepEqual(centered.result.items[0].roi, { x: 5, y: 5, width: 10, height: 10 });
});

test('different channel counts in one batch are reported as a per-request pad failure', async () => {
  const batch = {
    batchId: 'channel-batch',
    requests: [
      makeRequest({ requestId: 'rgb', image: { imageId: 'rgb-img', tenantId: 't', width: 16, height: 16, channels: 3 } }),
      makeRequest({ requestId: 'gray', image: { imageId: 'gray-img', tenantId: 't', width: 16, height: 16, channels: 1 } }),
    ],
  };
  const run = await runValidation({ batch, cache: new PreprocessCache() });
  assert.equal(run.result.status, 'partial');
  const gray = run.result.items.find((item) => item.requestId === 'gray');
  assert.equal(gray.status, 'rejected');
  assert.equal(gray.error.code, 'CHANNEL_MISMATCH');
  assert.equal(run.result.summary.fulfilled, 1);
});
