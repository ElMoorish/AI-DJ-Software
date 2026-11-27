import { describe, it, expect, vi } from 'vitest';
import { LruCache } from '../../src/audio/lruCache';
import { PcmCache, pcmBytes } from '../../src/audio/pcmCache';
import {
  snapToFrame, makeLoopWindow, foldIntoLoop, positionAt, reanchor, beatsToSec, clampSeek,
} from '../../src/audio/transport';
import { crossfadeGains, dbToGain, gainToDb, smoothTo, clampEqDb } from '../../src/audio/params';
import { FakeAudioBuffer, FakeParam } from './fakeAudio';

describe('LruCache', () => {
  it('evicts least recently used entries by cost', () => {
    const evicted: string[] = [];
    const c = new LruCache<number>({ maxCost: 10, sizeOf: v => v, onEvict: k => evicted.push(k) });
    c.set('a', 4); c.set('b', 4);
    c.get('a');              // a is now most recent
    c.set('c', 4);           // 12 > 10 → evict LRU = b
    expect(evicted).toEqual(['b']);
    expect(c.keys()).toEqual(['a', 'c']);
    expect(c.cost).toBe(8);
  });

  it('refuses a single value larger than capacity instead of flushing everything', () => {
    const c = new LruCache<number>({ maxCost: 10, sizeOf: v => v });
    c.set('a', 5);
    expect(c.set('huge', 11)).toBe(false);
    expect(c.has('a')).toBe(true);
  });

  it('replacing a key updates the cost', () => {
    const c = new LruCache<number>({ maxCost: 10, sizeOf: v => v });
    c.set('a', 3); c.set('a', 7);
    expect(c.cost).toBe(7);
    expect(c.size).toBe(1);
  });
});

describe('PcmCache', () => {
  const mk = (bytes = 1024 * 1024 * 1024) => {
    const load = vi.fn(async (_id: string) => new ArrayBuffer(8));
    const decode = vi.fn(async (_b: ArrayBuffer) => new FakeAudioBuffer(44100, 60));
    return { load, decode, cache: new PcmCache(load, decode, bytes) };
  };

  it('decodes once and serves repeats from memory', async () => {
    const { load, decode, cache } = mk();
    const a = await cache.get('t1');
    const b = await cache.get('t1');
    expect(a).toBe(b);
    expect(load).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
  });

  it('shares one in-flight decode between concurrent requests', async () => {
    const { decode, cache } = mk();
    const [a, b] = await Promise.all([cache.get('t1'), cache.get('t1')]);
    expect(a).toBe(b);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('bounds memory and re-decodes only after eviction', async () => {
    const one = pcmBytes(new FakeAudioBuffer(44100, 60));
    const { decode, cache } = mk(one * 2);
    await cache.get('t1'); await cache.get('t2'); await cache.get('t3'); // t1 evicted
    expect(cache.has('t1')).toBe(false);
    expect(cache.stats().bytes).toBeLessThanOrEqual(one * 2);
    await cache.get('t1');
    expect(decode).toHaveBeenCalledTimes(4);
  });

  it('does not cache failures', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('disk')).mockResolvedValue(new ArrayBuffer(8));
    const cache = new PcmCache(load, async () => new FakeAudioBuffer(44100, 1));
    await expect(cache.get('t')).rejects.toThrow('disk');
    await expect(cache.get('t')).resolves.toBeTruthy();
  });
});

describe('transport math', () => {
  it('snaps to whole sample frames', () => {
    const sr = 44100;
    const s = snapToFrame(1.2345678, sr);
    expect(Number.isInteger(Math.round(s * sr * 1e6) / 1e6)).toBe(true);
    expect(Math.abs(s * sr - Math.round(s * sr))).toBeLessThan(1e-6);
    expect(Math.abs(s - 1.2345678)).toBeLessThanOrEqual(0.5 / sr);
  });

  it('builds frame-aligned, clamped loop windows and rejects empty ones', () => {
    const w = makeLoopWindow(10.00001, 12.00001, 48000, 100)!;
    expect(w.startSec * 48000).toBeCloseTo(Math.round(w.startSec * 48000), 6);
    expect(w.endSec * 48000).toBeCloseTo(Math.round(w.endSec * 48000), 6);
    expect(makeLoopWindow(5, 5, 48000, 100)).toBeNull();
    expect(makeLoopWindow(6, 5, 48000, 100)).toBeNull();
    expect(makeLoopWindow(99, 150, 48000, 100)!.endSec).toBe(100);
  });

  it('folds positions into the loop like AudioBufferSourceNode', () => {
    const loop = { startSec: 10, endSec: 12 };
    expect(foldIntoLoop(9, loop)).toBe(9);          // before the loop: untouched
    expect(foldIntoLoop(11.5, loop)).toBe(11.5);
    expect(foldIntoLoop(12, loop)).toBe(10);        // exactly at end wraps to start
    expect(foldIntoLoop(13.25, loop)).toBeCloseTo(11.25, 12);
    expect(foldIntoLoop(110, loop)).toBeCloseTo(10, 9); // many wraps, no drift
  });

  it('derives position from the audio clock with rate and loop', () => {
    const anchor = { contextTime: 5, positionSec: 30, rate: 1.05 };
    expect(positionAt(anchor, 7, null, 300)).toBeCloseTo(32.1, 12);
    expect(positionAt(anchor, 4, null, 300)).toBe(30);           // clock before anchor
    expect(positionAt(anchor, 1000, null, 300)).toBe(300);       // clamped at end
    const loop = { startSec: 31, endSec: 32 };
    expect(positionAt(anchor, 7, loop, 300)).toBeCloseTo(31.1, 9);
  });

  it('re-anchoring keeps the playhead continuous across rate changes', () => {
    const a = { contextTime: 0, positionSec: 0, rate: 1 };
    const b = reanchor(a, 10, 1.1, null, 300);
    expect(b.positionSec).toBeCloseTo(10, 12);
    expect(positionAt(b, 10, null, 300)).toBeCloseTo(positionAt(a, 10, null, 300), 12);
    expect(positionAt(b, 20, null, 300)).toBeCloseTo(21, 12);
  });

  it('helpers', () => {
    expect(beatsToSec(4, 120)).toBe(2);
    expect(clampSeek(-1, 10)).toBe(0);
    expect(clampSeek(NaN, 10)).toBe(0);
    expect(clampSeek(11, 10)).toBe(10);
  });
});

describe('params', () => {
  it('equal-power crossfade keeps constant power', () => {
    for (const t of [0, 0.1, 0.25, 0.5, 0.75, 1]) {
      const [a, b] = crossfadeGains(t);
      expect(a * a + b * b).toBeCloseTo(1, 12);
    }
    expect(crossfadeGains(0)).toEqual([1, 0]);
    expect(crossfadeGains(2)[1]).toBeCloseTo(1, 12); // clamped
  });

  it('dB conversions and EQ clamp', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
    expect(gainToDb(0)).toBe(-Infinity);
    expect(clampEqDb(-40)).toBe(-12);
    expect(clampEqDb(40)).toBe(6);
  });

  it('smoothTo pins the current value then glides with setTargetAtTime', () => {
    const p = new FakeParam(0.5);
    smoothTo(p, 1, 2, 0.01);
    expect(p.events).toEqual([
      { kind: 'cancel', time: 2 },
      { kind: 'setValueAtTime', value: 0.5, time: 2 },
      { kind: 'setTargetAtTime', target: 1, time: 2, tc: 0.01 },
    ]);
  });
});
