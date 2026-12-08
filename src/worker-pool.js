import { Worker } from 'node:worker_threads';
import { Tensor } from './tensor.js';
import { CancellationError } from './errors.js';

/**
 * Fixed-size pool of worker threads running the deterministic batch kernel.
 *
 * The pool is the parallel execution backend for the dynamic batch path: a
 * micro-batch's requests are preprocessed concurrently across cores while the
 * coordinator keeps tenant/key/cache/assembly semantics single-threaded and
 * deterministic.
 *
 * Cancellation contract:
 *  - aborted before dispatch: the job never reaches a worker;
 *  - aborted while queued: removed from the queue immediately;
 *  - aborted while running: the caller settles as canceled at once; the
 *    bounded kernel finishes in the worker and its result is discarded, and
 *    the pool slot/resource is released when the result returns;
 *  - `close()` terminates every worker (releasing threads/memory) and rejects
 *    queued jobs.
 */
export class WorkerKernelPool {
  constructor({ size = 2, registry = null, name = 'kernel-worker-pool' } = {}) {
    this.name = name;
    this.size = Math.max(1, Math.min(8, Number(size) || 1));
    this.registry = registry;
    this.workers = [];
    this.queue = [];
    this.nextJobId = 0;
    this.closed = false;
    this.completedJobs = 0;
    this.failedJobs = 0;
    for (let index = 0; index < this.size; index += 1) {
      this.workers.push(this._spawn(index));
    }
  }

  get activeJobs() {
    return this.workers.filter((slot) => slot.busy).length;
  }

  get queuedJobs() {
    return this.queue.length;
  }

  snapshot() {
    return {
      name: this.name,
      size: this.size,
      activeJobs: this.activeJobs,
      queuedJobs: this.queuedJobs,
      completedJobs: this.completedJobs,
      failedJobs: this.failedJobs,
      closed: this.closed,
    };
  }

  _spawn(index) {
    const worker = new Worker(new URL('./kernel-worker.js', import.meta.url), {
      type: 'module',
      name: `${this.name}-${index}`,
    });
    const slot = { index, worker, busy: false, current: null };
    worker.on('message', (message) => this._onMessage(slot, message));
    worker.on('error', (error) => {
      const job = slot.current;
      if (job && !job.callerSettled) {
        job.callerSettled = true;
        this.failedJobs += 1;
        job.reject(error instanceof Error ? error : new Error(String(error)));
      }
      job?.op?.release();
      slot.busy = false;
      slot.current = null;
      this._replace(slot);
      this._pump();
    });
    worker.on('exit', (code) => {
      if (this.closed || code === 0) return;
      const job = slot.current;
      if (job && !job.callerSettled) {
        job.callerSettled = true;
        this.failedJobs += 1;
        job.reject(new Error(`kernel worker exited unexpectedly with code ${code}`));
      }
      job?.op?.release();
      slot.busy = false;
      slot.current = null;
      this._replace(slot);
      this._pump();
    });
    this.workers.push(slot);
    return slot;
  }

  _replace(slot) {
    const index = this.workers.indexOf(slot);
    try {
      slot.worker.terminate();
    } catch {
      // already gone
    }
    const replacement = this._spawn(slot.index);
    if (index >= 0) this.workers[index] = replacement;
    else this.workers.push(replacement);
  }

  preprocess({ meta, plan, normalize = null, signal = null, requestId = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(toCancellation(signal, 'worker-dispatch', requestId));
    }
    const jobId = `wk-${++this.nextJobId}`;
    const op = this.registry?.trackWorkerJob?.() ?? null;
    return new Promise((resolve, reject) => {
      const job = {
        id: jobId,
        meta,
        plan,
        normalize,
        signal,
        requestId,
        resolve,
        reject,
        op,
        callerSettled: false,
        abortRequested: false,
      };
      job.abortListener = () => {
        job.abortRequested = true;
        if (job.callerSettled) return;
        const queuedIndex = this.queue.indexOf(job);
        if (queuedIndex >= 0) {
          this.queue.splice(queuedIndex, 1);
          job.op?.release();
          job.callerSettled = true;
          reject(toCancellation(signal, 'worker-queue', requestId));
          this._pump();
          return;
        }
        if (job.slot?.busy) {
          // The kernel is a bounded synchronous job; settle the caller now and
          // discard the result when the worker reports back.
          job.callerSettled = true;
          reject(toCancellation(signal, 'worker-render', requestId));
        }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', job.abortListener, { once: true });
      }
      this.queue.push(job);
      this._pump();
    });
  }

  _pump() {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const slot = this.workers.find((candidate) => !candidate.busy);
      if (!slot) break;
      const job = this.queue.shift();
      if (job.signal?.aborted && !job.callerSettled) {
        job.callerSettled = true;
        job.op?.release();
        job.reject(toCancellation(job.signal, 'worker-dispatch', job.requestId));
        continue;
      }
      job.slot = slot;
      slot.busy = true;
      slot.current = job;
      slot.worker.postMessage({
        kind: 'preprocess',
        jobId: job.id,
        meta: job.meta,
        plan: job.plan,
        normalize: job.normalize ?? null,
      });
    }
  }

  _onMessage(slot, message) {
    if (!message || message.kind !== 'result') return;
    const job = slot.current;
    slot.busy = false;
    slot.current = null;
    if (job && job.id === message.jobId) {
      if (job.signal && typeof job.signal.removeEventListener === 'function' && job.abortListener) {
        job.signal.removeEventListener('abort', job.abortListener);
      }
      job.op?.release();
      this.completedJobs += 1;
      if (!job.callerSettled) {
        job.callerSettled = true;
        if (message.ok) {
          const data = new Float32Array(message.buffer);
          job.resolve(new Tensor({ data, shape: message.shape, dtype: message.dtype ?? 'float32' }));
        } else {
          this.failedJobs += 1;
          job.reject(new Error(message.error?.message ?? 'worker kernel failed', { cause: message.error }));
        }
      }
    }
    this._pump();
  }

  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) {
      if (!job.callerSettled) {
        job.callerSettled = true;
        job.op?.release();
        job.reject(new CancellationError('worker pool closed', { stage: 'pool-close' }));
      }
    }
    for (const slot of this.workers) {
      if (slot.current) slot.current.op?.release();
      slot.busy = false;
      slot.current = null;
    }
    await Promise.allSettled(this.workers.map((slot) => slot.worker.terminate()));
    this.workers = [];
  }
}

function toCancellation(signal, stage, requestId) {
  const reason = signal?.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR' || reason.code === 'CANCELED')) {
    return reason;
  }
  return new CancellationError(`request ${requestId ?? ''} canceled at ${stage}`.trim(), { stage, requestId });
}

/** Renderer adapter matching the BatchPreprocessor renderer contract. */
export function createWorkerRenderer(pool) {
  return async function workerRenderer(context) {
    return pool.preprocess(context);
  };
}
