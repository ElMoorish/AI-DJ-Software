import { describe, it, expect } from 'vitest';
import {
  HOT_CUE_LABELS, StructureAnalysis, StructureSection, barGrid, generateHotCues, mergeCues,
  makeUserCue, nearestIndex, quantizeCue, snapToGrid, emptyCueSet,
} from '../../src/audio/cues';

const BPM = 128;
const BEAT = 60000 / BPM;
const BAR = 4 * BEAT;

/** Builds an analysis from [energy, bars, cluster] section specs on a 128 BPM grid. */
function track(spec: [number, number, number][], firstDownbeatMs = 0): StructureAnalysis {
  const totalBars = spec.reduce((n, [, b]) => n + b, 0);
  const downbeats = Array.from({ length: totalBars }, (_, i) => firstDownbeatMs + i * BAR);
  const beats = Array.from({ length: totalBars * 4 }, (_, i) => firstDownbeatMs + i * BEAT);
  let bar = 0;
  const sections: StructureSection[] = spec.map(([energy, bars, cluster], index) => {
    const s = { index, start_ms: downbeats[bar], end_ms: firstDownbeatMs + (bar + bars) * BAR, start_bar: bar, bars, energy, novelty: 0.5, cluster };
    bar += bars;
    return s;
  });
  return { duration_ms: firstDownbeatMs + totalBars * BAR + 500, bpm: BPM, beats_ms: beats, downbeats_ms: downbeats, sections };
}

const at = (cues: ReturnType<typeof generateHotCues>, label: string) => cues.find(c => c?.label === label)?.position_ms ?? null;
const barMs = (n: number, offset = 0) => offset + n * BAR;

describe('quantisation', () => {
  it('nearestIndex / snapToGrid', () => {
    const g = [0, 100, 200, 300];
    expect(nearestIndex(g, -50)).toBe(0);
    expect(nearestIndex(g, 149)).toBe(1);
    expect(nearestIndex(g, 151)).toBe(2);
    expect(nearestIndex(g, 1e9)).toBe(3);
    expect(nearestIndex([], 5)).toBe(-1);
    expect(snapToGrid(g, 260)).toBe(300);
    expect(snapToGrid([], 260)).toBe(260);
  });

  it('manual cues snap to the beat unless free (Alt)', () => {
    const a = track([[1, 8, 0]]);
    expect(quantizeCue(BEAT * 3 + 40, a)).toBeCloseTo(BEAT * 3, 9);
    expect(quantizeCue(BEAT * 3 + 40, a, true)).toBeCloseTo(BEAT * 3 + 40, 9);
    expect(quantizeCue(1234, null)).toBe(1234);
  });

  it('without beats, snaps to the BPM grid anchored at the first downbeat', () => {
    expect(quantizeCue(1000 + 2.4 * 500, { beats_ms: [], downbeats_ms: [1000], bpm: 120 })).toBeCloseTo(2000, 9);
  });

  it('barGrid extends the downbeats back to 0 and forward to the end', () => {
    const a = track([[1, 8, 0]], 3 * BAR + 100);
    a.downbeats_ms = a.downbeats_ms.slice(0, 4);
    const g = barGrid(a);
    expect(g[0]).toBeGreaterThanOrEqual(0);
    expect(g[0]).toBeLessThan(BAR);
    expect(g[g.length - 1]).toBeLessThan(a.duration_ms);
    expect(g[g.length - 1]).toBeGreaterThan(a.duration_ms - BAR - 1);
  });
});

describe('AI hot cue generation', () => {
  it('EDM layout: intro → build → drop → break → drop → outro', () => {
    const a = track([[0.3, 16, 0], [0.55, 16, 1], [1.0, 16, 2], [0.2, 8, 3], [1.0, 16, 2], [0.35, 16, 4]]);
    const c = generateHotCues(a);
    expect(at(c, 'INTRO')).toBe(0);
    expect(at(c, 'BEAT')).toBeCloseTo(barMs(16), 6);
    expect(at(c, 'CORO 1')).toBeCloseTo(barMs(32), 6);
    expect(at(c, 'CORO 2')).toBeCloseTo(barMs(56), 6);
    expect(at(c, 'CORO 3')).toBeNull();                  // not invented
    expect(at(c, 'BREAK')).toBeCloseTo(barMs(48), 6);
    expect(at(c, 'RE-BEAT')).toBeCloseTo(barMs(56), 6);  // drop straight after the break
    expect(at(c, 'OUTRO')).toBeCloseTo(barMs(72), 6);
  });

  it('pop layout with three choruses and a bridge', () => {
    // intro, verse, CHORUS, verse, CHORUS, bridge, CHORUS, outro
    const a = track([[0.25, 8, 0], [0.55, 16, 1], [0.95, 16, 2], [0.55, 16, 1], [1.0, 16, 2], [0.3, 8, 3], [0.6, 4, 5], [0.98, 16, 2], [0.3, 8, 4]]);
    const c = generateHotCues(a);
    expect(at(c, 'BEAT')).toBeCloseTo(barMs(8), 6);
    expect([at(c, 'CORO 1'), at(c, 'CORO 2'), at(c, 'CORO 3')]).toEqual([barMs(24), barMs(56), barMs(84)]);
    expect(at(c, 'BREAK')).toBeCloseTo(barMs(72), 6);    // the bridge
    expect(at(c, 'RE-BEAT')).toBeCloseTo(barMs(80), 6);  // build back in
    expect(at(c, 'OUTRO')).toBeCloseTo(barMs(100), 6);
  });

  it('every cue sits on a downbeat, in its fixed slot, inside the track', () => {
    const a = track([[0.3, 16, 0], [0.55, 16, 1], [1.0, 16, 2], [0.2, 8, 3], [1.0, 16, 2], [0.35, 16, 4]], 380);
    const c = generateHotCues(a);
    const grid = barGrid(a);
    c.forEach((cue, slot) => {
      if (!cue) return;
      expect(cue.slot).toBe(slot);
      expect(cue.label).toBe(HOT_CUE_LABELS[slot]);
      expect(cue.source).toBe('ai');
      expect(grid.some(t => Math.abs(t - cue.position_ms) < 1e-6)).toBe(true);
      expect(cue.position_ms).toBeGreaterThanOrEqual(0);
      expect(cue.position_ms).toBeLessThan(a.duration_ms);
    });
    expect(at(c, 'INTRO')).toBe(380 - BAR * Math.floor(380 / BAR)); // first bar line ≥ 0
  });

  it('a track that ends loud gets OUTRO 16 bars before the end', () => {
    const a = track([[0.3, 16, 0], [1.0, 32, 1], [0.2, 8, 2], [1.0, 32, 1]]);
    const c = generateHotCues(a);
    expect(at(c, 'OUTRO')).toBeCloseTo(barMs(88 - 16), 6);
  });

  it('no structure (one section): falls back to a phrase grid, flagged as such', () => {
    const a = track([[1.0, 96, 0]]);
    const c = generateHotCues(a);
    const set = c.filter(Boolean);
    expect(set.length).toBeGreaterThanOrEqual(7);
    expect(set.every(x => x!.basis === 'phrase-grid')).toBe(true);
    const pos = set.map(x => x!.position_ms);
    expect(new Set(pos).size).toBe(pos.length);                   // unique
    expect(pos.every(p => Math.abs(p / BAR - Math.round(p / BAR)) < 1e-9)).toBe(true); // on bars
    expect(at(c, 'OUTRO')).toBeCloseTo(barMs(96 - 16), 6);
  });

  it('a very short clip leaves pads empty rather than inventing cues', () => {
    const c = generateHotCues(track([[1.0, 3, 0]]));
    expect(c.filter(Boolean).map(x => x!.label)).toEqual(['INTRO']);
  });
});

describe('merging user and AI cues', () => {
  it('a user cue always owns its slot', () => {
    const ai = generateHotCues(track([[0.3, 16, 0], [0.55, 16, 1], [1.0, 16, 2], [0.2, 8, 3], [1.0, 16, 2], [0.35, 16, 4]]));
    const user = emptyCueSet();
    user[2] = makeUserCue(2, 12_345);
    const merged = mergeCues(ai, user);
    expect(merged[2]).toMatchObject({ position_ms: 12_345, source: 'user', label: 'CORO 1', basis: 'manual' });
    expect(merged[0]).toBe(ai[0]);
  });
});

describe('silent edges', () => {
  it('a near-silent fade-out tail does not become the OUTRO', () => {
    const a = track([[0.3, 16, 0], [0.55, 16, 1], [1.0, 16, 2], [0.2, 8, 3], [1.0, 16, 2], [0.4, 16, 4], [0.04, 4, 5]]);
    // The tail (bar 88) folds into the last real section, which starts at bar 72.
    expect(at(generateHotCues(a), 'OUTRO')).toBeCloseTo(barMs(72), 6);
  });
});
