import { PipelineError, ERROR_CODES } from './errors.js';
import { positiveInteger } from './metadata.js';

export const RESIZE_STRATEGIES = Object.freeze(['min_edge', 'fit', 'cover', 'stretch']);

export function roundDimension(value) {
  return Math.max(1, Math.round(value));
}

export function aspectTolerance(width, height) {
  return 1 / Math.max(width, height) + 1e-6;
}

/**
 * Normalizes the per-request resize/crop spec. Never mutates the caller's
 * object: every request gets its own frozen spec, which is the root-cause
 * fix for cross-request aspect-ratio override.
 */
export function normalizeResizeSpec(input = {}) {
  if (!input || typeof input !== 'object') {
    throw new PipelineError(ERROR_CODES.INVALID_RESIZE_SPEC, 'resize spec must be an object');
  }
  const strategy = input.strategy ?? 'fit';
  if (!RESIZE_STRATEGIES.includes(strategy)) {
    throw new PipelineError(
      ERROR_CODES.UNSUPPORTED_STRATEGY,
      `unsupported resize strategy ${JSON.stringify(strategy)}, expected one of ${RESIZE_STRATEGIES.join(', ')}`,
      { strategy },
    );
  }
  const spec = { strategy };

  if (input.target !== undefined) {
    if (!input.target || typeof input.target !== 'object') {
      throw new PipelineError(ERROR_CODES.INVALID_RESIZE_SPEC, 'resize.target must be { width, height }');
    }
    spec.target = Object.freeze({
      width: positiveInteger(input.target.width, 'resize.target.width'),
      height: positiveInteger(input.target.height, 'resize.target.height'),
    });
  }

  if (input.shortSide !== undefined) {
    spec.shortSide = positiveInteger(input.shortSide, 'resize.shortSide');
  }

  if (strategy === 'min_edge' && spec.shortSide === undefined) {
    throw new PipelineError(
      ERROR_CODES.INVALID_RESIZE_SPEC,
      "strategy 'min_edge' requires resize.shortSide (positive integer)",
    );
  }
  if ((strategy === 'fit' || strategy === 'cover' || strategy === 'stretch') && spec.target === undefined) {
    throw new PipelineError(
      ERROR_CODES.INVALID_RESIZE_SPEC,
      `strategy '${strategy}' requires resize.target { width, height }`,
    );
  }

  if (input.crop !== undefined && input.crop !== null) {
    const cropInput = typeof input.crop === 'string' ? { mode: input.crop } : input.crop;
    if (typeof cropInput !== 'object') {
      throw new PipelineError(ERROR_CODES.INVALID_RESIZE_SPEC, 'resize.crop must be an object or mode string');
    }
    const mode = cropInput.mode ?? 'center';
    if (!['none', 'center', 'top-left'].includes(mode)) {
      throw new PipelineError(ERROR_CODES.INVALID_RESIZE_SPEC, `crop.mode must be 'none', 'center' or 'top-left', got ${JSON.stringify(mode)}`);
    }
    const crop = { mode };
    const sizeSource = cropInput.size ?? cropInput.target;
    if (sizeSource !== undefined) {
      crop.size = Object.freeze({
        width: positiveInteger(sizeSource.width, 'crop.size.width'),
        height: positiveInteger(sizeSource.height, 'crop.size.height'),
      });
    }
    spec.crop = Object.freeze(crop);
  }

  return Object.freeze(spec);
}

/**
 * Pure resize geometry before cropping. The same source + spec always yields
 * the same scale and dimensions; no module-level or shared state is read.
 */
export function computeResized(metadata, spec) {
  const sourceWidth = metadata.width;
  const sourceHeight = metadata.height;
  switch (spec.strategy) {
    case 'stretch': {
      const { width: targetWidth, height: targetHeight } = spec.target;
      return {
        scale: Object.freeze({
          x: targetWidth / sourceWidth,
          y: targetHeight / sourceHeight,
          uniform: false,
        }),
        resized: Object.freeze({ width: targetWidth, height: targetHeight }),
      };
    }
    case 'min_edge': {
      const scale = spec.shortSide / Math.min(sourceWidth, sourceHeight);
      return {
        scale: Object.freeze({ x: scale, y: scale, uniform: true }),
        resized: Object.freeze({
          width: roundDimension(sourceWidth * scale),
          height: roundDimension(sourceHeight * scale),
        }),
      };
    }
    case 'fit': {
      const scale = Math.min(spec.target.width / sourceWidth, spec.target.height / sourceHeight);
      return {
        scale: Object.freeze({ x: scale, y: scale, uniform: true }),
        resized: Object.freeze({
          width: roundDimension(sourceWidth * scale),
          height: roundDimension(sourceHeight * scale),
        }),
      };
    }
    case 'cover': {
      const scale = Math.max(spec.target.width / sourceWidth, spec.target.height / sourceHeight);
      return {
        scale: Object.freeze({ x: scale, y: scale, uniform: true }),
        resized: Object.freeze({
          width: roundDimension(sourceWidth * scale),
          height: roundDimension(sourceHeight * scale),
        }),
      };
    }
    default:
      throw new PipelineError(ERROR_CODES.UNSUPPORTED_STRATEGY, `unsupported resize strategy: ${spec.strategy}`);
  }
}

/**
 * Resolves the optional crop rectangle inside the resized image. 'cover'
 * implies a center crop to the target unless an explicit crop is given.
 */
export function applyCrop(resized, spec) {
  const mode = spec.crop?.mode ?? (spec.strategy === 'cover' ? 'center' : 'none');
  if (mode === 'none') {
    return { crop: null, content: { width: resized.width, height: resized.height } };
  }
  const size = spec.crop?.size ?? spec.target;
  if (!size) {
    throw new PipelineError(
      ERROR_CODES.INVALID_RESIZE_SPEC,
      `crop mode '${mode}' requires crop.size or resize.target`,
    );
  }
  const cropWidth = positiveInteger(size.width, 'crop.width');
  const cropHeight = positiveInteger(size.height, 'crop.height');
  if (cropWidth > resized.width || cropHeight > resized.height) {
    throw new PipelineError(
      ERROR_CODES.CROP_TOO_LARGE,
      `crop ${cropWidth}x${cropHeight} does not fit inside resized ${resized.width}x${resized.height}`,
      { crop: { width: cropWidth, height: cropHeight }, resized: { width: resized.width, height: resized.height } },
    );
  }
  const x = mode === 'top-left' ? 0 : Math.floor((resized.width - cropWidth) / 2);
  const y = mode === 'top-left' ? 0 : Math.floor((resized.height - cropHeight) / 2);
  const crop = Object.freeze({ mode, x, y, width: cropWidth, height: cropHeight });
  return { crop, content: { width: cropWidth, height: cropHeight } };
}

/**
 * Canonical per-request resize/crop plan. This is the reference geometry
 * used by the validator to detect aspect-ratio override and wrong sizes.
 */
export function planResize(metadata, specInput = {}) {
  const spec = normalizeResizeSpec(specInput);
  const { scale, resized } = computeResized(metadata, spec);
  const { crop, content } = applyCrop(resized, spec);
  const sourceAspect = metadata.width / metadata.height;
  const resizedAspect = resized.width / resized.height;
  const tolerance = aspectTolerance(resized.width, resized.height);
  return Object.freeze({
    planner: 'planResize',
    strategy: spec.strategy,
    spec,
    source: Object.freeze({ width: metadata.width, height: metadata.height }),
    scale,
    resized: Object.freeze({ width: resized.width, height: resized.height, aspect: resizedAspect }),
    crop,
    content: Object.freeze({ width: content.width, height: content.height, aspect: content.width / content.height }),
    sourceAspect,
    aspectTolerance: tolerance,
    aspectPreservedAtResize: Math.abs(resizedAspect - sourceAspect) <= tolerance,
    leak: null,
  });
}

/**
 * Field-level comparison between the plan actually used by a request and the
 * canonical plan its own metadata/spec demand.
 */
export function comparePlans(actual, expected) {
  const mismatches = [];
  const add = (field, expectedValue, actualValue) => {
    if (JSON.stringify(expectedValue) !== JSON.stringify(actualValue)) {
      mismatches.push({ field, expected: expectedValue, actual: actualValue });
    }
  };
  add('strategy', expected.strategy, actual.strategy);
  add('resized.width', expected.resized.width, actual.resized?.width);
  add('resized.height', expected.resized.height, actual.resized?.height);
  add('content.width', expected.content.width, actual.content?.width);
  add('content.height', expected.content.height, actual.content?.height);
  add('crop', expected.crop, actual.crop ?? null);
  return mismatches;
}
