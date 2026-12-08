export const ERROR_CODES = Object.freeze({
  INVALID_METADATA: 'INVALID_METADATA',
  INVALID_RESIZE_SPEC: 'INVALID_RESIZE_SPEC',
  INVALID_PADDING: 'INVALID_PADDING',
  UNSUPPORTED_STRATEGY: 'UNSUPPORTED_STRATEGY',
  CROP_TOO_LARGE: 'CROP_TOO_LARGE',
  PAD_CANVAS_TOO_SMALL: 'PAD_CANVAS_TOO_SMALL',
  CHANNEL_MISMATCH: 'CHANNEL_MISMATCH',
  RESIZE_FAILED: 'RESIZE_FAILED',
  CROP_FAILED: 'CROP_FAILED',
  PAD_FAILED: 'PAD_FAILED',
  CACHE_KEY_FAILED: 'CACHE_KEY_FAILED',
  CACHE_READ_FAILED: 'CACHE_READ_FAILED',
  CACHE_WRITE_FAILED: 'CACHE_WRITE_FAILED',
  CACHE_OWNERSHIP_MISMATCH: 'CACHE_OWNERSHIP_MISMATCH',
  CANCELED: 'CANCELED',
  BATCH_EMPTY: 'BATCH_EMPTY',
  DUPLICATE_REQUEST_ID: 'DUPLICATE_REQUEST_ID',
  UNKNOWN_PIPELINE_ERROR: 'UNKNOWN_PIPELINE_ERROR',
});

export class PipelineError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PipelineError';
    this.code = code;
    this.details = details;
  }
}

export class CancellationError extends Error {
  constructor(message = 'Batch preprocessing canceled', details = {}) {
    super(message);
    this.name = 'AbortError';
    this.code = ERROR_CODES.CANCELED;
    this.details = details;
  }
}

export function isAbortError(error) {
  if (!error) return false;
  return (
    error.name === 'AbortError' ||
    error.code === 'ABORT_ERR' ||
    error.code === ERROR_CODES.CANCELED
  );
}
