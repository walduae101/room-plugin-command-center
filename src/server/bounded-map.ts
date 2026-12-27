/**
 * Insertion-order LRU/FIFO bounded Map with optional per-entry TTL eviction.
 * Prevents unbounded memory growth in long-running 24/7 overnight orchestration.
 */
export class BoundedMap<K, V> {
  private readonly map = new Map<K, { value: V; expiresAt: number | null }>();
  private readonly maxSize: number;
  private readonly ttlMs: number | null;

  constructor(maxSize = 500, ttlMs?: number) {
    this.maxSize = Math.max(1, maxSize);
    this.ttlMs = typeof ttlMs === "number" && ttlMs > 0 ? ttlMs : null;
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency for LRU behavior.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V, overrideTtlMs?: number): this {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      this.pruneExpired();
      while (this.map.size >= this.maxSize) {
        const oldestKey = this.map.keys().next().value;
        if (oldestKey === undefined) break;
        this.map.delete(oldestKey);
      }
    }
    const effectiveTtl =
      typeof overrideTtlMs === "number" && overrideTtlMs > 0
        ? overrideTtlMs
        : this.ttlMs;
    this.map.set(key, {
      value,
      expiresAt: effectiveTtl !== null ? Date.now() + effectiveTtl : null,
    });
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    this.pruneExpired();
    return this.map.size;
  }

  entries(): IterableIterator<[K, V]> {
    this.pruneExpired();
    const snapshot: Array<[K, V]> = [];
    for (const [k, entry] of this.map.entries()) {
      snapshot.push([k, entry.value]);
    }
    return snapshot[Symbol.iterator]();
  }

  keys(): IterableIterator<K> {
    this.pruneExpired();
    return Array.from(this.map.keys())[Symbol.iterator]();
  }

  values(): IterableIterator<V> {
    this.pruneExpired();
    const vals: V[] = [];
    for (const entry of this.map.values()) {
      vals.push(entry.value);
    }
    return vals[Symbol.iterator]();
  }

  pruneExpired(now = Date.now()): number {
    if (this.ttlMs === null) return 0;
    let removed = 0;
    for (const [k, entry] of this.map.entries()) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.map.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}
