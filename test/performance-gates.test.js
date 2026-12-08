import test from 'node:test';
import assert from 'node:assert/strict';

import { runAcceptance, GATE_THRESHOLDS } from '../src/index.js';

/**
 * End-to-end SLA gates over the real mixed-size / multi-tenant load:
 * zero correctness/cache leaks, zero cancellation resource leaks, P99
 * fairness under adversarial load, >=10% batch throughput and <=1.5x peak
 * memory. Runs the `fast` profile so `npm test` stays quick; the full profile
 * is `npm run acceptance`.
 */
test('fast acceptance load passes every correctness, leak, P99, throughput and memory gate', { timeout: 120000 }, async () => {
  const report = await runAcceptance({ fast: true, writeReport: false });

  for (const gate of report.gates) {
    if (!gate.passed) {
      assert.fail(`gate ${gate.name} failed: ${gate.error ?? JSON.stringify(gate.metrics, null, 2)}`);
    }
  }
  assert.equal(report.passed, true, `acceptance report should pass: ${report.errors.map((e) => e.message).join('; ')}`);

  const byName = new Map(report.gates.map((gate) => [gate.name, gate]));
  const correctness = byName.get('correctness-isolation');
  const leaks = byName.get('cancellation-leak');
  const p99 = byName.get('p99-fairness');
  const throughput = byName.get('throughput-batch-vs-per-request');
  const memory = byName.get('peak-memory');

  assert.equal(correctness.metrics.mismatchCount, 0);
  assert.equal(correctness.metrics.wrongSizeCount, 0);
  assert.equal(correctness.metrics.cachePollutionCount, 0);
  assert.ok(correctness.metrics.negativeControlDetected, 'legacy batch key must be detected');

  assert.equal(leaks.metrics.registry.idle, true);
  assert.equal(leaks.metrics.pendingTimers, 0);
  assert.equal(leaks.metrics.unhandledRejections, 0);
  assert.equal(leaks.metrics.stormACacheSize, 0);

  assert.ok(p99.metrics.p99Ratio <= GATE_THRESHOLDS.p99RatioMax);
  assert.equal(p99.metrics.mixed.normalFulfilled, p99.metrics.normalRequests);

  assert.ok(throughput.metrics.speedup >= GATE_THRESHOLDS.throughputSpeedupMin,
    `batch speedup ${throughput.metrics.speedup}x below ${GATE_THRESHOLDS.throughputSpeedupMin}x`);
  assert.ok(memory.metrics.peakRssRatio <= GATE_THRESHOLDS.memoryRatioMax,
    `memory ratio ${memory.metrics.peakRssRatio} above ${GATE_THRESHOLDS.memoryRatioMax}`);

  console.log(
    `[acceptance-fast] correctness=${correctness.metrics.fulfilled}/${correctness.metrics.requests} ` +
      `p99Ratio=${p99.metrics.p99Ratio} speedup=${throughput.metrics.speedup}x ` +
      `memoryRatio=${memory.metrics.peakRssRatio} leaks=${JSON.stringify(leaks.metrics.registry)}`,
  );
});
