import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { runScenario } from '../src/scenario.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const root = join(testDir, '..');
const scenarioFiles = ['scenario.json', 'aspect-leak-scenario.json', 'cache-pollution-scenario.json'];

test('all declarative scenarios run and every recovery action succeeds', async () => {
  for (const file of scenarioFiles) {
    const scenario = JSON.parse(await readFile(join(root, 'examples', file), 'utf8'));
    const { view } = await runScenario(scenario);
    assert.ok(view, `${file} returns a view`);
    assert.ok(view.recovery, `${file} should execute its recovery plan`);
    const failedActions = view.recovery.actions.filter((action) => action.status === 'failed');
    assert.deepEqual(failedActions, [], `${file} recovery actions must all succeed`);
  }
});

test('CLI prints a parseable JSON report for the partial-failure scenario', () => {
  const stdout = execFileSync(
    process.execPath,
    [join(root, 'src', 'cli.js'), join(root, 'examples', 'scenario.json')],
    { cwd: root, encoding: 'utf8' },
  );
  const view = JSON.parse(stdout);
  assert.equal(view.resultStatus, 'partial');
  assert.equal(view.summary.failureCount, 1);
  assert.equal(view.summary.wrongSizeCount, 0);
  assert.equal(view.summary.cachePollutionCount, 0);
  assert.ok(
    view.recovery.actions.some((action) => action.type === 'recompute-request' && action.status === 'executed'),
  );
});

test('CLI reports the aspect-leak scenario with the headline finding', () => {
  const stdout = execFileSync(
    process.execPath,
    [join(root, 'src', 'cli.js'), join(root, 'examples', 'aspect-leak-scenario.json')],
    { cwd: root, encoding: 'utf8' },
  );
  const view = JSON.parse(stdout);
  assert.ok(view.wrongSizes.some((finding) => finding.kind === 'aspect-ratio-override'));
  assert.ok(view.recovery.actions.some((action) => action.type === 'reset-planner-state' && action.status === 'executed'));
});
