/**
 * Size-bounded LRU cache.
 *
 * Capacity is measured in arbitrary "cost" units supplied by `sizeOf`
 * (bytes for decoded PCM). Map iteration order is insertion order, so the
 * first key is always the least recently used one: `get` re-inserts a hit.
 */
export interface LruCacheOptions<V> {
  /** Maximum total cost held before least-recently-used entries are evicted. */
  maxCost: number;
  /** Cost of one value (e.g. byte size). Defaults to 1 per entry. */
  sizeOf?: (value: V) => number;
  /** Called after an entry leaves the cache (eviction, delete or clear). */
  onEvict?: (key: string, value: V) => void;
}

export class LruCache<V> {
  private readonly map = new Map<string, { value: V; cost: number }>();
  private readonly maxCost: number;
  private readonly sizeOf: (value: V) => number;
  private readonly onEvict?: (key: string, value: V) => void;
  private totalCost = 0;

  constructor(opts: LruCacheOptions<V>) {
    if (!(opts.maxCost > 0)) throw new Error('LruCache: maxCost must be > 0');
    this.maxCost = opts.maxCost;
    this.sizeOf = opts.sizeOf ?? (() => 1);
    this.onEvict = opts.onEvict;
  }

  get size(): number { return this.map.size; }
  get cost(): number { return this.totalCost; }
  get capacity(): number { return this.maxCost; }

  has(key: string): boolean { return this.map.has(key); }

  /** Returns the value and marks it most recently used. */
  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  /** Reads without touching recency (for diagnostics). */
  peek(key: string): V | undefined {
    return this.map.get(key)?.value;
  }

  /**
   * Inserts or replaces a value. A value whose own cost exceeds the whole
   * capacity is not cached (returns false) so it cannot flush everything else.
   */
  set(key: string, value: V): boolean {
    const cost = Math.max(0, this.sizeOf(value));
    if (cost > this.maxCost) return false;
    if (this.map.has(key)) this.delete(key);
    this.map.set(key, { value, cost });
    this.totalCost += cost;
    this.evictToFit(key);
    return true;
  }

  delete(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.map.delete(key);
    this.totalCost -= entry.cost;
    this.onEvict?.(key, entry.value);
    return true;
  }

  clear(): void {
    for (const key of Array.from(this.map.keys())) this.delete(key);
  }

  keys(): string[] { return Array.from(this.map.keys()); }

  /** Evicts LRU entries until under capacity, never evicting `keep`. */
  private evictToFit(keep: string): void {
    for (const key of this.map.keys()) {
      if (this.totalCost <= this.maxCost) break;
      if (key === keep) continue;
      this.delete(key);
    }
  }
}
