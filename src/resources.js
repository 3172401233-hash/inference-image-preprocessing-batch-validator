import { CancellationError } from './errors.js';

/**
 * Tracks every background resource owned by the preprocessing runtime so that
 * cancellation can be proven to leave nothing behind:
 *  - `activeOps`: in-flight preprocessing jobs (request pipelines, window runs)
 *  - `timers`: live timers created for delayed faults / window flushes
 *  - `workers`: worker-pool jobs (registered by the pool)
 *
 * The acceptance load uses `idle()` / `assertDrained()` to assert the
 * zero-leak invariant after cancellation storms.
 */
export class ResourceRegistry {
  constructor({ name = 'preprocessing-runtime' } = {}) {
    this.name = name;
    this.activeOps = 0;
    this.activeWorkerJobs = 0;
    this.timers = new Set();
    this.opsTotal = 0;
    this.timersCreated = 0;
    this._idleResolvers = new Set();
  }

  trackOp(label = 'op') {
    this.activeOps += 1;
    this.opsTotal += 1;
    let released = false;
    return {
      label,
      release: () => {
        if (released) return;
        released = true;
        this.activeOps -= 1;
        this._notifyIdle();
      },
    };
  }

  trackWorkerJob() {
    this.activeWorkerJobs += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activeWorkerJobs -= 1;
        this._notifyIdle();
      },
    };
  }

  registerTimer(handle, { label = 'timer' } = {}) {
    const record = { handle, label, createdAt: Date.now() };
    this.timers.add(record);
    this.timersCreated += 1;
    return record;
  }

  unregisterTimer(record) {
    if (record) this.timers.delete(record);
    this._notifyIdle();
  }

  /**
   * Creates a timer that is automatically removed from the registry when it
   * fires (or is cleared via the returned record's `clear`). Use for scheduler
   * flush timers whose fire callback does not own cleanup.
   */
  setTimeoutTracked(callback, milliseconds, { label = 'tracked-timer', unref = false } = {}) {
    let record = null;
    const timer = setTimeout(() => {
      if (record) this.timers.delete(record);
      this._notifyIdle();
      callback();
    }, Math.max(0, milliseconds));
    if (unref) timer.unref?.();
    record = { handle: timer, label, createdAt: Date.now() };
    this.timers.add(record);
    this.timersCreated += 1;
    return {
      handle: timer,
      record,
      clear: () => {
        clearTimeout(timer);
        this.timers.delete(record);
        this._notifyIdle();
      },
    };
  }

  clearAllTimers() {
    for (const record of this.timers) {
      clearTimeout(record.handle);
      clearImmediate?.(record.handle);
    }
    const count = this.timers.size;
    this.timers.clear();
    this._notifyIdle();
    return count;
  }

  get activeTimers() {
    return this.timers.size;
  }

  get idle() {
    return this.activeOps === 0 && this.activeWorkerJobs === 0 && this.timers.size === 0;
  }

  snapshot() {
    return {
      name: this.name,
      activeOps: this.activeOps,
      activeWorkerJobs: this.activeWorkerJobs,
      activeTimers: this.timers.size,
      opsTotal: this.opsTotal,
      timersCreated: this.timersCreated,
      idle: this.idle,
    };
  }

  /** Resolves once every tracked resource has been released. */
  whenIdle({ timeoutMs = 5000 } = {}) {
    if (this.idle) return Promise.resolve(this.snapshot());
    return new Promise((resolve, reject) => {
      let timer = null;
      const resolver = () => {
        if (timer) clearTimeout(timer);
        this._idleResolvers.delete(resolver);
        resolve(this.snapshot());
      };
      this._idleResolvers.add(resolver);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this._idleResolvers.delete(resolver);
          reject(new Error(`ResourceRegistry ${this.name} did not become idle within ${timeoutMs}ms: ${JSON.stringify(this.snapshot())}`));
        }, timeoutMs);
      }
    });
  }

  _notifyIdle() {
    if (!this.idle) return;
    for (const resolve of [...this._idleResolvers]) resolve();
  }
}

/**
 * A cancellable delay. The timer is registered with the registry and cleared
 * (and the abort listener removed) when the signal aborts or the delay ends.
 * Rejects with CancellationError when aborted.
 */
export function cancellableDelay(milliseconds, signal = null, registry = null, label = 'delay') {
  if (signal?.aborted) {
    return Promise.reject(toCancellation(signal, label));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let record = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, Math.max(0, milliseconds));
    if (registry) record = registry.registerTimer(timer, { label });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(toCancellation(signal, label));
    };
    function cleanup() {
      if (record && registry) registry.unregisterTimer(record);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function toCancellation(signal, stage) {
  const reason = signal?.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR' || reason.code === 'CANCELED')) {
    return reason;
  }
  return new CancellationError(`canceled at ${stage}`, { stage });
}

/**
 * Scans the event-loop handles for timers still owned by this process. Used by
 * the leak acceptance as a cross-check on top of registry accounting.
 */
export function scanPendingTimers() {
  const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [];
  return handles.filter((handle) => handle && handle.constructor?.name === 'Timeout').length;
}

/** Collects unhandled rejections for the duration of an async load. */
export function trackUnhandledRejections() {
  const events = [];
  const handler = (reason) => {
    events.push(reason);
  };
  process.on('unhandledRejection', handler);
  return {
    events,
    stop: () => process.removeListener('unhandledRejection', handler),
  };
}
