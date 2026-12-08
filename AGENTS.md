# AGENTS.md

Zero-dependency Node.js (>=24.16.0) ESM project. Verification commands:

- `npm test` — `node --test --test-timeout=120000`, 43 cases (~7s). Includes
  `test/performance-gates.test.js`, which runs the fast acceptance load and
  asserts every SLA gate.
- `npm run acceptance` — full gated load (~15–30s on a loaded shared machine),
  writes `reports/acceptance-report.json`, exits non-zero on any failed gate.
- `npm run acceptance:fast` — faster gate profile used by `npm test` logic.
- `npm run demo` and `npm run validate:*` — deterministic scenarios/CLI.

The acceptance gates (see `src/acceptance.js` and `src/load-profile.js`):

1. correctness/isolation: mixed sizes × tenants, every item verified against
   the canonical pure geometry/kernel; zero mismatches/wrongSizes/pollution;
   the legacy batch-key negative control must be detected.
2. cancellation-leak: pre-aborted and mid-flight storm loads (inline and
   worker pool) leave `ResourceRegistry` idle, zero pending Timeout handles,
   zero unhandled rejections and no poisoned cache entries.
3. p99-fairness: normal-request P99 under heavy/slow/cancel adversaries vs
   normal-only median P99 ratio <= 2.0, 100% normal success.
4. throughput: worker-backed dynamic batch median vs sequential per-request
   median speedup >= 1.10 (paired alternating rounds with warmup/median).
5. peak-memory: batch vs per-request child-process VmHWM RSS ratio <= 1.5.

Invariants to preserve when editing:

- `planResize(metadata, spec)` is pure and per-request; specs are frozen.
  Never add shared mutable resize/aspect state to the default path.
  `createAspectLeakPlanner` is the only deliberate fault reference.
- Cache keys stay tenant/content/params scoped (request id optional); the
  cache stores pre-padding content tensors only; batch padding/fusion happens
  after lookup. Only fully successful requests write cache.
- Cancellation must propagate at stage boundaries and inside kernels
  (per-row abort checks); every timer created for delays/flush must be
  registry-tracked and cleared/self-unregistered on fire or abort. Do not
  `unref()` in-flight stage-delay timers — that can end the process while
  requests are pending.
- `DynamicBatcher` fairness (tenant round-robin windows, batch/wait caps,
  bounded concurrency, shortest-first ordering) is part of the P99 guarantee;
  keep windows mixed-tenant and keep per-request failure isolation.
- Tensors are deterministic synthetic metadata-driven values; do not add
  image decoding or vision-model dependencies. Keep the package dependency-free.
- New behavior needs a `node:test` case; keep `npm test` green and keep the
  acceptance thresholds achievable with margin on a loaded machine (use
  medians/paired rounds rather than single-run timings).
