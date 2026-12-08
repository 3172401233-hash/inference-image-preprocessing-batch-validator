import { sha256Hex, stableStringify } from './hash.js';
import { PipelineError, ERROR_CODES } from './errors.js';

export const MAX_IMAGE_DIMENSION = 16384;

export function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new PipelineError(
      ERROR_CODES.INVALID_METADATA,
      `${name} must be a positive integer, received ${JSON.stringify(value)}`,
      { field: name, value },
    );
  }
  return number;
}

/**
 * Validates image metadata. The pipeline never decodes pixels: production
 * callers supply the real encoded-content hash; when absent the hash is
 * derived from the canonical metadata so synthetic tensors stay stable.
 */
export function normalizeMetadata(input) {
  if (!input || typeof input !== 'object') {
    throw new PipelineError(ERROR_CODES.INVALID_METADATA, 'image metadata must be an object');
  }
  const imageId = input.imageId ?? input.id;
  const tenantId = input.tenantId;
  if (typeof imageId !== 'string' || imageId.trim().length === 0) {
    throw new PipelineError(ERROR_CODES.INVALID_METADATA, 'image metadata.imageId must be a non-empty string');
  }
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new PipelineError(ERROR_CODES.INVALID_METADATA, 'image metadata.tenantId must be a non-empty string (multi-tenant isolation)');
  }
  const width = positiveInteger(input.width, 'width');
  const height = positiveInteger(input.height, 'height');
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new PipelineError(
      ERROR_CODES.INVALID_METADATA,
      `image dimensions must be <= ${MAX_IMAGE_DIMENSION}, received ${width}x${height}`,
      { width, height },
    );
  }
  const channels = input.channels === undefined ? 3 : Number(input.channels);
  if (!Number.isInteger(channels) || ![1, 3].includes(channels)) {
    throw new PipelineError(ERROR_CODES.INVALID_METADATA, `channels must be 1 or 3, received ${String(input.channels)}`);
  }
  const format = typeof input.format === 'string' && input.format.trim()
    ? input.format.trim().toLowerCase()
    : 'unknown';

  const metadata = {
    imageId: imageId.trim(),
    tenantId: tenantId.trim(),
    width,
    height,
    channels,
    format,
  };
  if (typeof input.contentHash === 'string' && input.contentHash.trim().length > 0) {
    metadata.contentHash = input.contentHash.trim().toLowerCase();
  } else {
    metadata.contentHash = sha256Hex(
      stableStringify({
        imageId: metadata.imageId,
        width,
        height,
        channels,
        format,
      }),
    );
  }
  return Object.freeze(metadata);
}
