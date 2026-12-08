import { runValidation } from './orchestrator.js';
import { RecoveryManager } from './recovery.js';
import { PreprocessCache } from './cache.js';
import { createAspectLeakPlanner } from './faults.js';

/**
 * Runs a declarative scenario (used by the CLI and examples) and optionally
 * executes the recovery plan. Returns a JSON-safe `view` plus the live run
 * objects for assertions/demos.
 */
export async function runScenario(scenario, options = {}) {
  const executeRecovery = options.executeRecovery ?? scenario.executeRecovery ?? true;
  const cache = new PreprocessCache({ name: `scenario-${scenario.name ?? 'run'}` });
  const leakLog = [];
  const planner = scenario.planner === 'leaky' ? createAspectLeakPlanner({ log: leakLog }) : undefined;
  const startedAt = Date.now();

  const run = await runValidation({
    batch: scenario.batch,
    padding: scenario.padding ?? {},
    failureEvents: scenario.failureEvents ?? [],
    cacheKey: scenario.cacheKey ?? 'request',
    keyStrategy: scenario.keyStrategy,
    planner,
    cache,
    collisionPolicy: scenario.collisionPolicy ?? 'reject',
  });

  let recovery = null;
  if (executeRecovery && run.recoveryActions.length > 0) {
    const manager = new RecoveryManager({ cache, processor: run.processor });
    recovery = await manager.execute(run.recoveryActions, {
      batch: scenario.batch,
      cache,
      processor: run.processor,
      planner: planner ?? run.processor.planner,
      padding: scenario.padding ?? {},
      failureEvents: [],
      signal: new AbortController().signal,
    });
  }

  const view = {
    name: scenario.name ?? null,
    elapsedMs: Date.now() - startedAt,
    resultStatus: run.result.status,
    canvas: run.result.canvas,
    summary: run.report.summary,
    wrongSizes: run.report.wrongSizes,
    cachePollution: run.report.cachePollution,
    failures: run.report.failures,
    recoveryActions: run.recoveryActions.map((action) => ({
      id: action.id,
      type: action.type,
      target: action.target ?? null,
      status: action.status,
      result: action.result ?? null,
      error: action.error ?? null,
    })),
    recovery: recovery
      ? {
          invalidatedKeys: recovery.invalidatedKeys,
          actions: recovery.actions.map((action) => ({
            id: action.id,
            type: action.type,
            status: action.status,
            result: action.result ?? null,
            error: action.error ?? null,
          })),
          recovered: recovery.recoveredResults.map((recoveryResult) => ({
            batchId: recoveryResult.batchId,
            status: recoveryResult.status,
            items: recoveryResult.items.map((item) => ({
              requestId: item.requestId,
              status: item.status,
              code: item.error?.code ?? null,
              cache: item.cache?.status ?? null,
              cacheKey: item.cacheKey ?? null,
            })),
          })),
        }
      : null,
    leakLog,
  };
  return { view, run, recovery, cache };
}
