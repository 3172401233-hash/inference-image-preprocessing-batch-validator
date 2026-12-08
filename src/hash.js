import { createHash } from 'node:crypto';

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function fnv1a32(input) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function seedFromContentHash(contentHash) {
  const prefix = String(contentHash ?? '').replace(/[^0-9a-fA-F]/g, '').slice(0, 8);
  return (parseInt(prefix || '00000000', 16) >>> 0) || 0x9e3779b9;
}

/**
 * Deterministic JSON serialization with sorted object keys, so cache key
 * material is independent of property insertion order.
 */
export function stableStringify(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value instanceof Map) {
    return `{${[...value.entries()]
      .map(([key, item]) => `${JSON.stringify(String(key))}:${stableStringify(item)}`)
      .join(',')}}`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
