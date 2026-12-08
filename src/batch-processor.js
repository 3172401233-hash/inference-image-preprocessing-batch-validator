import { randomUUID } from 'node:crypto';
import { PreprocessCache } from './cache.js';
import { PreprocessEventBus, EVENT_TYPES } from './events.js';
import { CancellationError, PipelineError, ERROR_CODES, isAbortError } from './errors.js';
import { normalizeMetadata, positiveInteger } from './metadata.js';
import { normalizeResizeSpec, planResize } from './geometry.js';
import {
  composePadding,
  stackBatch,
} from './imaging.js';
import { requestScopedKeyStrategy, ownerIdentityMatches, paramsFingerprint } from './keys.js';
import { createFaultInjector } from './faults.js';
import { inlineContentRenderer, assembleFused } from './kernel.js';
import { ResourceRegistry } from './resources.js';

const defaultScheduler = {
  yield: () => new Promise((resolve) => setImmediate(resolve)),
};

let batchSequence = 0;

export function normalizePaddingConfig(input = {}) {
  const padding = input ?? {};
  const align = padding.align ?? 'center';
  if (!['center', 'top-left', 'bottom-right'].includes(align)) {
    throw new PipelineError(
      ERROR_CODES.INVALID_PADDING,
      `padding.align must be 'center', 'top-left' or 'bottom-right', got ${JSON.stringify(align)}`,
    );
  }
  const value = padding.value ?? 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PipelineError(ERROR_CODES.INVALID_PADDING, 'padding.value must be a finite number');
  }
  const config = { value, align };
  if (padding.canvas === undefined || padding.canvas === 'max') {
    config.canvas = 'max';
  } else if (typeof padding.canvas === 'object' && padding.canvas !== null) {
    config.canvas = Object.freeze({
      width: positiveInteger(padding.canvas.width, 'padding.canvas.width'),
      height: positiveInteger(padding.canvas.height, 'padding.canvas.height'),
    });
  } else {
    throw new PipelineError(ERROR_CODES.INVALID_PADDING, "padding.canvas must be 'max' or { width, height }");
  }
  if (padding.width !== undefined) {
    config.width = positiveInteger(padding.width, 'padding.width');
  }
  if (padding.height !== undefined) {
    config.height = positiveInteger(padding.height, 'padding.height');
  }
  return Object.freeze(config);
}

function combineSignals(...signals) {
  const active = signals.filter(Boolean);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

function throwIfAborted(signal, stage, request) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error && isAbortError(reason)) throw reason;
  if (reason instanceof Error) {
    throw new CancellationError(`request ${request.requestId} canceled at stage ${stage}: ${reason.message}`, {
      stage,
      requestId: request.requestId,
      cause: reason.message,
    });
  }
  throw new CancellationError(`request ${request.requestId} canceled at stage ${stage}`, {
    stage,
    requestId: request.requestId,
  });
}

function resolveRequestPad(request, paddingConfig) {
  return {
    align: request.pad?.align ?? paddingConfig.align,
    value: request.pad?.value ?? paddingConfig.value,
  };
}

function computeBatchStatus(items) {
  const fulfilled = items.filter((item) => item.status === 'fulfilled').length;
  const rejected = items.filter((item) => item.status === 'rejected').length;
  const canceled = items.filter((item) => item.status === 'canceled').length;
  if (fulfilled === items.length) return 'completed';
  if (fulfilled === 0 && rejected === 0 && canceled > 0) return 'canceled';
  if (fulfilled === 0) return 'failed';
  return 'partial';
}

/**
 * Dynamic batch preprocessor.
 *
 * Stage 1 (per request): metadata -> cache key -> cache lookup ->
 * pure resize/crop geometry -> synthetic tensor -> normalize -> cache write.
 * Stage 2 (batch): resolve the shared canvas from all successful contents,
 * pad each request onto it, and stack BCHW + mask tensors.
 *
 * Cache stores the pre-padding content tensor, so cache ownership is
 * request/content scoped and independent of batch composition.
 */
export class DynamicBatchPreprocessor {
  constructor(options = {}) {
    this.cache = options.cache ?? new PreprocessCache({ name: options.cacheName ?? 'dynamic-batch-cache' });
    this.keyStrategy = options.keyStrategy ?? requestScopedKeyStrategy();
    this.planner = options.planner ?? planResize;
    this.bus = options.bus ?? new PreprocessEventBus();
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.collisionPolicy = options.collisionPolicy ?? 'reject';
    this.defaultFailureEvents = options.failureEvents ?? [];
    this.clock = options.clock ?? (() => Date.now());
    this.registry = options.registry ?? new ResourceRegistry({ name: options.registryName ?? 'batch-processor' });
    this.renderer = options.renderer ?? inlineContentRenderer;
    this.assembly = options.assembly ?? 'fused';
    if (!['reject', 'serve', 'isolate'].includes(this.collisionPolicy)) {
      throw new PipelineError(
        ERROR_CODES.INVALID_PADDING,
        `collisionPolicy must be 'reject', 'serve' or 'isolate', got ${JSON.stringify(this.collisionPolicy)}`,
      );
    }
    if (!['fused', 'stack'].includes(this.assembly)) {
      throw new PipelineError(ERROR_CODES.INVALID_PADDING, `assembly must be 'fused' or 'stack', got ${this.assembly}`);
    }
  }

  async processBatch(input = {}) {
    const batch = input.batch ?? input;
    if (!batch || !Array.isArray(batch.requests) || batch.requests.length === 0) {
      throw new PipelineError(ERROR_CODES.BATCH_EMPTY, 'batch.requests must be a non-empty array');
    }
    const batchId = batch.batchId ?? `batch-${this.clock()}-${++batchSequence}`;
    const seenRequestIds = new Set();
    for (const request of batch.requests) {
      if (!request || typeof request.requestId !== 'string' || request.requestId.trim() === 0) {
        throw new PipelineError(ERROR_CODES.BATCH_EMPTY, 'every request requires a non-empty string requestId');
      }
      if (seenRequestIds.has(request.requestId)) {
        throw new PipelineError(
          ERROR_CODES.DUPLICATE_REQUEST_ID,
          `duplicate requestId in batch ${batchId}: ${request.requestId}`,
          { requestId: request.requestId, batchId },
        );
      }
      seenRequestIds.add(request.requestId);
    }

    const paddingConfig = normalizePaddingConfig(input.padding ?? batch.padding ?? {});
    const signal = input.signal ?? null;
    const faults = createFaultInjector(input.failureEvents ?? this.defaultFailureEvents);
    const cache = input.cache ?? this.cache;
    const keyStrategy = input.keyStrategy ?? this.keyStrategy;
    const planner = input.planner ?? this.planner;
    const collisionPolicy = input.collisionPolicy ?? this.collisionPolicy;
    const registry = input.registry ?? this.registry;
    const renderer = input.renderer ?? this.renderer;
    const assembly = input.assembly ?? this.assembly;
    const startedAt = this.clock();
    const context = {
      batchId,
      batch,
      paddingConfig,
      signal,
      faults,
      cache,
      keyStrategy,
      planner,
      collisionPolicy,
      clock: this.clock,
      bus: this.bus,
      registry,
      renderer,
      assembly,
    };

    this.bus.publish(EVENT_TYPES.BATCH_START, { batchId, requestCount: batch.requests.length });
    const items = [];
    for (const request of batch.requests) {
      const op = registry.trackOp(`request:${request.requestId}`);
      try {
        items.push(await this.processRequest(request, context));
      } finally {
        op.release();
      }
    }
    const assemblyResult = this.assembleBatch(items, batch, paddingConfig, faults, context);

    const status = computeBatchStatus(items);
    const result = {
      batchId,
      status,
      startedAt,
      finishedAt: this.clock(),
      canvas: assemblyResult?.canvas ?? null,
      batchTensor: assemblyResult?.batchTensor ?? null,
      maskTensor: assemblyResult?.maskTensor ?? null,
      items,
      failures: items.map((item) => item.failureEvent).filter(Boolean),
      cacheObservations: items.map((item) => item.cacheObservation).filter(Boolean),
      pollution: items.map((item) => item.pollution).filter(Boolean),
      summary: {
        total: items.length,
        fulfilled: items.filter((item) => item.status === 'fulfilled').length,
        rejected: items.filter((item) => item.status === 'rejected').length,
        canceled: items.filter((item) => item.status === 'canceled').length,
        cacheHits: items.filter((item) => item.cache?.status === 'hit').length,
        cacheStored: items.filter((item) => item.cache?.status === 'stored').length,
        foreignServed: items.filter((item) => item.servedForeign === true).length,
      },
    };
    this.bus.publish(EVENT_TYPES.BATCH_COMPLETED, { batchId, status, summary: result.summary });
    return result;
  }

  async runStage(stage, request, signal, context, fn) {
    await this.scheduler.yield();
    throwIfAborted(signal, stage, request);
    await context.faults.pause?.({
      requestId: request.requestId,
      stage,
      signal,
      registry: context.registry ?? null,
    });
    throwIfAborted(signal, stage, request);
    const fault = context.faults.check({ requestId: request.requestId, stage });
    if (fault) throw fault;
    context.bus.publish(EVENT_TYPES.STAGE_START, {
      batchId: context.batchId,
      requestId: request.requestId,
      stage,
    });
    try {
      const value = await fn();
      context.bus.publish(EVENT_TYPES.STAGE_COMPLETE, {
        batchId: context.batchId,
        requestId: request.requestId,
        stage,
      });
      return value;
    } catch (error) {
      context.bus.publish(EVENT_TYPES.STAGE_FAILED, {
        batchId: context.batchId,
        requestId: request.requestId,
        stage,
        code: error?.code ?? null,
        message: error?.message ?? String(error),
      });
      throw error;
    }
  }

  async processRequest(request, context) {
    const item = {
      requestId: request.requestId,
      tenantId: request.tenantId ?? null,
      imageId: request.image?.imageId ?? request.metadata?.imageId ?? null,
      status: 'pending',
      cacheKey: null,
      rawCacheKey: null,
      meta: null,
      spec: null,
      normalize: request.normalize ?? context.batch.normalize ?? null,
      plan: null,
      content: null,
      padded: null,
      mask: null,
      roi: null,
      pad: null,
      cache: null,
      cacheObservation: null,
      pollution: null,
      servedForeign: false,
      error: null,
      failureEvent: null,
    };
    const signal = combineSignals(context.signal, request.signal);
    context.bus.publish(EVENT_TYPES.REQUEST_START, {
      batchId: context.batchId,
      requestId: request.requestId,
      tenantId: item.tenantId,
    });
    let stage = 'init';

    try {
      stage = 'metadata';
      const rawMetadata = request.image ?? request.metadata ?? {};
      const metadataInput = {
        ...rawMetadata,
        tenantId: request.tenantId ?? rawMetadata.tenantId,
      };
      item.meta = await this.runStage('metadata', request, signal, context, () => normalizeMetadata(metadataInput));
      item.imageId = item.meta.imageId;
      item.tenantId = request.tenantId ?? item.meta.tenantId;

      stage = 'resize-spec';
      const resizeInput = request.resize ?? context.batch.resize;
      item.spec = normalizeResizeSpec(resizeInput ?? {});
      const normalize = item.normalize;
      const paramsHash = paramsFingerprint(item.spec, normalize);

      stage = 'cache-key';
      item.cacheKey = await this.runStage('cache-key', request, signal, context, () =>
        context.keyStrategy.keyFor({
          request,
          batch: context.batch,
          meta: item.meta,
          spec: item.spec,
          normalize,
          padding: context.paddingConfig,
        }),
      );
      item.rawCacheKey = item.cacheKey;

      stage = 'cache-read';
      const entry = await this.runStage('cache-read', request, signal, context, () => context.cache.get(item.cacheKey));
      if (entry) {
        const identity = { tenantId: item.tenantId, contentHash: item.meta.contentHash, paramsHash };
        const owned = ownerIdentityMatches(entry.owner, identity);
        const observation = {
          at: context.clock(),
          requestId: item.requestId,
          tenantId: item.tenantId,
          key: item.cacheKey,
          outcome: owned ? 'hit-owned' : 'hit-foreign',
          owner: entry.owner ?? null,
          hits: entry.hits ?? 0,
        };
        item.cacheObservation = observation;
        if (owned) {
          item.content = entry.value;
          item.plan = entry.metadata?.plan ?? null;
          item.cache = { key: item.cacheKey, status: 'hit', owner: entry.owner, paramsHash, hits: entry.hits ?? 0 };
          item.status = 'fulfilled';
          context.bus.publish(EVENT_TYPES.REQUEST_COMPLETED, {
            batchId: context.batchId,
            requestId: item.requestId,
            status: 'fulfilled',
            cache: 'hit',
          });
          return item;
        }

        const pollution = {
          at: context.clock(),
          kind: 'cross-owner-hit',
          key: item.rawCacheKey,
          requestId: item.requestId,
          tenantId: item.tenantId,
          expectedOwner: identity,
          actualOwner: entry.owner ?? null,
        };
        item.pollution = pollution;
        context.bus.publish(EVENT_TYPES.CACHE_POLLUTION, pollution);

        if (context.collisionPolicy === 'serve') {
          item.content = entry.value;
          item.plan = entry.metadata?.plan ?? null;
          item.cache = { key: item.cacheKey, status: 'hit-foreign-served', owner: entry.owner, paramsHash };
          item.servedForeign = true;
          item.status = 'fulfilled';
          context.bus.publish(EVENT_TYPES.REQUEST_COMPLETED, {
            batchId: context.batchId,
            requestId: item.requestId,
            status: 'fulfilled',
            cache: 'foreign-served',
          });
          return item;
        }

        if (context.collisionPolicy === 'isolate') {
          context.cache.delete(item.rawCacheKey);
          item.cacheKey = `${item.rawCacheKey}#owner:${item.tenantId}:${item.requestId}`;
          observation.outcome = 'isolated';
          pollution.resolvedBy = 'owner-suffix-key';
        } else {
          throw new PipelineError(
            ERROR_CODES.CACHE_OWNERSHIP_MISMATCH,
            `cache key ${item.rawCacheKey} is owned by a different request/tenant`,
            { key: item.rawCacheKey, expectedOwner: identity, actualOwner: entry.owner ?? null },
          );
        }
      }

      stage = 'resize';
      item.plan = await this.runStage('resize', request, signal, context, () =>
        context.planner(item.meta, item.spec, {
          requestId: item.requestId,
          tenantId: item.tenantId,
          batchId: context.batchId,
        }),
      );

      stage = 'render';
      item.content = await this.runStage('render', request, signal, context, () =>
        context.renderer({
          meta: item.meta,
          spec: item.spec,
          plan: item.plan,
          normalize,
          signal,
          requestId: item.requestId,
          registry: context.registry,
        }),
      );

      stage = 'cache-write';
      await this.runStage('cache-write', request, signal, context, () => {
        context.cache.set(
          item.cacheKey,
          item.content,
          {
            requestId: item.requestId,
            tenantId: item.tenantId,
            imageId: item.meta.imageId,
            contentHash: item.meta.contentHash,
            paramsHash,
          },
          { plan: item.plan, paramsHash, kind: 'content-tensor', batchId: context.batchId },
        );
      });

      item.cache = {
        key: item.cacheKey,
        status: 'stored',
        owner: {
          requestId: item.requestId,
          tenantId: item.tenantId,
          imageId: item.meta.imageId,
          contentHash: item.meta.contentHash,
          paramsHash,
        },
        paramsHash,
      };
      item.cacheObservation =
        item.cacheObservation ??
        { at: context.clock(), requestId: item.requestId, tenantId: item.tenantId, key: item.cacheKey, outcome: 'miss-stored', owner: item.cache.owner };
      item.status = 'fulfilled';
      context.bus.publish(EVENT_TYPES.REQUEST_COMPLETED, {
        batchId: context.batchId,
        requestId: item.requestId,
        status: 'fulfilled',
        cache: 'stored',
      });
      return item;
    } catch (error) {
      return rejectItem(item, error, stage, context);
    }
  }

  /**
   * Batch-level padding/stacking. Failures here downgrade individual items
   * (their cached content remains valid for later recompute).
   */
  assembleBatch(items, batch, paddingConfig, faults, context) {
    const candidates = items.filter((item) => item.status === 'fulfilled' && item.content);
    if (candidates.length === 0) return null;

    const referenceChannels = candidates[0].meta.channels;
    const ready = [];
    for (const item of candidates) {
      const request = batch.requests.find((candidateRequest) => candidateRequest.requestId === item.requestId);
      try {
        const padFault = faults.check({ requestId: item.requestId, stage: 'pad' });
        if (padFault) throw padFault;
        if (item.meta.channels !== referenceChannels) {
          throw new PipelineError(
            ERROR_CODES.CHANNEL_MISMATCH,
            `batch channel mismatch for ${item.requestId}: ${item.meta.channels} vs batch ${referenceChannels}`,
            { requestId: item.requestId, channels: item.meta.channels, batchChannels: referenceChannels },
          );
        }
        ready.push({ item, request });
      } catch (error) {
        rejectItem(item, error, 'pad', context);
      }
    }
    if (ready.length === 0) return null;

    let canvasWidth = Math.max(...ready.map(({ item }) => item.content.shape[2]));
    let canvasHeight = Math.max(...ready.map(({ item }) => item.content.shape[1]));
    if (paddingConfig.canvas !== 'max') {
      canvasWidth = paddingConfig.canvas.width;
      canvasHeight = paddingConfig.canvas.height;
    }
    if (paddingConfig.width !== undefined) canvasWidth = paddingConfig.width;
    if (paddingConfig.height !== undefined) canvasHeight = paddingConfig.height;

    const maxContentWidth = Math.max(...ready.map(({ item }) => item.content.shape[2]));
    const maxContentHeight = Math.max(...ready.map(({ item }) => item.content.shape[1]));
    if (canvasWidth < maxContentWidth || canvasHeight < maxContentHeight) {
      throw new PipelineError(
        ERROR_CODES.PAD_CANVAS_TOO_SMALL,
        `resolved canvas ${canvasWidth}x${canvasHeight} is smaller than largest content ${maxContentWidth}x${maxContentHeight}`,
      );
    }

    const canvas = Object.freeze({ width: canvasWidth, height: canvasHeight, channels: referenceChannels });
    const padOverrides = ready.map(({ item, request }) => {
      const pad = resolveRequestPad(request, paddingConfig);
      item.pad = pad;
      return pad;
    });

    if (context.assembly === 'stack') {
      const placed = [];
      ready.forEach(({ item }, index) => {
        const pad = padOverrides[index];
        const composed = composePadding(item.content, {
          canvasWidth,
          canvasHeight,
          align: pad.align,
          padValue: pad.value,
        });
        item.padded = composed.tensor;
        item.mask = composed.mask;
        item.roi = composed.roi;
        placed.push(item);
      });
      const stacked = stackBatch(placed);
      return { canvas, batchTensor: stacked.tensor, maskTensor: stacked.mask };
    }

    // Fused path: one shared BCHW buffer; per-request padded/mask tensors are
    // zero-copy CHW views into its slots. Bytes are identical to the
    // composePadding + stackBatch path.
    const fused = assembleFused(
      ready.map(({ item }, index) => ({
        content: item.content,
        align: padOverrides[index].align,
        padValue: padOverrides[index].value,
      })),
      canvas,
    );
    ready.forEach(({ item }, index) => {
      const placement = fused.placements[index];
      item.padded = placement.padded;
      item.mask = placement.mask;
      item.roi = placement.roi;
    });
    return { canvas, batchTensor: fused.tensor, maskTensor: fused.mask };
  }
}

function rejectItem(item, error, stage, context) {
  const canceled = isAbortError(error);
  item.status = canceled ? 'canceled' : 'rejected';
  const code = canceled
    ? typeof error?.code === 'string' && error.code !== 'ABORT_ERR'
      ? error.code
      : ERROR_CODES.CANCELED
    : (error?.code ?? ERROR_CODES.UNKNOWN_PIPELINE_ERROR);
  item.error = {
    code,
    message: error?.message ?? String(error),
    stage: stage ?? 'unknown',
    details: error?.details ?? null,
  };
  item.failureEvent = {
    id: `fe-${randomUUID()}`,
    batchId: context.batchId,
    requestId: item.requestId,
    tenantId: item.tenantId,
    stage: item.error.stage,
    code,
    message: item.error.message,
    canceled,
    at: context.clock(),
  };
  context.bus.publish(EVENT_TYPES.REQUEST_FAILED, item.failureEvent);
  return item;
}
