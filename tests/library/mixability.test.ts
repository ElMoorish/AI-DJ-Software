import { describe, it, expect } from 'vitest';
import { measureMixability, isMixable } from '../../src-electron/audio/mixability';

const SR = 4000;
/** Stereo test signal: a kick-like 55 Hz pulse every 0.5 s plus a 1 kHz tone, with optional silences. */
function signal(seconds: number, opts: { bass?: boolean; gapsAt?: number[]; gapLen?: number } = {}) {
  const n = seconds * SR, x = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0.2 * Math.sin(2 * Math.PI * 1000 * t);
    if (opts.bass !== false) v += 0.6 * Math.sin(2 * Math.PI * 55 * t) * Math.exp(-((t % 0.5) / 0.08));
    if (opts.gapsAt?.some(g => t >= g && t < g + (opts.gapLen ?? 1))) v = 0;
    x[2 * i] = v; x[2 * i + 1] = v;
  }
  return x;
}

describe('mixability', () => {
  it('music with a kick passes', () => {
    const m = measureMixability(signal(60), SR);
    expect(m.gaps).toBe(0);
    expect(m.bassRatio).toBeGreaterThan(0.25);
    expect(isMixable(m)).toBe(true);
  });

  it('repeated dropouts (vocal packs) fail', () => {
    const m = measureMixability(signal(60, { gapsAt: [10, 20, 30, 40] }), SR);
    expect(m.gaps).toBe(4);
    expect(isMixable(m)).toBe(false);
  });

  it('no kick or bass (acapella) fails', () => {
    const m = measureMixability(signal(60, { bass: false }), SR);
    expect(m.bassRatio).toBeLessThan(0.05);
    expect(isMixable(m)).toBe(false);
  });

  it('one deliberate stop is fine; not measured is never excluded', () => {
    expect(isMixable(measureMixability(signal(60, { gapsAt: [30], gapLen: 0.6 }), SR))).toBe(true);
    expect(isMixable(null)).toBe(true);
  });
});

describe('bass-in bar', () => {
  it('found on the track grid where the kick starts', () => {
    // 8 s of tone only, then the kick: 2 s bars → bar 4 (8 s).
    const x = signal(40);
    for (let i = 0; i < 8 * SR; i++) { const v = 0.2 * Math.sin(2 * Math.PI * 1000 * i / SR); x[2 * i] = v; x[2 * i + 1] = v; }
    const downbeats = Array.from({ length: 20 }, (_, k) => k * 2000);
    expect(measureMixability(x, SR, downbeats).bassInMs).toBe(8000);
    expect(measureMixability(signal(40), SR, downbeats).bassInMs).toBe(0);
    expect(measureMixability(x, SR).bassInMs).toBeUndefined();      // no grid: not measured
  });
});
