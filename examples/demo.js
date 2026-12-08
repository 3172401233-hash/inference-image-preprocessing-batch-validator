#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runScenario } from '../src/scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const scenarios = [
  'scenario.json',
  'aspect-leak-scenario.json',
  'cache-pollution-scenario.json',
];

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function printFinding(title, findings) {
  if (findings.length === 0) {
    line(`  ${title}: none`);
    return;
  }
  line(`  ${title} (${findings.length}):`);
  for (const finding of findings) {
    const target = finding.requestId ? ` [${finding.requestId}]` : '';
    line(`    - ${finding.kind}${target}: ${finding.detail ?? finding.message ?? ''}`);
    if (finding.expected?.content && finding.actual?.content) {
      line(`      expected content ${finding.expected.content.width}x${finding.expected.content.height}`);
      line(`      actual   content ${finding.actual.content.width}x${finding.actual.content.height}`);
    }
    if (finding.key) line(`      key: ${finding.key}`);
  }
}

for (const file of scenarios) {
  const scenario = JSON.parse(await readFile(join(here, file), 'utf8'));
  const { view } = await runScenario(scenario);
  line('============================================================');
  line(`Scenario: ${view.name} (${file})`);
  line(`  batch status: ${view.resultStatus}; canvas: ${JSON.stringify(view.canvas)}`);
  line(
    `  summary: fulfilled=${view.summary.fulfilled} rejected=${view.summary.rejected} canceled=${view.summary.canceled} ` +
      `cacheHits=${view.summary.cacheHits} stored=${view.summary.cacheStored} ` +
      `wrongSizes=${view.summary.wrongSizeCount} pollution=${view.summary.cachePollutionCount} failures=${view.summary.failureCount}`,
  );
  printFinding('Wrong sizes', view.wrongSizes);
  printFinding('Cache pollution', view.cachePollution);
  printFinding('Failure events', view.failures.map((event) => ({
    kind: event.code,
    requestId: event.requestId,
    detail: `${event.stage}: ${event.message}`,
  })));
  line('  Recovery actions:');
  for (const action of view.recoveryActions) {
    line(`    - ${action.id} ${action.type} -> ${action.status} ${action.result ? JSON.stringify(action.result) : ''}`);
  }
  if (view.recovery) {
    const failed = view.recovery.actions.filter((action) => action.status === 'failed');
    line(`  Recovery result: ${view.recovery.actions.length} actions, ${failed.length} failed, invalidated ${view.recovery.invalidatedKeys.length} key(s)`);
    for (const recovered of view.recovery.recovered) {
      for (const item of recovered.items) {
        line(`    recomputed ${item.requestId}: ${item.status} (cache ${item.cache})`);
      }
    }
  }
  line('  Note: deterministic synthetic tensors only; no real vision model or image decoder is called.');
}
line('============================================================');
