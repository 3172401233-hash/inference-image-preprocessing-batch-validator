#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { buildLoadProfile } from './load-profile.js';
import { DynamicBatchPreprocessor } from './batch-processor.js';
import { DynamicBatcher } from './batcher.js';
import { WorkerKernelPool, createWorkerRenderer } from './worker-pool.js';
import { NullCache } from './cache.js';
import { createInlineRenderer } from './kernel.js';

/**
 * Separate-process peak-memory probe used by the acceptance memory gate.
 * Runs one mode (`per-request` or `batch`) over the same deterministic load
 * and prints a single JSON line with the high-water RSS (VmHWM on Linux).
 */

function parseArgs(argv) {
  const args = { mode: 'per-request', n: 240, workers: 2 };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mode') args.mode = argv[++index];
    else if (arg.startsWith('--mode=')) args.mode = arg.slice('--mode='.length);
    else if (arg === '--n') args.n = Number(argv[++index]);
    else if (arg.startsWith('--n=')) args.n = Number(arg.slice('--n='.length));
    else if (arg === '--workers') args.workers = Number(argv[++index]);
    else if (arg.startsWith('--workers=')) args.workers = Number(arg.slice('--workers='.length));
  }
  return args;
}

function readVmHwmKb() {
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const match = status.match(/^VmHWM:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function startRssSampler(intervalMs = 2) {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
      return peak;
    },
  };
}

export async function runMemoryProbe({ mode = 'per-request', n = 240, workers = 2 } = {}) {
  const profile = buildLoadProfile({ requestCount: n, tenantCount: 8 });
  const retained = [];
  const sampler = startRssSampler();
  if (typeof global.gc === 'function') global.gc();
  const rssBefore = process.memoryUsage().rss;
  const startedAt = performance.now();

  if (mode === 'per-request') {
    const processor = new DynamicBatchPreprocessor({
      cache: new NullCache(),
      renderer: createInlineRenderer({ yieldEveryRows: 0 }),
    });
    for (const request of profile.requests) {
      const result = await processor.processBatch({
        batch: { batchId: 'mem-probe-solo', requests: [request] },
        padding: profile.padding,
        cache: new NullCache(),
      });
      retained.push(...result.items);
    }
  } else if (mode === 'batch') {
    const pool = new WorkerKernelPool({ size: workers });
    const processor = new DynamicBatchPreprocessor({
      cache: new NullCache(),
      renderer: createWorkerRenderer(pool),
    });
    processor.workerPool = pool;
    const batcher = new DynamicBatcher({
      processor,
      maxBatchSize: 16,
      maxWaitMs: 2,
      maxInFlightWindows: workers,
      processOptions: { padding: profile.padding, cache: new NullCache() },
    });
    const items = await Promise.all(profile.requests.map((request) => batcher.submit(request)));
    retained.push(...items);
    await batcher.close();
  } else {
    throw new Error(`unknown memory probe mode ${mode}`);
  }

  await new Promise((resolve) => setTimeout(resolve, 25));
  if (typeof global.gc === 'function') global.gc();
  const sampledPeak = sampler.stop();
  const elapsedMs = performance.now() - startedAt;
  const vmHwmKb = readVmHwmKb();
  const maxRssKb = vmHwmKb ?? Math.round(process.resourceUsage().maxRSS);
  return {
    mode,
    n,
    workers,
    elapsedMs,
    retainedItems: retained.length,
    rssBeforeMB: rssBefore / 1048576,
    rssAfterMB: process.memoryUsage().rss / 1048576,
    peakRssMB: maxRssKb / 1024,
    sampledPeakRssMB: sampledPeak / 1048576,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const args = parseArgs(process.argv);
  runMemoryProbe(args)
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    })
    .catch((error) => {
      process.stdout.write(`${JSON.stringify({ error: error?.message ?? String(error) })}\n`);
      process.exitCode = 1;
    });
}
