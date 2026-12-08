import { sha256Hex, stableStringify } from './hash.js';

export const KEY_VERSION = 'pp-content-v1';

/**
 * Hash of everything that changes the cached *content* tensor (resize/crop
 * geometry and normalization). Batch canvas/padding placement is applied
 * after cache lookup and therefore intentionally excluded.
 */
export function paramsFingerprint(spec, normalize = null, version = KEY_VERSION) {
  return sha256Hex(
    stableStringify({
      v: version,
      resize: spec,
      normalize: normalize ?? null,
    }),
  ).slice(0, 16);
}

/**
 * Correct request-scoped cache key: tenant namespace + request identity +
 * image content identity + preprocessing parameter fingerprint. Two
 * tenants that reuse the same requestId never collide.
 */
export function buildRequestCacheKey({
  tenantId,
  requestId,
  meta,
  spec,
  normalize = null,
  version = KEY_VERSION,
  includeRequestId = true,
}) {
  const paramsHash = paramsFingerprint(spec, normalize, version);
  const material = stableStringify({
    v: version,
    tenant: tenantId,
    request: includeRequestId ? requestId : null,
    image: meta.imageId,
    content: meta.contentHash,
    params: paramsHash,
  });
  const digest = sha256Hex(material).slice(0, 32);
  const identitySegment = includeRequestId ? requestId : 'content-addressed';
  return `pp:${tenantId}:${identitySegment}:${digest}`;
}

/**
 * Default safe key strategy. `includeRequestId: false` switches to a
 * content-addressed key that can be shared by different requests of the same
 * tenant/image/params (tenant boundary is still part of the key).
 */
export function requestScopedKeyStrategy(options = {}) {
  const includeRequestId = options.includeRequestId ?? true;
  const version = options.version ?? KEY_VERSION;
  return Object.freeze({
    name: includeRequestId ? 'request-scoped' : 'tenant-content-addressed',
    includeRequestId,
    keyFor({ request, meta, spec, normalize }) {
      return buildRequestCacheKey({
        tenantId: request.tenantId,
        requestId: request.requestId,
        meta,
        spec,
        normalize,
        version,
        includeRequestId,
      });
    },
  });
}

/**
 * Legacy buggy strategy under audit: every request in a batch shares one
 * key derived from the batch id. This causes cross-request and
 * cross-tenant cache hits / overwrites.
 */
export function batchScopedKeyStrategy(options = {}) {
  const prefix = options.prefix ?? 'batch-cache';
  return Object.freeze({
    name: 'batch-scoped-legacy',
    keyFor({ batch }) {
      return `${prefix}:${batch.batchId}`;
    },
  });
}

/**
 * Resolves the `cacheKey` input accepted by runValidation:
 *  - 'request' / 'request-scoped' -> safe per-request strategy (default)
 *  - 'batch' / 'batch-scoped'      -> legacy batch key (audited fault)
 *  - a strategy object with keyFor  -> used as-is
 *  - a function                     -> wrapped as keyFor(context)
 *  - any other string               -> static key (every request shares it)
 */
export function resolveKeyStrategy(input = {}) {
  if (input.keyStrategy && typeof input.keyStrategy.keyFor === 'function') {
    return input.keyStrategy;
  }
  const cacheKey = input.cacheKey;
  if (cacheKey === undefined || cacheKey === null) {
    return requestScopedKeyStrategy({ includeRequestId: input.includeRequestId ?? true });
  }
  if (typeof cacheKey === 'string') {
    if (cacheKey === 'request' || cacheKey === 'request-scoped') {
      return requestScopedKeyStrategy({ includeRequestId: input.includeRequestId ?? true });
    }
    if (cacheKey === 'batch' || cacheKey === 'batch-scoped' || cacheKey === 'batch-scoped-legacy') {
      return batchScopedKeyStrategy();
    }
    return Object.freeze({
      name: `static-key:${cacheKey.slice(0, 24)}`,
      keyFor: () => cacheKey,
    });
  }
  if (typeof cacheKey === 'function') {
    return Object.freeze({
      name: input.cacheKeyName ?? 'custom-cache-key',
      keyFor: (context) => cacheKey(context),
    });
  }
  if (typeof cacheKey === 'object' && typeof cacheKey.keyFor === 'function') {
    return cacheKey;
  }
  throw new TypeError('cacheKey must be a strategy object, keyFor function, "request", "batch", or a static key string');
}

/**
 * The security/identity portion of a cache owner. Request id is attribution
 * only; the isolation boundary is tenant + image content + parameter hash.
 */
export function ownerIdentityMatches(owner, identity) {
  return Boolean(
    owner &&
      owner.tenantId === identity.tenantId &&
      owner.contentHash === identity.contentHash &&
      owner.paramsHash === identity.paramsHash,
  );
}
