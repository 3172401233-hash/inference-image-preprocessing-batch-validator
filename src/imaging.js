import { seedFromContentHash } from './hash.js';
import { Tensor } from './tensor.js';
import { PipelineError, ERROR_CODES } from './errors.js';

/**
 * Deterministic synthetic source image. No encoded image is decoded and no
 * vision model runs: pixel values are a structured pattern seeded by the
 * metadata content hash, so tensors are reproducible and cache-checkable.
 */
export function createSourceImage(metadata) {
  const seed = seedFromContentHash(metadata.contentHash);
  return Object.freeze({
    metadata,
    width: metadata.width,
    height: metadata.height,
    channels: metadata.channels,
    seed,
    sample(x, y, channel) {
      const phase = seed % 251;
      const value = (x * 3 + y * 5 + channel * 17 + phase) % 256;
      return value / 255;
    },
  });
}

/**
 * Nearest-neighbor resize with top-left-anchored coordinate mapping. The
 * mapping is intentionally simple and exact so geometry bugs show up as
 * both dimension and checksum mismatches.
 */
export function renderResize(source, plan) {
  const { width: destinationWidth, height: destinationHeight } = plan.resized;
  const channels = source.channels;
  const data = new Float32Array(channels * destinationHeight * destinationWidth);
  for (let channel = 0; channel < channels; channel += 1) {
    for (let y = 0; y < destinationHeight; y += 1) {
      const sourceY = Math.min(source.height - 1, Math.floor((y * source.height) / destinationHeight));
      for (let x = 0; x < destinationWidth; x += 1) {
        const sourceX = Math.min(source.width - 1, Math.floor((x * source.width) / destinationWidth));
        const index = (channel * destinationHeight + y) * destinationWidth + x;
        data[index] = source.sample(sourceX, sourceY, channel);
      }
    }
  }
  return new Tensor({ data, shape: [channels, destinationHeight, destinationWidth], dtype: 'float32' });
}

export function cropTensor(tensor, crop) {
  const [channels, height, width] = tensor.shape;
  const output = new Float32Array(channels * crop.height * crop.width);
  for (let channel = 0; channel < channels; channel += 1) {
    for (let y = 0; y < crop.height; y += 1) {
      const sourceRow = (channel * height + crop.y + y) * width + crop.x;
      const targetRow = (channel * crop.height + y) * crop.width;
      for (let x = 0; x < crop.width; x += 1) {
        output[targetRow + x] = tensor.data[sourceRow + x];
      }
    }
  }
  return new Tensor({ data: output, shape: [channels, crop.height, crop.width], dtype: 'float32' });
}

export function normalizeTensor(tensor, normalize) {
  if (!normalize) return tensor;
  const mean = normalize.mean ?? [0, 0, 0];
  const std = normalize.std ?? [1, 1, 1];
  const [channels] = tensor.shape;
  if (!Array.isArray(mean) || !Array.isArray(std) || mean.length !== channels || std.length !== channels) {
    throw new PipelineError(
      ERROR_CODES.INVALID_RESIZE_SPEC,
      `normalize.mean/std must have length ${channels} (tensor channels)`,
      { channels, mean, std },
    );
  }
  const [, height, width] = tensor.shape;
  const planeSize = height * width;
  const output = new Float32Array(tensor.data.length);
  for (let channel = 0; channel < channels; channel += 1) {
    const divisor = std[channel] === 0 ? 1 : std[channel];
    for (let index = 0; index < planeSize; index += 1) {
      const position = channel * planeSize + index;
      output[position] = (tensor.data[position] - mean[channel]) / divisor;
    }
  }
  return new Tensor({ data: output, shape: tensor.shape, dtype: 'float32' });
}

/**
 * Places one request's content tensor onto the shared batch canvas. The
 * canvas dimensions are decided by the batch (max content size or explicit
 * padding target); placement and fill value are per-request overridable.
 * Returns the padded CHW tensor plus a valid-region mask and ROI.
 */
export function composePadding(content, { canvasWidth, canvasHeight, align = 'center', padValue = 0 }) {
  const [channels, contentHeight, contentWidth] = content.shape;
  if (canvasWidth < contentWidth || canvasHeight < contentHeight) {
    throw new PipelineError(
      ERROR_CODES.PAD_CANVAS_TOO_SMALL,
      `canvas ${canvasWidth}x${canvasHeight} cannot hold content ${contentWidth}x${contentHeight}`,
      { canvas: { width: canvasWidth, height: canvasHeight }, content: { width: contentWidth, height: contentHeight } },
    );
  }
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

  const padded = new Float32Array(channels * canvasHeight * canvasWidth).fill(padValue);
  const mask = new Uint8Array(canvasHeight * canvasWidth);
  for (let channel = 0; channel < channels; channel += 1) {
    for (let row = 0; row < contentHeight; row += 1) {
      const sourceOffset = (channel * contentHeight + row) * contentWidth;
      const targetOffset = (channel * canvasHeight + (y + row)) * canvasWidth + x;
      padded.set(content.data.subarray(sourceOffset, sourceOffset + contentWidth), targetOffset);
    }
  }
  for (let row = 0; row < contentHeight; row += 1) {
    mask.fill(1, (y + row) * canvasWidth + x, (y + row) * canvasWidth + x + contentWidth);
  }

  return {
    tensor: new Tensor({ data: padded, shape: [channels, canvasHeight, canvasWidth], dtype: 'float32' }),
    mask: new Tensor({ data: mask, shape: [1, canvasHeight, canvasWidth], dtype: 'uint8' }),
    roi: Object.freeze({ x, y, width: contentWidth, height: contentHeight }),
  };
}

/**
 * Stacks per-request padded CHW tensors into one BCHW batch tensor and the
 * matching B1HW valid mask.
 */
export function stackBatch(placedItems) {
  const batchSize = placedItems.length;
  const [channels, canvasHeight, canvasWidth] = placedItems[0].padded.shape;
  const batchData = new Float32Array(batchSize * channels * canvasHeight * canvasWidth);
  const maskData = new Uint8Array(batchSize * canvasHeight * canvasWidth);
  placedItems.forEach((item, batchIndex) => {
    const tensorOffset = batchIndex * channels * canvasHeight * canvasWidth;
    batchData.set(item.padded.data, tensorOffset);
    const maskOffset = batchIndex * canvasHeight * canvasWidth;
    maskData.set(item.mask.data, maskOffset);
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
  };
}
