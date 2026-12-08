import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { CancellationError } from './errors.js';

import { DynamicBatchPreprocessor } from './batch-processor.js';
import { DynamicBatcher } from './batcher.js';
import { ResourceRegistry, trackUnhandledRejections, scanPendingTimers, cancellableDelay } from './resources.js';
import { WorkerKernelPool, createWorkerRenderer } from './worker-pool.js';
import { NullCache, PreprocessCache } from './cache.js';
import { createInlineRenderer } from './kernel.js';
import { buildValidationReport } from './validator.js';
import { runValidation } from './orchestrator.js';
import {
  buildLoadProfile,
  buildAdversarialProfile,
  verifyItemAgainstCanonical,
} from './load-profile.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const MEMORY_PROBE = join(HERE, 'memory-probe.js');

export const GATE_THRESHOLDS = Object.freeze({
  throughputSpeedupMin: 1.1,
  memoryRatioMax: 1.5,
  p99RatioMax: 2.0,
  normalSuccessRateMin: 1.0,
  leakIdleRequired: true,
  correctnessMismatchesMax: 0,
  wrongSizesMax: 0,
  cachePollutionMax: 0,
});

export function percentile(sortedValues, ratio) {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.ceil(ratio * sortedValues.length) - 1);
  return sortedValues[Math.max(0, index)];
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function summarizeLatencies(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? 0,
    mean: sorted.reduce((sum, value) => sum + value, 0) / Math.max(1, sorted.length),
  };
}

function defaultConfig(fast) {
  return fast
    ? {
        loadRequests: 96,
        tenantCount: 8,
        throughputN: 96,
        throughputRounds: 4,
        warmupRounds: 1,
        workers: 2,
        p99NormalCount: 48,
        p99BatchSize: 16,
        p99Inflight: 4,
        p99Repetitions: 2,
        adversary: { heavyCount: 6, slowCount: 4, cancelCount: 8 },
        leakStormA: 48,
        leakStormB: 48,
        memoryN: 96,
      }
    : {
        loadRequests: 240,
        tenantCount: 8,
        throughputN: 240,
        throughputRounds: 5,
        warmupRounds: 2,
        workers: 3,
        p99NormalCount: 128,
        p99BatchSize: 16,
        p99Inflight: 4,
        p99Repetitions: 2,
        adversary: { heavyCount: 24, slowCount: 8, cancelCount: 16 },
        leakStormA: 160,
        leakStormB: 160,
        memoryN: 240,
      };
}

/**
 * Gate 1 — zero cross-request size pollution and zero wrong cache hits under a
 * real mixed-size, multi-tenant dynamic-batch load. Every settled item is
 * independently recomputed against the canonical pure geometry/kernel.
 */
async function runCorrectnessGate(config) {
  const profile = buildLoadProfile({ requestCount: config.loadRequests, tenantCount: config.tenantCount, seed: 20261209 });
  const registry = new ResourceRegistry({ name: 'accept-correctness' });
  const cache = new PreprocessCache({ name: 'accept-multitenant-cache', maxEntries: 100000 });
  const processor = new DynamicBatchPreprocessor({ registry, cache });
  const batcher = new DynamicBatcher({
    processor,
    registry,
    maxBatchSize: 16,
    maxWaitMs: 2,
    maxInFlightWindows: 2,
    processOptions: { padding: profile.padding, cache },
  });
  const windowResults = [];
  batcher.on('window-complete', (event) => windowResults.push(event.result));

  const startedAt = performance.now();
  const items = await Promise.all(profile.requests.map((request) => batcher.submit(request)));
  await batcher.close();
  const elapsedMs = performance.now() - startedAt;

  const requestsById = new Map(profile.requests.map((request) => [request.requestId, request]));
  const mismatches = [];
  let fulfilled = 0;
  for (const item of items) {
    const request = requestsById.get(item.requestId);
    if (item.status !== 'fulfilled') {
      mismatches.push({ requestId: item.requestId, reason: 'not-fulfilled', status: item.status, error: item.error });
      continue;
    }
    fulfilled += 1;
    const verdict = verifyItemAgainstCanonical(item, request, profile.padding);
    if (!verdict.ok) mismatches.push(verdict);
  }

  const combinedResult = {
    batchId: 'acceptance-combined',
    status: 'completed',
    items,
    pollution: items.flatMap((item) => (item.pollution ? [item.pollution] : [])),
    failures: items.map((item) => item.failureEvent).filter(Boolean),
    summary: { total: items.length },
  };
  const report = buildValidationReport(combinedResult, { requests: profile.requests }, { cache });

  // Tenant isolation: distinct tenant/content identities must never share a
  // cache owner or produce equal content checksums across identities.
  const contentChecksumsByTenant = new Map();
  for (const item of items.filter((candidate) => candidate.status === 'fulfilled')) {
    const list = contentChecksumsByTenant.get(item.tenantId) ?? [];
    list.push(item.content.checksum());
    contentChecksumsByTenant.set(item.tenantId, list);
  }

  // Negative control: the legacy batch-scoped key MUST be detected as
  // pollution on the same mixed load (proves the validator is live).
  const subset = profile.requests.slice(0, Math.min(40, profile.requests.length));
  const negativeCache = new PreprocessCache({ name: 'accept-negative', maxEntries: 1000 });
  const negative = await runValidation({
    batch: { batchId: 'accept-negative-batch', requests: subset },
    padding: profile.padding,
    cache: negativeCache,
    cacheKey: 'batch',
    collisionPolicy: 'reject',
  });
  const negativeDetected = negative.report.cachePollution.length > 0 && negative.report.wrongSizes.length >= 0;

  const gate = {
    name: 'correctness-isolation',
    passed:
      mismatches.length <= GATE_THRESHOLDS.correctnessMismatchesMax &&
      report.wrongSizes.length <= GATE_THRESHOLDS.wrongSizesMax &&
      report.cachePollution.length <= GATE_THRESHOLDS.cachePollutionMax &&
      fulfilled === profile.requests.length &&
      negativeDetected,
    thresholds: GATE_THRESHOLDS,
    metrics: {
      requests: profile.requests.length,
      fulfilled,
      elapsedMs: round1(elapsedMs),
      mismatches: mismatches.slice(0, 20),
      mismatchCount: mismatches.length,
      wrongSizeCount: report.wrongSizes.length,
      cachePollutionCount: report.cachePollution.length,
      cacheSize: cache.size,
      windows: windowResults.length,
      tenants: profile.tenants.length,
      negativeControlDetected: negativeDetected,
      negativePollutionFindings: negative.report.cachePollution.length,
    },
  };
  return { gate, report, profile, items };
}

/**
 * Gate 2 — cancellation leaves no background preprocessing resource, no
 * poisoned cache entry and no unhandled rejection. Covers pre-aborted and
 * mid-flight cancellation storms plus the worker pool path.
 */
async function runLeakGate(config) {
  const rejectionTracker = trackUnhandledRejections();
  const registry = new ResourceRegistry({ name: 'accept-leak' });
  const findings = [];

  // Storm A: every request arrives already aborted -> removed before queueing.
  const profileA = buildLoadProfile({ requestCount: config.leakStormA, seed: 4242, prefix: 'leak-a' });
  const cacheA = new PreprocessCache({ name: 'leak-a-cache' });
  const processorA = new DynamicBatchPreprocessor({ registry, cache: cacheA });
  const batcherA = new DynamicBatcher({
    processor: processorA,
    registry,
    maxBatchSize: 16,
    maxWaitMs: 1,
    processOptions: { padding: profileA.padding, cache: cacheA },
  });
  const abortedControllersA = profileA.requests.map(() => new AbortController());
  abortedControllersA.forEach((controller) => controller.abort());
  const itemsA = await Promise.all(
    profileA.requests.map((request, index) => batcherA.submit(request, { signal: abortedControllersA[index].signal })),
  );
  await batcherA.close();
  if (cacheA.size !== 0) findings.push(`storm-A cache has ${cacheA.size} entries after pre-abort`);
  if (itemsA.some((item) => item.status !== 'canceled')) findings.push('storm-A non-canceled settlement');

  // Storm B: abort shortly after submission while windows are processing.
  const profileB = buildLoadProfile({ requestCount: config.leakStormB, seed: 8484, prefix: 'leak-b' });
  const cacheB = new PreprocessCache({ name: 'leak-b-cache', maxEntries: 100000 });
  const processorB = new DynamicBatchPreprocessor({ registry, cache: cacheB });
  const batcherB = new DynamicBatcher({
    processor: processorB,
    registry,
    maxBatchSize: 8,
    maxWaitMs: 1,
    maxInFlightWindows: 3,
    processOptions: { padding: profileB.padding, cache: cacheB },
  });
  const controllersB = profileB.requests.map(() => new AbortController());
  const abortTimers = controllersB.map((controller, index) =>
    setTimeout(() => controller.abort(new CancellationError(`cancel storm B ${index}`)), 1 + (index % 6)),
  );
  const itemsB = await Promise.all(
    profileB.requests.map((request, index) => batcherB.submit(request, { signal: controllersB[index].signal })),
  );
  await batcherB.close();
  for (const timer of abortTimers) clearTimeout(timer);
  await sleep(30);

  const storedItems = itemsB.filter((item) => item.status === 'fulfilled' && item.cache?.status === 'stored');
  if (cacheB.size !== storedItems.length) {
    findings.push(`storm-B cache size ${cacheB.size} != stored winners ${storedItems.length}`);
  }
  const canceledCountB = itemsB.filter((item) => item.status === 'canceled').length;
  const fulfilledCountB = itemsB.filter((item) => item.status === 'fulfilled').length;
  if (fulfilledCountB + canceledCountB !== itemsB.length) findings.push('storm-B unsettled items');

  // Storm C: cancellation through the worker-thread kernel pool.
  const profileC = buildLoadProfile({ requestCount: Math.min(48, config.leakStormB), seed: 1616, prefix: 'leak-c' });
  const pool = new WorkerKernelPool({ size: 2, registry });
  const processorC = new DynamicBatchPreprocessor({
    registry,
    cache: new NullCache(),
    renderer: createWorkerRenderer(pool),
  });
  processorC.workerPool = pool;
  const batcherC = new DynamicBatcher({
    processor: processorC,
    registry,
    maxBatchSize: 8,
    maxWaitMs: 1,
    maxInFlightWindows: 2,
    processOptions: { padding: profileC.padding, cache: new NullCache() },
  });
  const controllersC = profileC.requests.map(() => new AbortController());
  const timersC = controllersC.map((controller, index) => setTimeout(() => controller.abort(), 1 + (index % 5)));
  const itemsC = await Promise.all(
    profileC.requests.map((request, index) => batcherC.submit(request, { signal: controllersC[index].signal })),
  );
  await batcherC.close();
  for (const timer of timersC) clearTimeout(timer);
  await sleep(50);
  const poolSnapshot = pool.snapshot();
  if (poolSnapshot.activeJobs !== 0 || poolSnapshot.queuedJobs !== 0) {
    findings.push(`worker pool not idle after cancel storm: ${JSON.stringify(poolSnapshot)}`);
  }
  const registrySnapshot = registry.snapshot();
  if (!registrySnapshot.idle) findings.push(`registry not idle: ${JSON.stringify(registrySnapshot)}`);
  const pendingTimers = scanPendingTimers();
  if (pendingTimers > 0) findings.push(`${pendingTimers} Timeout handles still active`);
  const unhandled = rejectionTracker.events;
  rejectionTracker.stop();
  if (unhandled.length > 0) findings.push(`${unhandled.length} unhandled rejection(s): ${String(unhandled[0]?.message ?? unhandled[0])}`);

  return {
    gate: {
      name: 'cancellation-leak',
      passed: findings.length === 0,
      thresholds: { registryIdle: true, unhandledRejections: 0, cachePoisoned: 0 },
      metrics: {
        stormAPreAborted: itemsA.length,
        stormACacheSize: cacheA.size,
        stormBRequests: itemsB.length,
        stormBFulfilled: fulfilledCountB,
        stormBCanceled: canceledCountB,
        stormBCacheSize: cacheB.size,
        stormCRequests: itemsC.length,
        stormCFulfilled: itemsC.filter((item) => item.status === 'fulfilled').length,
        stormCCanceled: itemsC.filter((item) => item.status === 'canceled').length,
        pool: poolSnapshot,
        registry: registrySnapshot,
        pendingTimers,
        unhandledRejections: unhandled.length,
        findings,
      },
    },
  };
}

/**
 * Gate 3 — normal-request P99 under an adversarial mix (heavy geometry, slow
 * stages and cancellations) versus the normal-only baseline. Fair tenant
 * round-robin windows plus shortest-first ordering inside a window keep
 * abnormal requests from creating head-of-line blocking.
 */
async function runP99Gate(config) {
  const normalProfile = buildLoadProfile({
    requestCount: config.p99NormalCount,
    tenantCount: 4,
    seed: 31337,
    prefix: 'normal',
  });
  async function runScenario(withAdversaries) {
    const registry = new ResourceRegistry({ name: withAdversaries ? 'p99-mix' : 'p99-baseline' });
    const cache = new PreprocessCache({ name: 'p99-cache', maxEntries: 100000 });
    const scenarioAdversaries = withAdversaries ? buildAdversarialProfile(config.adversary) : null;
    const processor = new DynamicBatchPreprocessor({
      registry,
      cache,
      renderer: createInlineRenderer({ yieldEveryRows: 64 }),
    });
    const batcher = new DynamicBatcher({
      processor,
      registry,
      maxBatchSize: config.p99BatchSize,
      maxWaitMs: 2,
      maxInFlightWindows: config.p99Inflight,
      orderWindow: 'shortest-first',
      processOptions: {
        padding: normalProfile.padding,
        cache,
        failureEvents: scenarioAdversaries?.slowEvents ?? [],
      },
    });
    const latencies = new Map();
    const normalStart = performance.now();
    const normalPromises = normalProfile.requests.map((request) => {
      const start = performance.now();
      return batcher.submit(request).then((item) => {
        latencies.set(request.requestId, performance.now() - start);
        return item;
      });
    });

    let adversarySettlements = [];
    let cancelTimers = [];
    if (withAdversaries) {
      const advPromises = [
        ...scenarioAdversaries.heavy.map((request) => batcher.submit(request)),
        ...scenarioAdversaries.slow.map((request) => batcher.submit(request)),
        ...scenarioAdversaries.cancel.map(({ request, controller, cancelAfterMs }) => {
          const timer = setTimeout(() => controller.abort(), cancelAfterMs);
          cancelTimers.push(timer);
          return batcher.submit(request, { signal: controller.signal });
        }),
      ];
      adversarySettlements = await Promise.allSettled(advPromises);
    }
    const normalItems = await Promise.all(normalPromises);
    const wallMs = performance.now() - normalStart;
    await batcher.close();
    for (const timer of cancelTimers) clearTimeout(timer);

    const stats = summarizeLatencies([...latencies.values()]);
    const normalFulfilled = normalItems.filter((item) => item.status === 'fulfilled').length;
    const adversaryStatuses = {
      heavy: 0,
      slow: 0,
      cancel: 0,
      other: 0,
    };
    if (withAdversaries) {
      const allAdv = [...scenarioAdversaries.heavy, ...scenarioAdversaries.slow, ...scenarioAdversaries.cancel.map((entry) => entry.request)];
      adversarySettlements.forEach((settlement, index) => {
        const request = allAdv[index];
        const kind = request?.kind ?? (request?.requestId?.startsWith('adv-cancel') ? 'cancel' : 'other');
        const item = settlement.status === 'fulfilled' ? settlement.value : null;
        if (kind === 'heavy' && item?.status === 'fulfilled') adversaryStatuses.heavy += 1;
        else if (kind === 'slow' && item?.status === 'fulfilled') adversaryStatuses.slow += 1;
        else if (kind === 'cancel' && item?.status === 'canceled') adversaryStatuses.cancel += 1;
        else adversaryStatuses.other += 1;
      });
    }
    return { stats, normalFulfilled, wallMs, adversaryStatuses };
  }

  const repetitions = config.p99Repetitions ?? 1;
  const baselineRuns = [];
  const mixedRuns = [];
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    // Alternate modes across repetitions so machine-load drift affects both.
    if (repetition % 2 === 0) {
      baselineRuns.push(await runScenario(false));
      mixedRuns.push(await runScenario(true));
    } else {
      mixedRuns.push(await runScenario(true));
      baselineRuns.push(await runScenario(false));
    }
  }
  const baselineP99 = median(baselineRuns.map((run) => run.stats.p99));
  const mixedP99 = median(mixedRuns.map((run) => run.stats.p99));
  const p99Ratio = mixedP99 / Math.max(0.001, baselineP99);
  const allNormalsServed =
    baselineRuns.every((run) => run.normalFulfilled === normalProfile.requests.length) &&
    mixedRuns.every((run) => run.normalFulfilled === normalProfile.requests.length);
  const passed =
    p99Ratio <= GATE_THRESHOLDS.p99RatioMax &&
    allNormalsServed;
  return {
    gate: {
      name: 'p99-fairness',
      passed,
      thresholds: { p99RatioMax: GATE_THRESHOLDS.p99RatioMax, normalSuccessRateMin: GATE_THRESHOLDS.normalSuccessRateMin },
      metrics: {
        normalRequests: normalProfile.requests.length,
        repetitions,
        baseline: baselineRuns[baselineRuns.length - 1],
        mixed: mixedRuns[mixedRuns.length - 1],
        baselineP99Ms: round1(baselineP99),
        mixedP99Ms: round1(mixedP99),
        baselineP99Runs: baselineRuns.map((run) => round1(run.stats.p99)),
        mixedP99Runs: mixedRuns.map((run) => round1(run.stats.p99)),
        p99Ratio: round2(p99Ratio),
      },
    },
  };
}

/**
 * Gate 4 — batch throughput (worker-parallel dynamic batch kernel) must beat
 * sequential per-request processing by at least 10% on the identical load and
 * deterministic kernels. Paired, alternating rounds with warmup.
 */
async function runThroughputGate(config) {
  const profile = buildLoadProfile({ requestCount: config.throughputN, tenantCount: config.tenantCount, seed: 555 });
  const requests = profile.requests;
  const padding = profile.padding;
  const rounds = config.throughputRounds;
  const warmup = config.warmupRounds;

  const perProcessor = new DynamicBatchPreprocessor({
    cache: new NullCache(),
    renderer: createInlineRenderer({ yieldEveryRows: 0 }),
  });
  const perNullCache = new NullCache();
  const perRound = async () => {
    const startedAt = performance.now();
    for (const request of requests) {
      await perProcessor.processBatch({
        batch: { batchId: 'throughput-solo', requests: [request] },
        padding,
        cache: perNullCache,
      });
    }
    return performance.now() - startedAt;
  };

  const registry = new ResourceRegistry({ name: 'throughput-batch' });
  const pool = new WorkerKernelPool({ size: config.workers, registry });
  const batchProcessor = new DynamicBatchPreprocessor({
    registry,
    cache: new NullCache(),
    renderer: createWorkerRenderer(pool),
  });
  batchProcessor.workerPool = pool;
  const batchNullCache = new NullCache();
  const batcher = new DynamicBatcher({
    processor: batchProcessor,
    registry,
    maxBatchSize: 16,
    maxWaitMs: 2,
    maxInFlightWindows: config.workers,
    orderWindow: 'shortest-first',
    processOptions: { padding, cache: batchNullCache },
  });
  const batchRound = async () => {
    const startedAt = performance.now();
    const items = await Promise.all(requests.map((request) => batcher.submit(request)));
    await batcher.whenDrained();
    const elapsed = performance.now() - startedAt;
    const fulfilled = items.filter((item) => item.status === 'fulfilled').length;
    if (fulfilled !== requests.length) {
      throw new Error(`batch throughput round had ${fulfilled}/${requests.length} fulfilled`);
    }
    return elapsed;
  };

  for (let index = 0; index < warmup; index += 1) {
    await perRound();
    await batchRound();
  }
  const perTimes = [];
  const batchTimes = [];
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      perTimes.push(await perRound());
      batchTimes.push(await batchRound());
    } else {
      batchTimes.push(await batchRound());
      perTimes.push(await perRound());
    }
  }
  await batcher.close();

  const perMedian = median(perTimes);
  const batchMedian = median(batchTimes);
  const speedup = perMedian / batchMedian;
  const passed = speedup >= GATE_THRESHOLDS.throughputSpeedupMin;
  return {
    gate: {
      name: 'throughput-batch-vs-per-request',
      passed,
      thresholds: { speedupMin: GATE_THRESHOLDS.throughputSpeedupMin },
      metrics: {
        requests: requests.length,
        workers: config.workers,
        rounds,
        perRequestMsMedian: round1(perMedian),
        batchMsMedian: round1(batchMedian),
        perRequestTimesMs: perTimes.map(round1),
        batchTimesMs: batchTimes.map(round1),
        speedup: round3(speedup),
        throughputPerRequestRps: round1(requests.length / (perMedian / 1000)),
        throughputBatchRps: round1(requests.length / (batchMedian / 1000)),
        pool: pool.snapshot(),
      },
    },
  };
}

/**
 * Gate 5 — peak memory of the worker-backed batch configuration must stay
 * within 1.5x of the sequential per-request configuration. Measured in fresh
 * child processes with VmHWM high-water RSS.
 */
function runMemoryGate(config) {
  const probe = (mode) => {
    const result = spawnSync(
      process.execPath,
      [MEMORY_PROBE, '--mode', mode, '--n', String(config.memoryN), '--workers', String(config.workers)],
      { cwd: ROOT, encoding: 'utf8', timeout: 120000 },
    );
    if (result.status !== 0) {
      throw new Error(`memory probe ${mode} failed: ${result.stderr || result.stdout}`);
    }
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    const parsed = JSON.parse(lines[lines.length - 1]);
    if (parsed.error) throw new Error(`memory probe ${mode} error: ${parsed.error}`);
    return parsed;
  };
  const perRequest = probe('per-request');
  const batch = probe('batch');
  const ratio = batch.peakRssMB / Math.max(0.001, perRequest.peakRssMB);
  const passed = ratio <= GATE_THRESHOLDS.memoryRatioMax;
  return {
    gate: {
      name: 'peak-memory',
      passed,
      thresholds: { ratioMax: GATE_THRESHOLDS.memoryRatioMax },
      metrics: { perRequest, batch, peakRssRatio: round3(ratio) },
    },
  };
}

export async function runAcceptance(options = {}) {
  const fast = options.fast ?? false;
  const config = { ...defaultConfig(fast), ...(options.config ?? {}) };
  const startedAt = new Date();
  const gates = [];
  const errors = [];

  const runStep = async (name, fn) => {
    try {
      const outcome = await fn();
      gates.push(outcome.gate);
      return outcome;
    } catch (error) {
      errors.push({ step: name, message: error?.message ?? String(error), stack: error?.stack });
      gates.push({ name, passed: false, error: error?.message ?? String(error), metrics: {} });
      return null;
    }
  };

  const correctness = await runStep('correctness', () => runCorrectnessGate(config));
  await runStep('leaks', () => runLeakGate(config));
  await runStep('p99', () => runP99Gate(config));
  await runStep('throughput', () => runThroughputGate(config));
  if (options.skipMemory !== true) {
    await runStep('memory', () => Promise.resolve(runMemoryGate(config)));
  }

  const passed = gates.length > 0 && gates.every((gate) => gate.passed) && errors.length === 0;
  const report = {
    schema: 'image-preprocessing-acceptance/v1',
    uid: options.uid ?? '69617',
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    profile: fast ? 'fast' : 'full',
    node: process.version,
    platform: process.platform,
    config,
    thresholds: GATE_THRESHOLDS,
    gates,
    errors,
    passed,
    correctnessSummary: correctness
      ? {
          wrongSizes: correctness.report.wrongSizes.length,
          cachePollution: correctness.report.cachePollution.length,
          mismatchCount: correctness.gate.metrics.mismatchCount,
        }
      : null,
  };

  if (options.writeReport !== false) {
    const reportsDir = join(ROOT, 'reports');
    mkdirSync(reportsDir, { recursive: true });
    const reportPath = join(reportsDir, fast ? 'acceptance-fast-report.json' : 'acceptance-report.json');
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    report.reportPath = reportPath;
  }
  return report;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function printReport(report) {
  const line = (text = '') => process.stdout.write(`${text}\n`);
  line('============================================================');
  line('Image preprocessing dynamic-batch acceptance');
  line(`profile=${report.profile} node=${report.node} platform=${report.platform} passed=${report.passed}`);
  line('------------------------------------------------------------');
  for (const gate of report.gates) {
    const mark = gate.passed ? 'PASS' : 'FAIL';
    line(`[${mark}] ${gate.name}`);
    if (gate.error) line(`       error: ${gate.error}`);
    const metrics = gate.metrics ?? {};
    if (gate.name === 'correctness-isolation') {
      line(`       requests=${metrics.requests} fulfilled=${metrics.fulfilled} mismatches=${metrics.mismatchCount} wrongSizes=${metrics.wrongSizeCount} pollution=${metrics.cachePollutionCount} cacheSize=${metrics.cacheSize}`);
      line(`       negative control detected=${metrics.negativeControlDetected} (pollution findings ${metrics.negativePollutionFindings})`);
    } else if (gate.name === 'cancellation-leak') {
      line(`       stormA preAborted=${metrics.stormAPreAborted} cache=${metrics.stormACacheSize}; stormB fulfilled=${metrics.stormBFulfilled} canceled=${metrics.stormBCanceled} cache=${metrics.stormBCacheSize}; stormC fulfilled=${metrics.stormCFulfilled} canceled=${metrics.stormCCanceled}`);
      line(`       registry idle=${metrics.registry?.idle} activeOps=${metrics.registry?.activeOps} workerJobs=${metrics.registry?.activeWorkerJobs} timers=${metrics.registry?.activeTimers} pendingTimeouts=${metrics.pendingTimers} unhandled=${metrics.unhandledRejections}`);
      if (metrics.findings?.length) for (const finding of metrics.findings) line(`       LEAK: ${finding}`);
    } else if (gate.name === 'p99-fairness') {
      line(`       baseline p50=${metrics.baseline?.stats.p50.toFixed(2)} p95=${metrics.baseline?.stats.p95.toFixed(2)} p99=${metrics.baseline?.stats.p99.toFixed(2)}ms`);
      line(`       mixed    p50=${metrics.mixed?.stats.p50.toFixed(2)} p95=${metrics.mixed?.stats.p95.toFixed(2)} p99=${metrics.mixed?.stats.p99.toFixed(2)}ms ratio=${metrics.p99Ratio} (limit ${report.thresholds.p99RatioMax})`);
      line(`       normal fulfilled baseline=${metrics.baseline?.normalFulfilled}/${metrics.normalRequests} mixed=${metrics.mixed?.normalFulfilled}/${metrics.normalRequests}; adversaries=${JSON.stringify(metrics.mixed?.adversaryStatuses)}`);
    } else if (gate.name === 'throughput-batch-vs-per-request') {
      line(`       per-request median=${metrics.perRequestMsMedian}ms (${metrics.throughputPerRequestRps} req/s); batch workers=${metrics.workers} median=${metrics.batchMsMedian}ms (${metrics.throughputBatchRps} req/s)`);
      line(`       speedup=${metrics.speedup}x (gate >= ${report.thresholds.throughputSpeedupMin}); per rounds=[${metrics.perRequestTimesMs?.join(',')}] batch rounds=[${metrics.batchTimesMs?.join(',')}]`);
    } else if (gate.name === 'peak-memory') {
      line(`       per-request peakRSS=${metrics.perRequest?.peakRssMB.toFixed(1)}MB; batch peakRSS=${metrics.batch?.peakRssMB.toFixed(1)}MB; ratio=${metrics.peakRssRatio} (limit ${report.thresholds.memoryRatioMax})`);
    }
  }
  if (report.errors.length) {
    line('------------------------------------------------------------');
    for (const error of report.errors) line(`STEP ERROR ${error.step}: ${error.message}`);
  }
  line('============================================================');
  line(report.passed ? 'ACCEPTANCE GATES: ALL PASS' : 'ACCEPTANCE GATES: FAILED');
  if (report.reportPath) line(`report: ${report.reportPath}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const fast = args.includes('--fast');
  const skipMemory = args.includes('--skip-memory');
  runAcceptance({ fast, skipMemory })
    .then((report) => {
      printReport(report);
      process.exitCode = report.passed ? 0 : 1;
    })
    .catch((error) => {
      process.stderr.write(`acceptance crashed: ${error?.stack ?? error}\n`);
      process.exitCode = 1;
    });
}
