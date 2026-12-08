import { DynamicBatchPreprocessor } from './batch-processor.js';
import { PreprocessEventBus } from './events.js';
import { buildValidationReport } from './validator.js';
import { planRecovery } from './recovery.js';
import { resolveKeyStrategy } from './keys.js';

/**
 * End-to-end entry point: accepts image metadata, per-request resize/crop
 * specs, batch padding config, the cache-key strategy/input, scripted
 * failure events and an abort signal; runs the pipeline and returns the
 * batch result (per-request tensors + cache ownership), validation report
 * (wrong sizes / cache pollution / failures) and planned recovery actions.
 */
export async function runValidation(input = {}) {
  const bus = input.bus ?? new PreprocessEventBus();
  const keyStrategy = resolveKeyStrategy(input);
  const processor = new DynamicBatchPreprocessor({
    cache: input.cache,
    keyStrategy,
    planner: input.planner,
    bus,
    collisionPolicy: input.collisionPolicy,
    scheduler: input.scheduler,
    failureEvents: input.failureEvents,
  });
  const batch = input.batch ?? input;
  const result = await processor.processBatch({ ...input, batch, keyStrategy });
  const report = buildValidationReport(result, batch, { cache: input.cache ?? processor.cache });
  const recoveryActions = planRecovery(report);
  return { processor, bus, result, report, recoveryActions };
}
