import { PipelineError, ERROR_CODES } from './errors.js';
import { cancellableDelay } from './resources.js';
import { normalizeResizeSpec, computeResized, applyCrop } from './geometry.js';

/**
 * Turns scripted failure events into stage-level faults.
 *
 * Failure event shape:
 *   { id?, requestId?: string|'*', stage?: string|'*', code?, message?, once? }
 *
 * `requestId`/`stage` default to `'*'`; rules fire once by default. Each
 * processBatch call builds a fresh injector, so recovery runs with an empty
 * failure list replay cleanly.
 */
export function createFaultInjector(failureEvents = []) {
  const rules = (failureEvents ?? []).map((event, index) => ({
    id: event.id ?? `fault-${index}`,
    requestId: event.requestId ?? '*',
    stage: event.stage ?? '*',
    code: event.code ?? ERROR_CODES.RESIZE_FAILED,
    message: event.message ?? 'injected preprocessing failure event',
    error: event.error ?? null,
    delayMs: Number.isFinite(event.delayMs) ? event.delayMs : 0,
    slowOnly: event.slowOnly === true,
    once: event.once ?? true,
    fired: false,
  }));

  return {
    rules,
    check({ requestId, stage }) {
      for (const rule of rules) {
        if (rule.fired && rule.once) continue;
        if (rule.slowOnly) continue;
        const requestMatches = rule.requestId === '*' || rule.requestId === requestId;
        const stageMatches = rule.stage === '*' || rule.stage === stage;
        if (requestMatches && stageMatches) {
          if (rule.once) rule.fired = true;
          if (rule.error instanceof Error) return rule.error;
          return new PipelineError(rule.code, rule.message, {
            injected: true,
            faultId: rule.id,
            requestId,
            stage,
          });
        }
      }
      return null;
    },
    /**
     * Honours scripted `delayMs` slow-fault rules before the fault is thrown.
     * The delay is cancellable via `signal` and registered with `registry` so
     * cancellation releases the timer immediately.
     */
    async pause({ requestId, stage, signal = null, registry = null } = {}) {
      for (const rule of rules) {
        if (!rule.delayMs) continue;
        if (rule.fired && rule.once) continue;
        const requestMatches = rule.requestId === '*' || rule.requestId === requestId;
        const stageMatches = rule.stage === '*' || rule.stage === stage;
        if (requestMatches && stageMatches) {
          await cancellableDelay(rule.delayMs, signal, registry, `fault-delay:${rule.id}`);
          return rule.delayMs;
        }
      }
      return 0;
    },
  };
}

/**
 * Faulty planner that reproduces the reported production bug: a min_edge
 * request stores its source aspect ratio in shared closure state, and a
 * later request is sized with that leaked aspect ratio instead of its own.
 *
 * This planner is deliberately NOT the default. The validator uses it as a
 * deterministic fault reference to prove wrong-size detection and recovery.
 */
export function createAspectLeakPlanner(options = {}) {
  const log = options.log ?? [];
  const state = {
    lastMinEdgeAspect: null,
    lastMinEdgeRequestId: null,
    calls: 0,
    leaks: 0,
  };

  const planner = function aspectLeakPlanner(metadata, specInput, context = {}) {
    const spec = normalizeResizeSpec(specInput);
    const { scale, resized } = computeResized(metadata, spec);
    let effectiveResized = resized;
    let leak = null;

    if (spec.strategy === 'min_edge') {
      state.lastMinEdgeAspect = metadata.width / metadata.height;
      state.lastMinEdgeRequestId = context.requestId ?? null;
    } else if (state.lastMinEdgeAspect !== null) {
      state.leaks += 1;
      const leakedHeight = Math.max(1, Math.round(resized.width / state.lastMinEdgeAspect));
      effectiveResized = { width: resized.width, height: leakedHeight };
      leak = {
        kind: 'aspect-ratio-override',
        writerRequestId: state.lastMinEdgeRequestId,
        leakedAspect: state.lastMinEdgeAspect,
        correctResized: { ...resized },
        actualResized: { ...effectiveResized },
      };
    }

    const { crop, content } = applyCrop(effectiveResized, spec);
    state.calls += 1;
    const aspectTolerance = 1 / Math.max(effectiveResized.width, effectiveResized.height) + 1e-6;
    const actualAspect = effectiveResized.width / effectiveResized.height;
    const plan = {
      planner: 'aspect-leak-legacy',
      strategy: spec.strategy,
      spec,
      source: { width: metadata.width, height: metadata.height },
      scale,
      resized: { width: effectiveResized.width, height: effectiveResized.height, aspect: actualAspect },
      crop,
      content: { width: content.width, height: content.height, aspect: content.width / content.height },
      sourceAspect: metadata.width / metadata.height,
      aspectTolerance,
      aspectPreservedAtResize: Math.abs(actualAspect - metadata.width / metadata.height) <= aspectTolerance,
      leak,
    };
    log.push({
      requestId: context.requestId ?? null,
      strategy: spec.strategy,
      leaked: Boolean(leak),
      ...(leak ? { leak } : {}),
    });
    return plan;
  };

  Object.defineProperty(planner, 'name', {
    value: 'aspect-leak-legacy',
    configurable: true,
    writable: true,
  });
  planner.state = state;
  planner.reset = () => {
    state.lastMinEdgeAspect = null;
    state.lastMinEdgeRequestId = null;
    state.calls = 0;
    state.leaks = 0;
  };
  return planner;
}
