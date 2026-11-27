import { LruCache } from './lruCache';

/**
 * In-memory decoded-PCM cache.
 *
 * Decoded `AudioBuffer`s are held in a byte-bounded LRU so re-auditioning a
 * track, reloading it onto the other deck, or looping a segment never goes
 * back to disk or through the decoder again. Concurrent requests for the same
 * track share one in-flight decode.
 */

/** Minimal shape of a decoded buffer (structural, so tests need no DOM). */
export interface PcmBufferLike {
  readonly length: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly duration: number;
}

export type BytesLoader = (trackId: string) => Promise<ArrayBuffer>;
export type PcmDecoder<B> = (bytes: ArrayBuffer) => Promise<B>;

/** Default budget: 512 MiB of float32 PCM ≈ 25 min of 44.1 kHz stereo audio. */
export const DEFAULT_PCM_CACHE_BYTES = 512 * 1024 * 1024;

/** Bytes a decoded buffer occupies (Web Audio stores float32 per channel). */
export function pcmBytes(buf: PcmBufferLike): number {
  return buf.length * buf.numberOfChannels * 4;
}

export interface PcmCacheStats {
  hits: number;
  misses: number;
  entries: number;
  bytes: number;
  capacityBytes: number;
}

export class PcmCache<B extends PcmBufferLike> {
  private readonly lru: LruCache<B>;
  private readonly inflight = new Map<string, Promise<B>>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly load: BytesLoader,
    private readonly decode: PcmDecoder<B>,
    maxBytes: number = DEFAULT_PCM_CACHE_BYTES,
  ) {
    this.lru = new LruCache<B>({ maxCost: maxBytes, sizeOf: pcmBytes });
  }

  /** Returns the decoded buffer, decoding at most once per cache residency. */
  get(trackId: string): Promise<B> {
    const cached = this.lru.get(trackId);
    if (cached) {
      this.hits++;
      return Promise.resolve(cached);
    }
    const pending = this.inflight.get(trackId);
    if (pending) {
      this.hits++;
      return pending;
    }
    this.misses++;
    const job = (async () => {
      try {
        const bytes = await this.load(trackId);
        const buf = await this.decode(bytes);
        this.lru.set(trackId, buf);
        return buf;
      } finally {
        this.inflight.delete(trackId);
      }
    })();
    this.inflight.set(trackId, job);
    return job;
  }

  /** Warms the cache without awaiting (e.g. the next track in a playlist). */
  prefetch(trackId: string): void {
    this.get(trackId).catch(() => { /* surfaced again on the real load */ });
  }

  has(trackId: string): boolean { return this.lru.has(trackId); }
  evict(trackId: string): void { this.lru.delete(trackId); }
  clear(): void { this.lru.clear(); }

  stats(): PcmCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      entries: this.lru.size,
      bytes: this.lru.cost,
      capacityBytes: this.lru.capacity,
    };
  }
}
