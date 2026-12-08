import { sha256Hex } from './hash.js';
import { normalizeMetadata } from './metadata.js';
import { normalizeResizeSpec, planResize } from './geometry.js';
import { renderCanonicalContent } from './validator.js';
import { composePadding } from './imaging.js';

/**
 * Deterministic mixed-size / mixed-aspect / mixed-strategy matrix. Every entry
 * stays inside the shared 224x224 validation canvas so outputs are directly
 * comparable; the source dimensions span landscape, portrait, square and
 * ultrawide ratios.
 */
export const SIZE_MATRIX = Object.freeze([
  { key: 'landscape-min-crop', width: 1920, height: 1080, resize: { strategy: 'min_edge', shortSide: 256, crop: { mode: 'center', size: { width: 224, height: 224 } } } },
  { key: 'portrait-min-crop', width: 1080, height: 1920, resize: { strategy: 'min_edge', shortSide: 256, crop: { mode: 'center', size: { width: 224, height: 224 } } } },
  { key: 'four-three-fit', width: 800, height: 600, resize: { strategy: 'fit', target: { width: 224, height: 224 } } },
  { key: 'square-fit', width: 512, height: 512, resize: { strategy: 'fit', target: { width: 224, height: 224 } } },
  { key: 'small-stretch', width: 320, height: 240, resize: { strategy: 'stretch', target: { width: 160, height: 120 } } },
  { key: 'widescreen-fit', width: 1280, height: 720, resize: { strategy: 'fit', target: { width: 224, height: 224 } } },
  { key: 'portrait-three-four-fit', width: 720, height: 960, resize: { strategy: 'fit', target: { width: 224, height: 224 } } },
  { key: 'four-three-fit-192', width: 640, height: 480, resize: { strategy: 'fit', target: { width: 192, height: 192 } } },
  { key: 'portrait-cover-crop', width: 480, height: 640, resize: { strategy: 'cover', target: { width: 224, height: 224 } } },
  { key: 'ultrawide-fit', width: 1536, height: 640, resize: { strategy: 'fit', target: { width: 224, height: 224 } } },
]);

export const DEFAULT_CANVAS = Object.freeze({ width: 224, height: 224, channels: 3 });

function contentHashFor(seed, index) {
  return sha256Hex(`image-preprocessing-load:${seed}:${index}`);
}

/**
 * Builds the main mixed-size, multi-tenant load. Request ids are prefixed
 * `normal-` so P99 measurements can isolate legitimate tenants from injected
 * adversaries.
 */
export function buildLoadProfile(options = {}) {
  const {
    tenantCount = 8,
    requestCount = 240,
    seed = 20261209,
    prefix = 'normal',
    canvas = DEFAULT_CANVAS,
    padAlign = 'center',
    padValue = 0,
    channels = 3,
  } = options;
  const tenants = Array.from({ length: tenantCount }, (_, index) => `tenant-${String(index).padStart(2, '0')}`);
  const requests = [];
  for (let index = 0; index < requestCount; index += 1) {
    const matrix = SIZE_MATRIX[index % SIZE_MATRIX.length];
    const tenantId = tenants[index % tenantCount];
    requests.push({
      requestId: `${prefix}-${String(index).padStart(5, '0')}`,
      tenantId,
      matrixKey: matrix.key,
      image: {
        imageId: `img-${matrix.key}-${index}`,
        tenantId,
        width: matrix.width,
        height: matrix.height,
        channels,
        contentHash: contentHashFor(seed, index),
      },
      resize: structuredCloneSafe(matrix.resize),
      pad: { align: padAlign, value: padValue },
    });
  }
  return {
    seed,
    canvas: { ...canvas },
    padding: { align: padAlign, value: padValue, canvas: { width: canvas.width, height: canvas.height } },
    tenants,
    requests,
  };
}

/**
 * Adversarial requests used for the P99 / cancellation / leak gates:
 *  - `heavy`: large intermediate geometry that keeps a kernel busy for longer;
 *  - `slow`: scripted slow stage (cancellable delay, still succeeds);
 *  - `cancel`: caller-controlled cancellations (controllers returned).
 */
export function buildAdversarialProfile(options = {}) {
  const { heavyCount = 24, slowCount = 8, cancelCount = 16, seed = 777 } = options;
  const heavy = [];
  for (let index = 0; index < heavyCount; index += 1) {
    heavy.push({
      requestId: `adv-heavy-${String(index).padStart(3, '0')}`,
      tenantId: 'tenant-adversary',
      kind: 'heavy',
      image: {
        imageId: `img-heavy-${index}`,
        tenantId: 'tenant-adversary',
        width: 2048,
        height: 1536,
        channels: 3,
        contentHash: sha256Hex(`adversary-heavy:${seed}:${index}`),
      },
      resize: {
        strategy: 'min_edge',
        shortSide: 384,
        crop: { mode: 'center', size: { width: 224, height: 224 } },
      },
      pad: { align: 'center', value: 0 },
    });
  }
  const slow = [];
  const slowEvents = [];
  for (let index = 0; index < slowCount; index += 1) {
    const requestId = `adv-slow-${String(index).padStart(3, '0')}`;
    slow.push({
      requestId,
      tenantId: 'tenant-slow',
      kind: 'slow',
      image: {
        imageId: `img-slow-${index}`,
        tenantId: 'tenant-slow',
        width: 640 + index * 16,
        height: 480 + index * 12,
        channels: 3,
        contentHash: sha256Hex(`adversary-slow:${seed}:${index}`),
      },
      resize: { strategy: 'fit', target: { width: 224, height: 224 } },
      pad: { align: 'center', value: 0 },
    });
    slowEvents.push({
      requestId,
      stage: 'render',
      delayMs: 25 + (index % 5) * 15,
      slowOnly: true,
    });
  }
  const cancel = [];
  const controllers = [];
  for (let index = 0; index < cancelCount; index += 1) {
    const controller = new AbortController();
    controllers.push(controller);
    cancel.push({
      request: {
        requestId: `adv-cancel-${String(index).padStart(3, '0')}`,
        tenantId: 'tenant-cancel',
        kind: 'cancel',
        image: {
          imageId: `img-cancel-${index}`,
          tenantId: 'tenant-cancel',
          width: 900 + index * 20,
          height: 700 + index * 14,
          channels: 3,
          contentHash: sha256Hex(`adversary-cancel:${seed}:${index}`),
        },
        resize: { strategy: 'fit', target: { width: 224, height: 224 } },
        pad: { align: 'center', value: 0 },
      },
      controller,
      cancelAfterMs: 1 + (index % 7),
    });
  }
  return { heavy, slow, slowEvents, cancel, controllers };
}

/**
 * Independently recomputes the canonical content and padded tensor for one
 * settled item and compares checksums. Returns a structured verdict instead
 * of throwing so the acceptance can aggregate every mismatch.
 */
export function verifyItemAgainstCanonical(item, request, padding = DEFAULT_CANVAS) {
  try {
    const metadataInput = { ...request.image, tenantId: request.tenantId ?? request.image?.tenantId };
    const meta = normalizeMetadata(metadataInput);
    const spec = normalizeResizeSpec(request.resize ?? {});
    const plan = planResize(meta, spec);
    const expectedContent = renderCanonicalContent(request, meta, plan);
    const contentOk = item.content?.checksum?.() === expectedContent.checksum();

    let paddedOk = true;
    let expectedPaddedChecksum = null;
    let actualPaddedChecksum = null;
    if (item.padded && padding?.width && padding?.height) {
      const pad = request.pad ?? {};
      const expected = composePadding(expectedContent, {
        canvasWidth: padding.width,
        canvasHeight: padding.height,
        align: pad.align ?? padding.align ?? 'center',
        padValue: pad.value ?? padding.value ?? 0,
      });
      expectedPaddedChecksum = expected.tensor.checksum();
      actualPaddedChecksum = item.padded.checksum();
      paddedOk = expectedPaddedChecksum === actualPaddedChecksum;
      const roi = item.roi ?? null;
      const expectedRoi = expected.roi;
      if (!roi || roi.x !== expectedRoi.x || roi.y !== expectedRoi.y || roi.width !== expectedRoi.width || roi.height !== expectedRoi.height) {
        return { ok: false, requestId: request.requestId, reason: 'roi-mismatch', expectedRoi, actualRoi: roi };
      }
    }

    if (!contentOk) {
      return {
        ok: false,
        requestId: request.requestId,
        reason: 'content-checksum-mismatch',
        expected: expectedContent.checksum(),
        actual: item.content?.checksum?.() ?? null,
      };
    }
    if (!paddedOk) {
      return { ok: false, requestId: request.requestId, reason: 'padded-checksum-mismatch', expectedPaddedChecksum, actualPaddedChecksum };
    }
    return { ok: true, requestId: request.requestId };
  } catch (error) {
    return { ok: false, requestId: request.requestId, reason: 'verifier-error', message: error?.message ?? String(error) };
  }
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}
