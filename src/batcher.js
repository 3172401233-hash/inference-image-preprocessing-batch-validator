import { EventEmitter } from 'node:events';
import { DynamicBatchPreprocessor } from './batch-processor.js';
import { ResourceRegistry } from './resources.js';
import { CancellationError } from './errors.js';
import { normalizeMetadata } from './metadata.js';
import { normalizeResizeSpec, planResize } from './geometry.js';

/**
 * Long-lived dynamic batcher for multi-tenant image preprocessing.
 *
 * Requests arrive via `submit()` and are merged into micro-batches using two
 * triggers: `maxBatchSize` (immediate flush when full) and `maxWaitMs`
 * (time-based flush so low-traffic tenants are not starved). Windows are
 * formed with tenant round-robin fairness so one tenant's flood cannot fill
 * every slot (head-of-line protection for normal tenants). A bounded number
 * of windows run concurrently through the underlying preprocessor; the
 * preprocessor itself isolates per-request failures/cancellation and keeps
 * cache keys tenant/content/params scoped.
 *
 * Every timer and in-flight window is registered with a ResourceRegistry so
 * cancellation storms and shutdown can be proven leak-free.
 */
export class DynamicBatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.setMaxListeners(100);
    this.registry = options.registry ?? new ResourceRegistry({ name: options.registryName ?? 'dynamic-batcher' });
    this.processor = options.processor ?? new DynamicBatchPreprocessor({ registry: this.registry });
    this.maxBatchSize = positiveInt(options.maxBatchSize ?? 16, 'maxBatchSize', 1, 256);
    this.maxWaitMs = positiveInt(options.maxWaitMs ?? 4, 'maxWaitMs', 0, 10000);
    this.maxInFlightWindows = positiveInt(options.maxInFlightWindows ?? 2, 'maxInFlightWindows', 1, 16);
    this.name = options.name ?? 'dynamic-batcher';
    this.processOptions = options.processOptions ?? {};
    this.orderWindow = options.orderWindow ?? 'shortest-first';

    /** @type {Map<string, Array<BatchEntry>>} */
    this.tenantQueues = new Map();
    this.flushTimer = null;
    this.inFlightWindows = 0;
    this.windowSequence = 0;
    this.closed = false;
    this.stats = {
      submitted: 0,
      windows: 0,
      fulfilled: 0,
      rejected: 0,
      canceled: 0,
      queuedCanceled: 0,
    };
    this.drainWaiters = new Set();
  }

  get queuedCount() {
    let total = 0;
    for (const queue of this.tenantQueues.values()) total += queue.length;
    return total;
  }

  snapshot() {
    return {
      name: this.name,
      queued: this.queuedCount,
      tenants: this.tenantQueues.size,
      inFlightWindows: this.inFlightWindows,
      maxBatchSize: this.maxBatchSize,
      maxWaitMs: this.maxWaitMs,
      maxInFlightWindows: this.maxInFlightWindows,
      closed: this.closed,
      stats: { ...this.stats },
      registry: this.registry.snapshot(),
    };
  }

  /**
   * Enqueues one request. Resolves with the settled per-request item
   * (`status` fulfilled/rejected/canceled). A caller `signal` aborts only
   * this request; while queued the entry is removed immediately, once inside
   * a window the preprocessor cancels just that request's stages.
   */
  submit(request, options = {}) {
    if (this.closed) {
      return Promise.reject(new CancellationError('batcher is closed', { stage: 'submit' }));
    }
    if (!request || typeof request.requestId !== 'string' || !request.requestId.trim()) {
      return Promise.reject(new TypeError('submit requires a request with a non-empty requestId'));
    }
    const tenantId = request.tenantId ?? request.image?.tenantId ?? 'default-tenant';
    const signals = [options.signal, request.signal].filter((candidate) => candidate && typeof candidate.addEventListener === 'function');
    const signal = signals.length === 0 ? null : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const routedRequest = { ...request, tenantId, signal };

    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });

    const entry = {
      requestId: request.requestId,
      tenantId,
      request: routedRequest,
      signal,
      resolve: settle,
      settled: false,
      enqueuedAt: Date.now(),
      abortListener: null,
    };

    if (signal?.aborted) {
      this.stats.queuedCanceled += 1;
      entry.settled = true;
      settle(canceledItem(entry, 'request aborted before enqueue'));
      return promise;
    }

    if (!this.tenantQueues.has(tenantId)) this.tenantQueues.set(tenantId, []);
    this.tenantQueues.get(tenantId).push(entry);
    this.stats.submitted += 1;
    this.emit('submit', { requestId: entry.requestId, tenantId });

    entry.abortListener = () => this._onEntryAbort(entry);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', entry.abortListener, { once: true });
    }

    if (this.queuedCount >= this.maxBatchSize) {
      this._clearFlushTimer();
      this._pump();
    } else {
      this._armFlushTimer();
    }
    return promise;
  }

  _onEntryAbort(entry) {
    if (entry.settled) return;
    const queue = this.tenantQueues.get(entry.tenantId);
    if (!queue) return;
    const index = queue.indexOf(entry);
    if (index >= 0) {
      queue.splice(index, 1);
      if (queue.length === 0) this.tenantQueues.delete(entry.tenantId);
      entry.settled = true;
      this.stats.queuedCanceled += 1;
      entry.resolve(canceledItem(entry, 'request canceled while queued'));
      this.emit('request-settled', { requestId: entry.requestId, tenantId: entry.tenantId, status: 'canceled', queued: true });
      this._pump();
      this._maybeResolveDrained();
    }
    // If the entry is already inside a running window, the signal is attached
    // to the routed request and the preprocessor settles it as canceled.
  }

  _armFlushTimer() {
    if (this.flushTimer || this.closed || this.maxWaitMs <= 0) return;
    this.flushTimer = this.registry.setTimeoutTracked(
      () => {
        this.flushTimer = null;
        this._pump();
      },
      this.maxWaitMs,
      { label: 'batcher-flush' },
    );
  }

  _clearFlushTimer() {
    if (this.flushTimer) {
      this.flushTimer.clear();
      this.flushTimer = null;
    }
  }

  /**
   * Forms one fairness-mixed window: tenants are visited in Map insertion
   * order and each round contributes one request per tenant until the batch
   * cap is reached. This interleaves tenants inside every batch.
   */
  _formWindow() {
    const activeTenants = [...this.tenantQueues.keys()].filter((tenant) => this.tenantQueues.get(tenant)?.length > 0);
    if (activeTenants.length === 0) return null;
    const entries = [];
    let progressed = true;
    while (entries.length < this.maxBatchSize && progressed) {
      progressed = false;
      for (const tenant of activeTenants) {
        const queue = this.tenantQueues.get(tenant);
        if (!queue || queue.length === 0) continue;
        const entry = queue.shift();
        if (queue.length === 0) this.tenantQueues.delete(tenant);
        entries.push(entry);
        progressed = true;
        if (entries.length >= this.maxBatchSize) break;
      }
    }
    if (entries.length === 0) return null;
    this.windowSequence += 1;
    const batchId = `window-${String(this.windowSequence).padStart(5, '0')}-${Date.now().toString(36)}`;
    let batchRequests = entries.map((entry) => entry.request);
    if (this.orderWindow === 'shortest-first') {
      const delayedIds = this._delayedRequestIds();
      batchRequests = [...entries]
        .sort((left, right) => estimateOrderCost(left.request, delayedIds) - estimateOrderCost(right.request, delayedIds))
        .map((entry) => entry.request);
    }
    return {
      batchId,
      entries,
      batch: { batchId, requests: batchRequests },
    };
  }

  _delayedRequestIds() {
    if (this._delayedIdsCache !== undefined) return this._delayedIdsCache;
    const events = this.processOptions?.failureEvents ?? [];
    const ids = new Set();
    let wildcard = false;
    for (const event of events) {
      if (!event || !Number.isFinite(event.delayMs) || event.delayMs <= 0) continue;
      if (!event.requestId || event.requestId === '*') wildcard = true;
      else ids.add(event.requestId);
    }
    this._delayedIdsCache = wildcard ? null : ids;
    return this._delayedIdsCache;
  }

  _pump() {
    if (this.closed) return;
    while (this.inFlightWindows < this.maxInFlightWindows) {
      const window = this._formWindow();
      if (!window) break;
      this.inFlightWindows += 1;
      this.stats.windows += 1;
      this._runWindow(window);
    }
    if (this.queuedCount > 0) this._armFlushTimer();
    else this._clearFlushTimer();
  }

  async _runWindow(window) {
    const op = this.registry.trackOp(`window:${window.batchId}`);
    this.emit('window-start', { batchId: window.batchId, size: window.entries.length });
    let result = null;
    try {
      result = await this.processor.processBatch({
        batch: window.batch,
        ...this.processOptions,
      });
      const itemsById = new Map(result.items.map((item) => [item.requestId, item]));
      for (const entry of window.entries) {
        if (entry.settled) continue;
        const item = itemsById.get(entry.requestId) ?? canceledItem(entry, 'missing result');
        entry.settled = true;
        if (entry.abortListener && entry.signal) {
          entry.signal.removeEventListener?.('abort', entry.abortListener);
        }
        this.stats[item.status === 'fulfilled' ? 'fulfilled' : item.status === 'canceled' ? 'canceled' : 'rejected'] += 1;
        entry.resolve(item);
        this.emit('request-settled', {
          requestId: entry.requestId,
          tenantId: entry.tenantId,
          status: item.status,
          cache: item.cache?.status ?? null,
        });
      }
      this.emit('window-complete', { batchId: window.batchId, status: result.status, result });
    } catch (error) {
      for (const entry of window.entries) {
        if (entry.settled) continue;
        entry.settled = true;
        this.stats.rejected += 1;
        entry.resolve(errorItem(entry, error));
      }
      this.emit('window-failed', { batchId: window.batchId, error: error?.message ?? String(error) });
    } finally {
      op.release();
      this.inFlightWindows -= 1;
      this._pump();
      this._maybeResolveDrained();
    }
    return result;
  }

  /** Resolves when no requests are queued and no window is running. */
  whenDrained({ timeoutMs = 30000 } = {}) {
    if (this.queuedCount === 0 && this.inFlightWindows === 0) return Promise.resolve(this.snapshot());
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = () => {
        if (this.queuedCount === 0 && this.inFlightWindows === 0) {
          if (timer) clearTimeout(timer);
          this.drainWaiters.delete(waiter);
          resolve(this.snapshot());
        }
      };
      this.drainWaiters.add(waiter);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.drainWaiters.delete(waiter);
          reject(new Error(`DynamicBatcher did not drain within ${timeoutMs}ms: ${JSON.stringify(this.snapshot())}`));
        }, timeoutMs);
      }
      waiter();
    });
  }

  _maybeResolveDrained() {
    if (this.queuedCount !== 0 || this.inFlightWindows !== 0) return;
    for (const waiter of [...this.drainWaiters]) waiter();
  }

  /**
   * Stops accepting new requests, clears the flush timer, waits for queued and
   * in-flight work to settle, then releases the processor's worker pool (if
   * any). Safe to call multiple times.
   */
  async close({ drainTimeoutMs = 30000 } = {}) {
    if (this.closed) return this._closeResult;
    this.closed = true;
    this._clearFlushTimer();
    const drain = await this.whenDrained({ timeoutMs: drainTimeoutMs }).catch((error) => error);
    if (this.processor?.workerPool?.close) {
      await this.processor.workerPool.close();
    }
    await this.registry.whenIdle({ timeoutMs: drainTimeoutMs }).catch(() => {});
    this._closeResult = this.snapshot();
    return { drain, snapshot: this._closeResult };
  }
}

function positiveInt(value, name, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}], received ${JSON.stringify(value)}`);
  }
  return number;
}

/**
 * Rough preprocessing cost used for within-window shortest-first ordering.
 * Geometry is pure and cheap; invalid specs sort last (they fail fast anyway).
 * Requests carrying scripted delays are deprioritised so their async wait does
 * not add head-of-line latency to normal requests earlier in the window.
 */
function estimateOrderCost(request, delayedIds) {
  if (delayedIds && delayedIds.has(request.requestId)) return Number.MAX_SAFE_INTEGER;
  try {
    const metadata = normalizeMetadata({ ...request.image, tenantId: request.tenantId ?? request.image?.tenantId });
    const spec = normalizeResizeSpec(request.resize ?? {});
    const plan = planResize(metadata, spec);
    const renderPixels = plan.resized.width * plan.resized.height * metadata.channels;
    const cropPixels = plan.crop ? plan.crop.width * plan.crop.height * metadata.channels : 0;
    return renderPixels + cropPixels;
  } catch {
    return Number.MAX_SAFE_INTEGER - 1;
  }
}

function canceledItem(entry, message) {
  return {
    requestId: entry.requestId,
    tenantId: entry.tenantId,
    status: 'canceled',
    cacheKey: null,
    error: { code: 'CANCELED', message, stage: 'queued', details: null },
    failureEvent: {
      id: `fe-queued-${entry.requestId}-${Date.now()}`,
      requestId: entry.requestId,
      tenantId: entry.tenantId,
      stage: 'queued',
      code: 'CANCELED',
      message,
      canceled: true,
      at: Date.now(),
    },
  };
}

function errorItem(entry, error) {
  return {
    requestId: entry.requestId,
    tenantId: entry.tenantId,
    status: 'rejected',
    cacheKey: null,
    error: {
      code: error?.code ?? 'BATCHER_ERROR',
      message: error?.message ?? String(error),
      stage: 'window',
      details: error?.details ?? null,
    },
  };
}
