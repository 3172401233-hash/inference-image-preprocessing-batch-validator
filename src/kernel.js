import { seedFromContentHash } from './hash.js';
import { Tensor } from './tensor.js';
import { CancellationError } from './errors.js';

/**
 * Fast deterministic preprocessing kernels.
 *
 * These produce byte-identical tensors to the reference kernels in
 * `imaging.js` (same seeded pattern, same nearest-neighbour mapping and the
 * same row/channel layout). They exist so the dynamic-batch path can avoid
 * per-pixel method calls and write directly into the shared batch canvas.
 * Every heavy loop honours an AbortSignal at row boundaries, so a cancelled
 * request never keeps grinding the CPU and never writes cache.
 */

export function pixelPhase(metadata) {
  return seedFromContentHash(metadata.contentHash) % 251;
}

export function buildCoordinateMap(sourceDimension, destinationDimension) {
  const map = new Int32Array(destinationDimension);
  for (let index = 0; index < destinationDimension; index += 1) {
    map[index] = Math.min(
      sourceDimension - 1,
      Math.floor((index * sourceDimension) / destinationDimension),
    );
  }
  return map;
}

export function throwIfAborted(signal, stage = 'kernel', requestId = null) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR')) {
    throw reason;
  }
  throw new CancellationError(
    `request ${requestId ?? ''} canceled at ${stage}`.trim(),
    { stage, requestId },
  );
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Nearest-neighbour resize into a fresh CHW Float32 tensor. Math mirrors
 * `renderResize` exactly; `options.signal` enables row-level cancellation and
 * `options.yieldEveryRows` (default 0 = no yields) chunked cooperative
 * scheduling for the async batch runtime.
 */
export async function renderResizedFast(metadata, plan, options = {}) {
  const signal = options.signal ?? null;
  const yieldEveryRows = options.yieldEveryRows ?? 0;
  const requestId = options.requestId ?? null;
  const { width: destinationWidth, height: destinationHeight } = plan.resized;
  const channels = metadata.channels;
  const phase = pixelPhase(metadata);
  const sourceX = buildCoordinateMap(metadata.width, destinationWidth);
  const sourceY = buildCoordinateMap(metadata.height, destinationHeight);
  const data = new Float32Array(channels * destinationHeight * destinationWidth);

  let rowsSinceYield = 0;
  for (let channel = 0; channel < channels; channel += 1) {
    for (let y = 0; y < destinationHeight; y += 1) {
      throwIfAborted(signal, 'resize', requestId);
      const sy = sourceY[y];
      const rowBase = (channel * destinationHeight + y) * destinationWidth;
      for (let x = 0; x < destinationWidth; x += 1) {
        const sx = sourceX[x];
        data[rowBase + x] = ((sx * 3 + sy * 5 + channel * 17 + phase) % 256) / 255;
      }
      rowsSinceYield += 1;
      if (yieldEveryRows > 0 && rowsSinceYield % yieldEveryRows === 0) {
        await yieldToEventLoop();
        throwIfAborted(signal, 'resize', requestId);
      }
    }
  }
  return new Tensor({ data, shape: [channels, destinationHeight, destinationWidth], dtype: 'float32' });
}

/**
 * Bulk row-copy crop. Identical bytes to `cropTensor` but uses typed-array
 * `set` (memmove) instead of per-element assignment.
 */
export function cropTensorFast(tensor, crop) {
  const [channels, height, width] = tensor.shape;
  const output = new Float32Array(channels * crop.height * crop.width);
  for (let channel = 0; channel < channels; channel += 1) {
    for (let row = 0; row < crop.height; row += 1) {
      const sourceOffset = (channel * height + crop.y + row) * width + crop.x;
      const targetOffset = (channel * crop.height + row) * crop.width;
      output.set(
        tensor.data.subarray(sourceOffset, sourceOffset + crop.width),
        targetOffset,
      );
    }
  }
  return new Tensor({ data: output, shape: [channels, crop.height, crop.width], dtype: 'float32' });
}

export function normalizeTensorFast(tensor, normalize) {
  if (!normalize) return tensor;
  const mean = normalize.mean ?? [0, 0, 0];
  const std = normalize.std ?? [1, 1, 1];
  const [channels, height, width] = tensor.shape;
  if (!Array.isArray(mean) || !Array.isArray(std) || mean.length !== channels || std.length !== channels) {
    throw new Error(`normalize.mean/std must have length ${channels}`);
  }
  const planeSize = height * width;
  const output = new Float32Array(tensor.data.length);
  for (let channel = 0; channel < channels; channel += 1) {
    const divisor = std[channel] === 0 ? 1 : std[channel];
    const offset = channel * planeSize;
    for (let index = 0; index < planeSize; index += 1) {
      output[offset + index] = (tensor.data[offset + index] - mean[channel]) / divisor;
    }
  }
  return new Tensor({ data: output, shape: tensor.shape, dtype: 'float32' });
}

export function placementFor(contentWidth, contentHeight, canvasWidth, canvasHeight, align = 'center') {
  let x;
  let y;
  if (align === 'top-left') {
    x = 0;
    y = 0;
  } else if (align === 'bottom-right') {
    x = canvasWidth - contentWidth;
    y = canvasHeight - contentHeight;
  } else {
    x = Math.floor((canvasWidth - contentWidth) / 2);
    y = Math.floor((canvasHeight - contentHeight) / 2);
  }
  return Object.freeze({ x, y, width: contentWidth, height: contentHeight });
}

/**
 * Default in-process content renderer used by the batch processor. Produces
 * the cacheable pre-padding content tensor (resize -> crop -> normalize).
 */
export function createInlineRenderer({ yieldEveryRows = 16 } = {}) {
  return async function inlineRenderer({ meta, plan, normalize = null, signal = null, requestId = null }) {
    let content = await renderResizedFast(meta, plan, { signal, requestId, yieldEveryRows });
    if (plan.crop) {
      throwIfAborted(signal, 'crop', requestId);
      content = cropTensorFast(content, plan.crop);
    }
    if (normalize) {
      throwIfAborted(signal, 'normalize', requestId);
      content = normalizeTensorFast(content, normalize);
    }
    return content;
  };
}

export const inlineContentRenderer = createInlineRenderer({ yieldEveryRows: 16 });

/**
 * Fused batch assembly: every request's content is written directly into its
 * slot of one shared BCHW buffer; padding is the zero-initialised buffer
 * (or a per-slot fill for non-zero pad values). Returns the batch/mask
 * tensors plus zero-copy per-request CHW views and ROIs.
 */
export function assembleFused(entries, canvas) {
  const batchSize = entries.length;
  const channels = canvas.channels;
  const canvasHeight = canvas.height;
  const canvasWidth = canvas.width;
  const slotLength = channels * canvasHeight * canvasWidth;
  const batchData = new Float32Array(batchSize * slotLength);
  const maskData = new Uint8Array(batchSize * canvasHeight * canvasWidth);
  const placements = [];

  entries.forEach((entry, batchIndex) => {
    const { content, align = 'center', padValue = 0 } = entry;
    const [contentChannels, contentHeight, contentWidth] = content.shape;
    if (contentChannels !== channels) {
      throw new Error(
        `channel mismatch in fused assembly: content ${contentChannels} vs canvas ${channels}`,
      );
    }
    if (contentWidth > canvasWidth || contentHeight > canvasHeight) {
      throw new RangeError(
        `content ${contentWidth}x${contentHeight} does not fit canvas ${canvasWidth}x${canvasHeight}`,
      );
    }
    const roi = placementFor(contentWidth, contentHeight, canvasWidth, canvasHeight, align);
    const slotStart = batchIndex * slotLength;
    if (padValue !== 0) {
      batchData.fill(padValue, slotStart, slotStart + slotLength);
    }

    for (let channel = 0; channel < channels; channel += 1) {
      for (let row = 0; row < contentHeight; row += 1) {
        const sourceOffset = (channel * contentHeight + row) * contentWidth;
        const targetOffset = slotStart + (channel * canvasHeight + roi.y + row) * canvasWidth + roi.x;
        batchData.set(
          content.data.subarray(sourceOffset, sourceOffset + contentWidth),
          targetOffset,
        );
      }
    }
    const maskSlotStart = batchIndex * canvasHeight * canvasWidth;
    for (let row = 0; row < contentHeight; row += 1) {
      maskData.fill(
        1,
        maskSlotStart + (roi.y + row) * canvasWidth + roi.x,
        maskSlotStart + (roi.y + row) * canvasWidth + roi.x + contentWidth,
      );
    }

    placements.push({
      roi,
      padded: new Tensor({
        data: batchData.subarray(slotStart, slotStart + slotLength),
        shape: [channels, canvasHeight, canvasWidth],
        dtype: 'float32',
      }),
      mask: new Tensor({
        data: maskData.subarray(maskSlotStart, maskSlotStart + canvasHeight * canvasWidth),
        shape: [1, canvasHeight, canvasWidth],
        dtype: 'uint8',
      }),
    });
  });

  return {
    tensor: new Tensor({
      data: batchData,
      shape: [batchSize, channels, canvasHeight, canvasWidth],
      dtype: 'float32',
    }),
    mask: new Tensor({
      data: maskData,
      shape: [batchSize, 1, canvasHeight, canvasWidth],
      dtype: 'uint8',
    }),
    placements,
  };
}
