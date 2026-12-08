import { requestScopedKeyStrategy } from './keys.js';

function actionId(index) {
  return `act-${String(index + 1).padStart(3, '0')}`;
}

/**
 * Converts a validation report into ordered, deduplicated recovery actions:
 * switch to request-scoped keys, invalidate/purge polluted keys, reset
 * leaky planner state, and recompute/retry affected requests.
 */
export function planRecovery(report) {
  const actions = [];
  const seen = new Set();
  const add = (action) => {
    const dedupeKey = `${action.type}::${JSON.stringify(action.target ?? null)}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    actions.push({ id: actionId(actions.length), status: 'planned', ...action });
  };

  const pollution = report.cachePollution ?? [];
  const wrongSizes = report.wrongSizes ?? [];
  const failures = report.failures ?? [];

  if (pollution.some((finding) => ['key-collision', 'cross-owner-hit', 'cache-overwrite', 'batch-scoped-key'].includes(finding.kind))) {
    add({
      type: 'switch-key-strategy',
      target: { strategy: 'request-scoped' },
      reason: 'cache-pollution',
      description: 'Replace batch/shared cache keys with tenant+request+content+params keys',
    });
  }

  for (const finding of pollution) {
    if (finding.key) {
      add({
        type: 'invalidate-cache-key',
        target: { key: finding.key },
        reason: finding.id,
        description: `Delete polluted cache entry ${finding.key}`,
      });
    }
  }
  const pollutedKeys = [...new Set(pollution.map((finding) => finding.key).filter(Boolean))];
  if (pollutedKeys.length > 0) {
    add({
      type: 'purge-polluted-keys',
      target: { keys: pollutedKeys },
      reason: 'cache-pollution',
      description: 'Purge every key implicated in pollution findings',
    });
  }

  for (const finding of wrongSizes) {
    if (finding.cacheKey) {
      add({
        type: 'invalidate-cache-key',
        target: { key: finding.cacheKey },
        reason: finding.id,
        description: `Invalidate cached tensor implicated by ${finding.kind} before recompute`,
      });
    }
    if (finding.kind === 'aspect-ratio-override' || finding.kind === 'dimension-mismatch') {
      add({
        type: 'reset-planner-state',
        target: { planner: 'aspect-leak' },
        reason: finding.id,
        description: 'Reset shared/leaked resize planner state before recomputing',
      });
    }
    add({
      type: 'recompute-request',
      target: { batchId: finding.batchId, requestId: finding.requestId },
      reason: finding.id,
      description: `Recompute request ${finding.requestId} with canonical per-request geometry`,
    });
  }

  for (const failure of failures) {
    add({
      type: failure.canceled ? 'retry-canceled' : 'recompute-request',
      target: { batchId: failure.batchId, requestId: failure.requestId },
      reason: failure.id,
      description: failure.canceled
        ? `Retry canceled request ${failure.requestId} with a fresh signal`
        : `Recompute failed request ${failure.requestId} (${failure.code})`,
    });
  }

  return actions;
}

/**
 * Executes the planned actions against a cache/processor/batch context.
 * Recompute actions run a single-request recovery batch and collect results.
 */
export class RecoveryManager {
  constructor({ cache = null, processor = null } = {}) {
    this.cache = cache;
    this.processor = processor;
  }

  async execute(actions, context = {}) {
    const cache = context.cache ?? this.cache ?? context.processor?.cache ?? null;
    const processor = context.processor ?? this.processor;
    const recoveredResults = [];
    const invalidatedKeys = [];

    for (const action of actions) {
      try {
        switch (action.type) {
          case 'switch-key-strategy': {
            const strategy = requestScopedKeyStrategy({ includeRequestId: context.includeRequestId ?? true });
            context.keyStrategy = strategy;
            if (processor) processor.keyStrategy = strategy;
            action.status = 'executed';
            action.result = { strategy: strategy.name };
            break;
          }
          case 'invalidate-cache-key': {
            const deleted = cache ? cache.delete(action.target.key) : false;
            if (deleted) invalidatedKeys.push(action.target.key);
            action.status = 'executed';
            action.result = { key: action.target.key, deleted };
            break;
          }
          case 'purge-polluted-keys': {
            const keys = action.target.keys ?? [];
            let deleted = 0;
            for (const key of keys) {
              if (cache?.delete(key)) {
                deleted += 1;
                invalidatedKeys.push(key);
              }
            }
            action.status = 'executed';
            action.result = { requested: keys.length, deleted };
            break;
          }
          case 'reset-planner-state': {
            const planner = context.planner ?? processor?.planner ?? null;
            if (planner && typeof planner.reset === 'function') {
              planner.reset();
              action.status = 'executed';
              action.result = { reset: true, planner: planner.name ?? 'planner' };
            } else {
              action.status = 'executed';
              action.result = { reset: false, reason: 'planner has no mutable state' };
            }
            break;
          }
          case 'recompute-request':
          case 'retry-canceled': {
            const batch = context.batch;
            const request = batch?.requests?.find((candidate) => candidate.requestId === action.target.requestId);
            if (!request) {
              action.status = 'skipped';
              action.result = { reason: 'request-not-found-in-batch' };
              break;
            }
            if (!processor) {
              throw new Error('RecoveryManager requires a DynamicBatchPreprocessor to recompute requests');
            }
            const recoveryBatch = {
              batchId: `${batch.batchId ?? 'batch'}:recovery:${action.target.requestId}:${recoveredResults.length}`,
              requests: [request],
            };
            const recoveryResult = await processor.processBatch({
              batch: recoveryBatch,
              cache,
              keyStrategy: context.keyStrategy ?? processor.keyStrategy,
              planner: context.planner ?? processor.planner,
              padding: context.padding ?? batch.padding ?? {},
              signal: context.signal ?? new AbortController().signal,
              failureEvents: context.failureEvents ?? [],
              collisionPolicy: context.collisionPolicy ?? 'reject',
            });
            recoveredResults.push(recoveryResult);
            const item = recoveryResult.items[0];
            action.status = item?.status === 'fulfilled' ? 'executed' : 'failed';
            action.result = {
              batchId: recoveryResult.batchId,
              itemStatus: item?.status ?? null,
              code: item?.error?.code ?? null,
              cacheStatus: item?.cache?.status ?? null,
              cacheKey: item?.cacheKey ?? null,
            };
            break;
          }
          default:
            action.status = 'skipped';
            action.result = { reason: `unknown action type ${action.type}` };
        }
      } catch (error) {
        action.status = 'failed';
        action.error = { code: error?.code ?? null, message: error?.message ?? String(error) };
      }
    }

    return { actions, recoveredResults, invalidatedKeys };
  }
}
