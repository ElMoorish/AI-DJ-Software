import { describe, it, expect } from 'vitest';
import {
  BeatGrid, beatIndexAt, beatInBar, ctxAtPos, equalPowerCurves, fractionalIndex, matchTempo,
  msAtBeatIndex, phaseCorrection, planTransition, posAtCtx, timeAtIndex, wrapPhase, pllStep, regularizeGrid, blendGains,
  PLL_MAX_ADJUST, TEMPO_MAX,
} from '../../src/audio/sync';

function grid(bpm: number, bars: number, firstDownbeatMs = 0): BeatGrid {
  const beat = 60000 / bpm;
  const beats = Array.from({ length: bars * 4 }, (_, i) => firstDownbeatMs + i * beat);
  return { bpm, beats_ms: beats, downbeats_ms: beats.filter((_, i) => i % 4 === 0) };
}

describe('grid indexing', () => {
  const g = grid(120, 16, 250);
  it('fractional beat index and its inverse', () => {
    expect(beatIndexAt(g, 250)).toBe(0);
    expect(beatIndexAt(g, 250 + 750)).toBeCloseTo(1.5, 12);
    expect(msAtBeatIndex(g, 1.5)).toBeCloseTo(1000, 12);
    expect(beatIndexAt(g, 0)).toBeCloseTo(-0.5, 12);          // extrapolated before
    expect(beatIndexAt(g, 250 + 70 * 500)).toBeCloseTo(70, 9); // extrapolated after
    for (const x of [-3.2, 0, 7.7, 63.01, 90]) expect(fractionalIndex(g.beats_ms, timeAtIndex(g.beats_ms, x))).toBeCloseTo(x, 9);
  });

  it('beat within the bar', () => {
    expect(beatInBar(g, 250)).toBeCloseTo(0, 12);
    expect(beatInBar(g, 250 + 3 * 500)).toBeCloseTo(3, 9);
    expect(beatInBar(g, 250 + 4 * 500)).toBeCloseTo(0, 9);
  });

  it('wraps phase to [-0.5, 0.5)', () => {
    expect(wrapPhase(0.25)).toBeCloseTo(0.25, 12);
    expect(wrapPhase(0.75)).toBeCloseTo(-0.25, 12);
    expect(wrapPhase(-1.3)).toBeCloseTo(-0.3, 12);
    expect(wrapPhase(3)).toBeCloseTo(0, 12);
  });
});

describe('tempo matching', () => {
  it('plain ratio when in range', () => {
    expect(matchTempo(128, 124)).toEqual({ rate: 128 / 124, ratio: 1 });
  });
  it('half/double time when the plain ratio is out of range', () => {
    expect(matchTempo(124, 214)).toEqual({ rate: 248 / 214, ratio: 2 });   // 214 BPM track plays as 124 half-time grid
    expect(matchTempo(70, 128)!.ratio).toBe(2);
    expect(matchTempo(200, 100)!.ratio).toBe(0.5);
  });
  it('null when nothing fits', () => {
    expect(matchTempo(128, 90)).toBeNull();          // 1.42, 2.84, 0.71: none in ±16 %
    expect(matchTempo(128, 0)).toBeNull();
  });
});

describe('phase correction', () => {
  it('speeds the slave up when the master is ahead, bounded', () => {
    expect(phaseCorrection(0.05, 0.47)).toBeGreaterThan(1);
    expect(phaseCorrection(-0.05, 0.47)).toBeLessThan(1);
    expect(phaseCorrection(0.4, 0.47)).toBeCloseTo(1 + PLL_MAX_ADJUST, 12);
    expect(phaseCorrection(0.001, 0.47)).toBe(1);             // deadband
  });

  it('a simulated lock converges from a 30 ms offset to < 1 ms within 4 s', () => {
    const beatSec = 60 / 128;
    let err = 0.03 / beatSec;                                  // beats
    for (let t = 0; t < 4; t += 0.1) {
      const corr = phaseCorrection(err, beatSec);
      err -= ((corr - 1) * 0.1) / beatSec;                     // slave advances faster
    }
    expect(Math.abs(err * beatSec)).toBeLessThan(0.001);
  });
});

describe('PI phase lock', () => {
  it('removes a constant tempo mismatch completely (no steady-state lag)', () => {
    const beatSec = 60 / 124;
    const drift = 0.0025;                                      // slave grid runs 0.25 % fast
    const st = { integral: 0 };
    let eSec = 0, mult = 1, worstLate = 0;
    for (let t = 0; t < 30; t += 0.1) {
      eSec += (drift - (mult - 1)) * 0.1;                         // master − slave grows by (drift − correction)
      mult = pllStep(st, eSec / beatSec, beatSec, 0.1);
      if (t > 15) worstLate = Math.max(worstLate, Math.abs(eSec));
    }
    expect(worstLate).toBeLessThan(0.0002);                    // < 0.2 ms after settling
    expect(mult - 1).toBeCloseTo(drift, 4);                    // the integral learned the mismatch
  });
});

describe('anchor maths', () => {
  it('posAtCtx / ctxAtPos are inverses', () => {
    const a = { contextTime: 10, positionSec: 30, rate: 1.04 };
    expect(posAtCtx(a, 12)).toBeCloseTo(32.08, 12);
    expect(ctxAtPos(a, posAtCtx(a, 17.3))).toBeCloseTo(17.3, 12);
  });
});

describe('transition planning', () => {
  const A = grid(124, 110, 990);                              // like Brain Dance
  const B = grid(128, 112, 1810);                             // like Exit the Premises
  const anchorA = { contextTime: 100, positionSec: 60, rate: 1 };
  const base = {
    earliestCtx: 100.05,
    from: { anchor: anchorA, grid: A, durationMs: 215_000, outroMs: A.downbeats_ms[95] },
    to: { grid: B, durationMs: 210_000, introMs: B.downbeats_ms[0] },
    bars: 16,
  };

  it('starts on the OUTRO downbeat; the incoming bars coincide with the outgoing ones', () => {
    // OUTRO at bar 87 leaves 22 bars: room for the full 16.
    const p = planTransition({ ...base, from: { ...base.from, outroMs: A.downbeats_ms[87] } })!;
    expect(p.startReason).toBe('outro');
    expect(p.fromStartMs).toBe(A.downbeats_ms[87]);
    expect(p.toRate).toBeCloseTo(124 / 128, 12);
    expect(p.startCtx).toBeCloseTo(ctxAtPos(anchorA, A.downbeats_ms[87] / 1000), 12);
    // Every incoming bar line lands on an outgoing bar line during the blend.
    for (let k = 0; k <= p.bars; k++) {
      const tIn = p.startCtx + ((B.downbeats_ms[k] - p.toOffsetMs) / 1000) / p.toRate;
      const tOut = ctxAtPos(anchorA, A.downbeats_ms[87 + k] / 1000);
      expect(Math.abs(tIn - tOut)).toBeLessThan(1e-9);
    }
    expect(p.bars).toBe(16);
    expect(p.dropAligned).toBe(false);                        // no BEAT cue: bass swap half way
    expect(p.swapCtx).toBeCloseTo(p.startCtx + 8 * p.barSec, 9);
    expect(p.endCtx).toBeCloseTo(p.startCtx + 16 * p.barSec, 9);
  });

  it('a short tail after OUTRO moves the mix-out back by a phrase instead of shortening the blend', () => {
    const p = planTransition(base)!;                          // OUTRO at bar 95: only 12 full bars left
    expect(p.fromStartMs).toBe(A.downbeats_ms[87]);
    expect(p.bars).toBe(16);
  });

  it('drop-aligned: the incoming BEAT cue lands as the blend ends; bass swap on the drop', () => {
    const p = planTransition({ ...base, from: { ...base.from, outroMs: A.downbeats_ms[87] }, to: { ...base.to, beatMs: B.downbeats_ms[40] } })!;
    expect(p.dropAligned).toBe(true);
    expect(p.bars).toBe(16);
    expect(p.toOffsetMs).toBe(B.downbeats_ms[24]);            // 16 bars before BEAT
    const beatAt = p.startCtx + ((B.downbeats_ms[40] - p.toOffsetMs) / 1000) / p.toRate;
    expect(beatAt).toBeCloseTo(p.endCtx, 9);
    expect(p.swapCtx).toBeCloseTo(p.endCtx - p.beatSec, 9);
    // the blend ends on the OUTRO downbeat instead of starting there
    expect(p.fromStartMs).toBe(A.downbeats_ms[87 - 16]);
    expect(p.endCtx).toBeCloseTo(ctxAtPos(anchorA, A.downbeats_ms[87] / 1000), 9);
    // a 10-bar intro: the blend is 8 bars, the drop still lands at the end
    const q = planTransition({ ...base, from: { ...base.from, outroMs: A.downbeats_ms[87] }, to: { ...base.to, beatMs: B.downbeats_ms[10] } })!;
    expect(q.bars).toBe(8);
    expect(q.toOffsetMs).toBe(B.downbeats_ms[2]);
    expect(q.fromStartMs).toBe(A.downbeats_ms[87 - 8]);
    // a 6-bar intro cannot carry it: enter at INTRO, swap half way
    const r = planTransition({ ...base, from: { ...base.from, outroMs: A.downbeats_ms[87] }, to: { ...base.to, beatMs: B.downbeats_ms[6] } })!;
    expect(r.dropAligned).toBe(false);
    expect(r.toOffsetMs).toBe(B.downbeats_ms[0]);
    expect(r.fromStartMs).toBe(A.downbeats_ms[87]);          // not drop-aligned: starts on OUTRO
  });

  it('blend gains: incoming up over the first 3/4, outgoing whole until its fade start', () => {
    expect(blendGains(0, 0.25)).toEqual({ in: 0, out: 1 });
    expect(blendGains(0.75, 0.25).in).toBeCloseTo(1, 12);
    expect(blendGains(1, 0.25).out).toBeCloseTo(0, 12);
    expect(blendGains(0.9, 0.9375).out).toBe(1);             // drop-aligned: whole until the last bar
    expect(blendGains(0.96875, 0.9375).out).toBeCloseTo(Math.SQRT1_2, 9);
  });

  it('OUTRO already passed: starts on the next 8-bar phrase', () => {
    const p = planTransition({ ...base, from: { ...base.from, outroMs: A.downbeats_ms[20] } })!;
    expect(p.startReason).toBe('phrase');
    const startBar = A.downbeats_ms.indexOf(p.fromStartMs);
    expect(startBar % 8).toBe(0);
    expect(p.fromStartMs).toBeGreaterThan(60_000);
    expect(p.bars).toBe(16);
  });

  it('no tempo match possible → null', () => {
    expect(planTransition({ ...base, to: { ...base.to, grid: grid(90, 50) } })).toBeNull();
  });

  it('respects the outgoing deck\'s current rate', () => {
    const p = planTransition({ ...base, from: { ...base.from, anchor: { ...anchorA, rate: 1.03 } } })!;
    expect(p.toRate).toBeCloseTo((124 * 1.03) / 128, 12);
    expect(p.toRate).toBeLessThanOrEqual(TEMPO_MAX);
  });
});

describe('equal-power curves', () => {
  it('constant power, correct ends', () => {
    const [o, i] = equalPowerCurves(65);
    expect(o[0]).toBe(1); expect(i[0]).toBe(0);
    expect(o[64]).toBeCloseTo(0, 6); expect(i[64]).toBeCloseTo(1, 6);
    for (let k = 0; k < 65; k++) expect(o[k] ** 2 + i[k] ** 2).toBeCloseTo(1, 6);
  });
});

describe('constant-tempo grid regularisation', () => {
  it('repairs a steady grid whose sparse intro was mis-tracked (like Exit the Premises)', () => {
    const g = grid(128, 100, 1810);
    const truth = [...g.beats_ms];
    // First 11 beats off by up to ±105 ms, plus 2 ms jitter everywhere.
    const noisy = g.beats_ms.map((t, i) => t + (i < 11 ? [60, -105, 80, -40, 95, -70, 30, -90, 50, -60, 40][i] : (i % 3) - 1) * (i < 11 ? 1 : 2));
    const r = regularizeGrid({ ...g, beats_ms: noisy }, 200_000);
    expect(r.regular).toBe(true);
    expect(r.outliers).toBeGreaterThanOrEqual(8);
    expect(r.grid.bpm).toBeCloseTo(128, 1);
    for (let i = 0; i < 20; i++) {
      const k = r.grid.beats_ms.findIndex(t => Math.abs(t - truth[i]) < 5);
      expect(k).toBeGreaterThanOrEqual(0);                   // every true beat is on the new grid (±5 ms)
    }
    expect(r.grid.beats_ms[0]).toBeGreaterThanOrEqual(0);
    expect(r.grid.beats_ms.at(-1)!).toBeGreaterThan(199_000); // extended over the track
    // Bar phase kept: downbeats coincide with the true downbeats.
    expect(r.grid.downbeats_ms.some(t => Math.abs(t - 1810) < 5)).toBe(true);
    expect(r.grid.downbeats_ms.some(t => Math.abs(t - (1810 + 4 * 60000 / 128)) < 5)).toBe(true);
  });

  it('leaves a track with a real tempo change alone', () => {
    const a = Array.from({ length: 64 }, (_, i) => i * 500);              // 120 BPM
    const b = Array.from({ length: 64 }, (_, i) => a[63] + (i + 1) * 60000 / 132);
    const beats = [...a, ...b];
    const r = regularizeGrid({ bpm: 126, beats_ms: beats, downbeats_ms: beats.filter((_, i) => i % 4 === 0) });
    expect(r.regular).toBe(false);
    expect(r.grid.beats_ms).toBe(beats);
  });

  it('the planner snaps OUTRO/INTRO cues onto the (regularised) downbeats', () => {
    const A = grid(124, 110, 990);
    const B = grid(128, 112, 1810);
    const p = planTransition({
      earliestCtx: 100.05,
      from: { anchor: { contextTime: 100, positionSec: 60, rate: 1 }, grid: A, durationMs: 215_000, outroMs: A.downbeats_ms[80] + 7 },
      to: { grid: B, durationMs: 210_000, introMs: B.downbeats_ms[0] - 9 },
      bars: 8,
    })!;
    expect(p.fromStartMs).toBe(A.downbeats_ms[80]);
    expect(p.toOffsetMs).toBe(B.downbeats_ms[0]);
  });
});
