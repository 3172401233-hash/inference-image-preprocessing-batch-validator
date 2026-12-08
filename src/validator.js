import { normalizeResizeSpec, planResize, comparePlans } from './geometry.js';
import { createSourceImage, renderResize, cropTensor, normalizeTensor } from './imaging.js';
import { paramsFingerprint } from './keys.js';

let findingSequence = 0;

function findingId(prefix) {
  findingSequence += 1;
  return `${prefix}-${findingSequence.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Renders the canonical content tensor for a request using the pure
 * reference planner. Used to prove whether a served/cached tensor is the
 * correct one for that request's own metadata and spec.
 */
export function renderCanonicalContent(request, metadata, plan) {
  const source = createSourceImage(metadata);
  let tensor = renderResize(source, plan);
  if (plan.crop) tensor = cropTensor(tensor, plan.crop);
  const normalize = request.normalize ?? null;
  if (normalize) tensor = normalizeTensor(tensor, normalize);
  return tensor;
}

/**
 * Builds the validation report: wrong sizes / aspect leaks, cache
 * pollution (key collisions, foreign-owner hits, cache overwrite history)
 * and normalized failure events. Recovery actions are planned separately
 * by `planRecovery`.
 */
export function buildValidationReport(result, batch, options = {}) {
  const requestsById = new Map((batch?.requests ?? []).map((request) => [request.requestId, request]));
  const wrongSizes = [];
  const cachePollution = [];

  for (const item of result.items) {
    const request = requestsById.get(item.requestId) ?? {};
    if (item.status !== 'fulfilled') continue;
    auditGeometry(item, request, result.batchId, wrongSizes);
    auditTensorConsistency(item, request, result.canvas, result.batchId, wrongSizes);
  }

  for (const pollution of result.pollution ?? []) {
    cachePollution.push(normalizePollution(pollution));
  }
  analyzeKeyGroups(result.items, cachePollution);
  if (options.cache) analyzeCacheHistory(options.cache, cachePollution);

  const failures = (result.failures ?? []).map((event) => ({ ...event }));
  const itemsById = new Map(result.items.map((item) => [item.requestId, item]));
  for (const finding of wrongSizes) {
    const item = itemsById.get(finding.requestId);
    if (item && finding.cacheKey === undefined) {
      finding.cacheKey = item.cacheKey ?? item.rawCacheKey ?? null;
      finding.cacheStatus = item.cache?.status ?? null;
    }
  }
  return {
    schema: 'preprocessing-validation-report/v1',
    batchId: result.batchId,
    status: result.status,
    generatedAt: new Date().toISOString(),
    summary: {
      ...(result.summary ?? {}),
      wrongSizeCount: wrongSizes.length,
      cachePollutionCount: cachePollution.length,
      failureCount: failures.length,
    },
    wrongSizes,
    cachePollution,
    failures,
  };
}

function auditGeometry(item, request, batchId, wrongSizes) {
  let expectedPlan;
  try {
    const spec = normalizeResizeSpec(request.resize ?? {});
    expectedPlan = planResize(item.meta, spec);
  } catch (error) {
    wrongSizes.push({
      id: findingId('ws'),
      kind: 'invalid-config',
      severity: 'error',
      batchId,
      requestId: item.requestId,
      tenantId: item.tenantId,
      imageId: item.imageId,
      code: error.code,
      message: error.message,
    });
    return;
  }
  if (!item.plan) return;

  const mismatches = comparePlans(item.plan, expectedPlan);
  if (mismatches.length === 0) return;
  const aspectLeak =
    item.plan.leak?.kind === 'aspect-ratio-override' ||
    (item.plan.aspectPreservedAtResize === false && expectedPlan.aspectPreservedAtResize === true);
  wrongSizes.push({
    id: findingId('ws'),
    kind: aspectLeak ? 'aspect-ratio-override' : 'dimension-mismatch',
    severity: 'error',
    batchId,
    requestId: item.requestId,
    tenantId: item.tenantId,
    imageId: item.imageId,
    detail: aspectLeak
      ? 'the request aspect ratio was overridden by shared/min_edge state from another request'
      : 'actual resize/crop dimensions diverge from the canonical per-request geometry',
    expected: {
      sourceAspect: expectedPlan.sourceAspect,
      resized: expectedPlan.resized,
      content: expectedPlan.content,
      crop: expectedPlan.crop,
    },
    actual: {
      sourceAspect: item.plan.sourceAspect,
      resized: item.plan.resized,
      content: item.plan.content,
      crop: item.plan.crop ?? null,
      leak: item.plan.leak ?? null,
    },
    mismatches,
  });
}

function auditTensorConsistency(item, request, canvas, batchId, wrongSizes) {
  if (item.padded) {
    const [channels, height, width] = item.padded.shape;
    if (canvas && (height !== canvas.height || width !== canvas.width)) {
      wrongSizes.push({
        id: findingId('ws'),
        kind: 'tensor-shape-mismatch',
        severity: 'error',
        batchId,
        requestId: item.requestId,
        tenantId: item.tenantId,
        imageId: item.imageId,
        expected: { shape: [channels, canvas.height, canvas.width] },
        actual: { shape: [channels, height, width] },
      });
    }
    if (item.roi && item.plan && (item.roi.width !== item.plan.content.width || item.roi.height !== item.plan.content.height)) {
      wrongSizes.push({
        id: findingId('ws'),
        kind: 'roi-mismatch',
        severity: 'error',
        batchId,
        requestId: item.requestId,
        tenantId: item.tenantId,
        imageId: item.imageId,
        expected: { x: item.roi.x, y: item.roi.y, width: item.plan.content.width, height: item.plan.content.height },
        actual: { ...item.roi },
      });
    }
  }

  try {
    const spec = normalizeResizeSpec(request.resize ?? {});
    const expectedPlan = planResize(item.meta, spec);
    const expectedContent = renderCanonicalContent(request, item.meta, expectedPlan);
    if (expectedContent.checksum() !== item.content.checksum()) {
      const hasGeometryFinding = wrongSizes.some(
        (finding) =>
          finding.requestId === item.requestId &&
          (finding.kind === 'aspect-ratio-override' || finding.kind === 'dimension-mismatch'),
      );
      if (!hasGeometryFinding) {
        wrongSizes.push({
          id: findingId('ws'),
          kind: 'cache-content-mismatch',
          severity: 'error',
          batchId,
          requestId: item.requestId,
          tenantId: item.tenantId,
          imageId: item.imageId,
          detail: 'served or cached tensor bytes do not match the canonical per-request preprocessing',
          expectedChecksum: expectedContent.checksum(),
          actualChecksum: item.content.checksum(),
        });
      }
    }
  } catch {
    // Configuration/geometry errors are recorded by auditGeometry.
  }
}

function analyzeKeyGroups(items, cachePollution) {
  const groups = new Map();
  for (const item of items) {
    const key = item.rawCacheKey ?? item.cacheKey;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const [key, group] of groups) {
    const tenantIds = [...new Set(group.map((item) => item.tenantId).filter(Boolean))];
    const contentHashes = [...new Set(group.map((item) => item.meta?.contentHash ?? item.imageId))];
    const paramsHashes = [...new Set(group.map((item) => (item.spec ? paramsFingerprint(item.spec, item.normalize ?? null) : null)).filter(Boolean))];
    const identityConflict = tenantIds.length > 1 || contentHashes.length > 1 || paramsHashes.length > 1;
    if (!identityConflict) continue;
    cachePollution.push({
      id: findingId('cp'),
      kind: 'key-collision',
      severity: 'error',
      key,
      detail: `cache key shared by ${group.length} requests across ${tenantIds.length} tenant(s), ${contentHashes.length} content identity(ies) and ${paramsHashes.length} parameter fingerprint(s)`,
      requestIds: group.map((item) => item.requestId),
      tenantIds,
      contentHashes,
      paramsHashes,
      outcomes: group.map((item) => ({ requestId: item.requestId, status: item.status, cache: item.cache?.status ?? null })),
    });
  }
}

function analyzeCacheHistory(cache, cachePollution) {
  for (const record of cache.collisions ?? []) {
    cachePollution.push({
      id: findingId('cp'),
      kind: 'cache-overwrite',
      severity: 'error',
      key: record.key,
      detail: 'cache key was overwritten by an entry with a different owner identity',
      previousOwner: record.previousOwner ?? null,
      nextOwner: record.nextOwner ?? null,
      at: record.at,
    });
  }
}

function normalizePollution(pollution) {
  return { severity: 'error', ...pollution, id: pollution.id ?? findingId('cp') };
}
