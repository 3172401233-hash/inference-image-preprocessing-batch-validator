import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planResize,
  normalizeMetadata,
  comparePlans,
  createAspectLeakPlanner,
  ERROR_CODES,
} from '../src/index.js';

const meta = (width, height, contentHash = 'hash') => ({ width, height, channels: 3, contentHash });

test('min_edge scales the short side uniformly for landscape and portrait images', () => {
  const landscape = planResize(meta(1920, 1080), { strategy: 'min_edge', shortSide: 256 });
  assert.equal(landscape.resized.width, 455);
  assert.equal(landscape.resized.height, 256);
  assert.equal(landscape.content.width, 455);
  assert.equal(landscape.content.height, 256);
  assert.equal(landscape.scale.uniform, true);
  assert.equal(landscape.aspectPreservedAtResize, true);
  assert.ok(Math.abs(landscape.resized.aspect - 16 / 9) <= landscape.aspectTolerance);

  const portrait = planResize(meta(1080, 1920), { strategy: 'min_edge', shortSide: 224 });
  assert.equal(portrait.resized.width, 224);
  assert.equal(portrait.resized.height, 398);
  assert.equal(portrait.aspectPreservedAtResize, true);
  assert.ok(Math.abs(portrait.resized.aspect - 9 / 16) <= portrait.aspectTolerance);
});

test('fit scales inside target bounds and leaves letterboxing to batch padding', () => {
  const plan = planResize(meta(320, 240), { strategy: 'fit', target: { width: 224, height: 224 } });
  assert.equal(plan.resized.width, 224);
  assert.equal(plan.resized.height, 168);
  assert.equal(plan.crop, null);
  assert.equal(plan.content.width, 224);
  assert.equal(plan.content.height, 168);
});

test('cover scales beyond target and center-crops to the target', () => {
  const plan = planResize(meta(800, 600), { strategy: 'cover', target: { width: 128, height: 128 } });
  assert.equal(plan.resized.width, 171);
  assert.equal(plan.resized.height, 128);
  assert.deepEqual(plan.crop, { mode: 'center', x: 21, y: 0, width: 128, height: 128 });
  assert.equal(plan.content.width, 128);
  assert.equal(plan.content.height, 128);
});

test('stretch uses independent axes and explicitly does not preserve aspect', () => {
  const plan = planResize(meta(800, 600), { strategy: 'stretch', target: { width: 100, height: 200 } });
  assert.equal(plan.resized.width, 100);
  assert.equal(plan.resized.height, 200);
  assert.equal(plan.scale.uniform, false);
  assert.equal(plan.aspectPreservedAtResize, false);
});

test('explicit center and top-left crops are positioned correctly', () => {
  const center = planResize(meta(100, 100), {
    strategy: 'fit',
    target: { width: 100, height: 100 },
    crop: { mode: 'center', size: { width: 40, height: 20 } },
  });
  assert.deepEqual(center.crop, { mode: 'center', x: 30, y: 40, width: 40, height: 20 });

  const topLeft = planResize(meta(100, 100), {
    strategy: 'fit',
    target: { width: 100, height: 100 },
    crop: { mode: 'top-left', size: { width: 40, height: 20 } },
  });
  assert.deepEqual(topLeft.crop, { mode: 'top-left', x: 0, y: 0, width: 40, height: 20 });
});

test('invalid specs and oversized crops raise typed errors', () => {
  assert.throws(
    () => planResize(meta(100, 100), { strategy: 'min_edge' }),
    (error) => error.code === ERROR_CODES.INVALID_RESIZE_SPEC,
  );
  assert.throws(
    () => planResize(meta(100, 100), { strategy: 'unknown' }),
    (error) => error.code === ERROR_CODES.UNSUPPORTED_STRATEGY,
  );
  assert.throws(
    () =>
      planResize(meta(100, 100), {
        strategy: 'fit',
        target: { width: 50, height: 50 },
        crop: { mode: 'center', size: { width: 60, height: 60 } },
      }),
    (error) => error.code === ERROR_CODES.CROP_TOO_LARGE,
  );
  assert.throws(
    () => normalizeMetadata({ imageId: 'bad', tenantId: 't', width: 0, height: 10 }),
    (error) => error.code === ERROR_CODES.INVALID_METADATA,
  );
  assert.throws(
    () => normalizeMetadata({ imageId: 'bad', tenantId: 't', width: 10, height: 10, channels: 2 }),
    (error) => error.code === ERROR_CODES.INVALID_METADATA,
  );
});

test('planResize is pure: repeated calls equal and input spec is not mutated', () => {
  const spec = {
    strategy: 'min_edge',
    shortSide: 256,
    crop: { mode: 'center', size: { width: 224, height: 224 } },
  };
  const specSnapshot = JSON.stringify(spec);
  const metadata = meta(1920, 1080);
  const first = planResize(metadata, spec);
  const second = planResize(metadata, spec);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(spec), specSnapshot);
  assert.equal(spec.crop.size.width, 224);
  assert.equal(comparePlans(first, second).length, 0);
});

test('aspect-leak planner reproduces cross-request ratio override and reset heals it', () => {
  const leaky = createAspectLeakPlanner();
  const landscape = meta(1920, 1080, 'land');
  const portrait = meta(1080, 1920, 'port');
  const writerSpec = { strategy: 'min_edge', shortSide: 256 };
  const victimSpec = { strategy: 'fit', target: { width: 224, height: 224 } };

  const writerPlan = leaky(landscape, writerSpec, { requestId: 'min-edge-writer' });
  assert.equal(writerPlan.content.width, 455);
  assert.equal(writerPlan.leak, null);

  const victimPlan = leaky(portrait, victimSpec, { requestId: 'fit-victim' });
  assert.equal(victimPlan.leak.kind, 'aspect-ratio-override');
  assert.equal(victimPlan.leak.writerRequestId, 'min-edge-writer');
  assert.equal(victimPlan.content.width, 126);
  assert.equal(victimPlan.content.height, 71);
  assert.equal(victimPlan.aspectPreservedAtResize, false);

  const canonicalVictim = planResize(portrait, victimSpec);
  assert.equal(canonicalVictim.content.width, 126);
  assert.equal(canonicalVictim.content.height, 224);
  assert.ok(comparePlans(victimPlan, canonicalVictim).length > 0);

  leaky.reset();
  const healed = leaky(portrait, victimSpec, { requestId: 'fit-victim-2' });
  assert.equal(healed.leak, null);
  assert.equal(healed.content.width, 126);
  assert.equal(healed.content.height, 224);
});
