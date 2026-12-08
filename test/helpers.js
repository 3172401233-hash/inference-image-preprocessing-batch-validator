import { once } from 'node:events';

export function makeRequest(overrides = {}) {
  return {
    requestId: 'req-1',
    tenantId: 'tenant-a',
    image: { imageId: 'img-base', tenantId: 'tenant-a', width: 100, height: 80, channels: 3 },
    resize: { strategy: 'fit', target: { width: 64, height: 64 } },
    ...overrides,
  };
}

/**
 * Mixed-size, mixed-strategy batch used by the size-matrix tests:
 * landscape min_edge+crop, portrait min_edge+crop, 4:3 fit, square fit,
 * and a small 4:3 stretch.
 */
export function mixedBatch() {
  return {
    batchId: 'mixed-sizes-batch',
    requests: [
      {
        requestId: 'mix-landscape',
        tenantId: 'tenant-alpha',
        image: { imageId: 'img-landscape', width: 1920, height: 1080, channels: 3 },
        resize: {
          strategy: 'min_edge',
          shortSide: 256,
          crop: { mode: 'center', size: { width: 224, height: 224 } },
        },
      },
      {
        requestId: 'mix-portrait',
        tenantId: 'tenant-alpha',
        image: { imageId: 'img-portrait', width: 1080, height: 1920, channels: 3 },
        resize: {
          strategy: 'min_edge',
          shortSide: 256,
          crop: { mode: 'center', size: { width: 224, height: 224 } },
        },
      },
      {
        requestId: 'mix-4x3',
        tenantId: 'tenant-beta',
        image: { imageId: 'img-4x3', width: 800, height: 600, channels: 3 },
        resize: { strategy: 'fit', target: { width: 224, height: 224 } },
      },
      {
        requestId: 'mix-square',
        tenantId: 'tenant-beta',
        image: { imageId: 'img-square', width: 512, height: 512, channels: 3 },
        resize: { strategy: 'fit', target: { width: 224, height: 224 } },
      },
      {
        requestId: 'mix-small',
        tenantId: 'tenant-gamma',
        image: { imageId: 'img-small', width: 320, height: 240, channels: 3 },
        resize: { strategy: 'stretch', target: { width: 160, height: 120 } },
      },
    ],
  };
}

export const MIXED_EXPECTED_ROI = Object.freeze({
  'mix-landscape': { x: 0, y: 0, width: 224, height: 224 },
  'mix-portrait': { x: 0, y: 0, width: 224, height: 224 },
  'mix-4x3': { x: 0, y: 28, width: 224, height: 168 },
  'mix-square': { x: 0, y: 0, width: 224, height: 224 },
  'mix-small': { x: 32, y: 52, width: 160, height: 120 },
});

export async function nextBusEvent(bus, type) {
  const [event] = await once(bus, type);
  return event;
}

export function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
