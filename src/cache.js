/**
 * In-memory preprocessing content cache. Entries store the post-resize/crop
 * (pre-batch-padding) tensor together with explicit ownership metadata.
 *
 * The cache records key overwrites and ownership collisions so the validator
 * can detect pollution even when a caller supplies a bad key strategy.
 */
export class PreprocessCache {
  constructor({ name = 'preprocess-cache', maxEntries = 256, clock = () => Date.now() } = {}) {
    this.name = name;
    this.maxEntries = maxEntries;
    this.clock = clock;
    this._entries = new Map();
    this.overwrites = [];
    this.collisions = [];
    this.hitCount = 0;
    this.missCount = 0;
    this.writeCount = 0;
  }

  get size() {
    return this._entries.size;
  }

  get(key) {
    const entry = this._entries.get(key);
    if (!entry) return undefined;
    this.hitCount += 1;
    entry.hits += 1;
    entry.lastAccessedAt = this.clock();
    return entry;
  }

  peek(key) {
    return this._entries.get(key);
  }

  has(key) {
    return this._entries.has(key);
  }

  set(key, value, owner, metadata = {}) {
    const now = this.clock();
    const existing = this._entries.get(key);
    if (existing) {
      this.overwrites.push({ key, previousOwner: existing.owner ?? null, nextOwner: owner ?? null, at: now });
      if (!sameOwnerIdentity(existing.owner, owner)) {
        this.collisions.push({ key, previousOwner: existing.owner ?? null, nextOwner: owner ?? null, at: now });
      }
    }
    const entry = {
      key,
      value,
      owner: owner ? { ...owner } : null,
      metadata: { ...metadata },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastAccessedAt: now,
      hits: existing?.hits ?? 0,
    };
    this._entries.set(key, entry);
    this.writeCount += 1;
    this._evictIfNeeded();
    return entry;
  }

  delete(key) {
    return this._entries.delete(key);
  }

  clear() {
    const count = this._entries.size;
    this._entries.clear();
    return count;
  }

  entries() {
    return [...this._entries.values()].map((entry) => ({
      key: entry.key,
      owner: entry.owner,
      hits: entry.hits,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      checksum: typeof entry.value?.checksum === 'function' ? entry.value.checksum() : null,
      shape: entry.value?.shape ?? null,
    }));
  }

  keys() {
    return [...this._entries.keys()];
  }

  _evictIfNeeded() {
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      this._entries.delete(oldestKey);
    }
  }
}

/**
 * No-op cache for throughput benchmarks that must isolate preprocessing and
 * batch assembly cost from cache bookkeeping. It never stores anything.
 */
export class NullCache {
  constructor() {
    this.name = 'null-cache';
    this.overwrites = [];
    this.collisions = [];
    this.hitCount = 0;
    this.missCount = 0;
    this.writeCount = 0;
  }

  get size() {
    return 0;
  }

  get() {
    this.missCount += 1;
    return undefined;
  }

  peek() {
    return undefined;
  }

  has() {
    return false;
  }

  set() {
    this.writeCount += 1;
    return null;
  }

  delete() {
    return false;
  }

  clear() {
    return 0;
  }

  entries() {
    return [];
  }

  keys() {
    return [];
  }
}

function sameOwnerIdentity(previous, next) {
  return Boolean(
    previous &&
      next &&
      previous.tenantId === next.tenantId &&
      previous.contentHash === next.contentHash &&
      previous.paramsHash === next.paramsHash,
  );
}
