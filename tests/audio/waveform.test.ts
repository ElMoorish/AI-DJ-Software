import { describe, it, expect } from 'vitest';
import { WAVEFORM_BINS, computeWaveform } from '../../src/audio/waveformData';
import {
  MAX_ZOOM, TILE_PX, clampView, hitTestCue, levelGeometry, msToX, panBy, snapToBeat, viewCentered,
  visibleTiles, xToMs, zoomAt,
} from '../../src/audio/waveformView';

describe('16,000-bin waveform from PCM', () => {
  const sr = 48000;
  function track(sec: number, fill: (t: number) => number) {
    const n = Math.round(sec * sr);
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) { const v = fill(i / sr); L[i] = v; R[i] = v; }
    return [L, R];
  }

  it('16,000 bins with peak envelope and RMS core of the real signal', () => {
    // 10 s: first half silent, second half a 0.5-amplitude sine.
    const w = computeWaveform(track(10, t => (t < 5 ? 0 : 0.5 * Math.sin(2 * Math.PI * 100 * t))), sr);
    expect(w.bins).toBe(WAVEFORM_BINS);
    expect(w.peak).toHaveLength(16_000);
    expect(w.durationMs).toBeCloseTo(10_000, 6);
    expect(w.peak[1000]).toBe(0);
    // A bin is 0.6 ms here (shorter than one 100 Hz cycle): check the region.
    const region = (a: Float32Array) => a.slice(11_000, 13_000);
    expect(Math.max(...region(w.peak))).toBeCloseTo(0.5, 3);
    const ms = region(w.rms).reduce((x, r) => x + r * r, 0) / 2000;
    expect(Math.sqrt(ms)).toBeCloseTo(0.5 / Math.SQRT2, 2);              // sine RMS
    for (let b = 0; b < w.bins; b++) expect(w.rms[b]).toBeLessThanOrEqual(w.peak[b] + 1e-6);
  });

  it('brightness separates bass from bright content', () => {
    // 60 s (180 samples per bin, like a real track's ~600): bass then hi-hat-like content.
    const w = computeWaveform(track(60, t => (t < 30 ? 0.5 * Math.sin(2 * Math.PI * 60 * t) : 0.5 * Math.sin(2 * Math.PI * 6000 * t))), sr);
    const mean = (a: Float32Array) => a.reduce((x, y) => x + y, 0) / a.length;
    expect(mean(w.brightness.slice(1000, 7000))).toBeLessThan(0.1);
    expect(mean(w.brightness.slice(9000, 15_000))).toBeGreaterThan(0.9);
  });

  it('computes a 3:30 stereo track fast enough for track load (< 250 ms)', () => {
    const chans = track(210, t => Math.sin(t * 900) * 0.3);
    const t0 = performance.now();
    computeWaveform(chans, sr);
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it('empty input', () => {
    expect(computeWaveform([new Float32Array(0)], sr).durationMs).toBe(0);
  });
});

describe('waveform view maths', () => {
  const D = 200_000, W = 640;

  it('zoom keeps the time under the cursor fixed', () => {
    const v1 = viewCentered(D, 1, 0);
    const anchorX = 400;
    const anchorMs = xToMs(v1, W, anchorX);
    const v4 = zoomAt(D, 4, anchorMs, anchorX / W);
    expect(v4.spanMs).toBeCloseTo(50_000, 9);
    expect(msToX(v4, W, anchorMs)).toBeCloseTo(anchorX, 9);
    const v16 = zoomAt(D, 40, anchorMs, anchorX / W);                     // clamped to 16×
    expect(v16.zoom).toBe(MAX_ZOOM);
    expect(msToX(v16, W, anchorMs)).toBeCloseTo(anchorX, 9);
  });

  it('views stay inside the track; panning moves by pixels', () => {
    expect(viewCentered(D, 4, 0).startMs).toBe(0);
    expect(viewCentered(D, 4, D).startMs).toBeCloseTo(D - 50_000, 9);
    const v = viewCentered(D, 4, 100_000);
    const p = panBy(v, 64, W, D);                                           // drag right 64 px
    expect(v.startMs - p.startMs).toBeCloseTo(5_000, 9);                    // 64 px of a 50 s span
    expect(clampView({ startMs: -5, spanMs: 1e9, zoom: 1 }, D)).toEqual({ startMs: 0, spanMs: D, zoom: 1 });
  });

  it('cue hit-testing picks the nearest marker within tolerance', () => {
    const v = viewCentered(D, 1, 0);
    const cues = [10_000, null, 10_900, 150_000];
    expect(hitTestCue(cues, v, W, msToX(v, W, 10_600), 6)).toBe(2);       // 10 900 is nearer
    expect(hitTestCue(cues, v, W, msToX(v, W, 10_300), 6)).toBe(0);       // 10 000 is nearer
    expect(hitTestCue(cues, v, W, msToX(v, W, 80_000), 6)).toBe(-1);
  });

  it('beat snapping, free with Alt', () => {
    const beats = [0, 500, 1000, 1500];
    expect(snapToBeat(beats, 740, false)).toBe(500);
    expect(snapToBeat(beats, 760, false)).toBe(1000);
    expect(snapToBeat(beats, 760, true)).toBe(760);
    expect(snapToBeat([], 760, false)).toBe(760);
  });

  it('tiles: level width scales with zoom, only intersecting tiles are drawn', () => {
    expect(levelGeometry(W, 16)).toEqual({ totalPx: 10_240, tiles: 10 });
    const v = viewCentered(D, 16, 100_000);
    const tiles = visibleTiles(v, W, D);
    expect(tiles.length).toBeLessThanOrEqual(2);
    const x0 = (v.startMs / D) * 10_240;
    expect(tiles[0]).toBe(Math.floor(x0 / TILE_PX));
    expect(visibleTiles(viewCentered(D, 1, 0), W, D)).toEqual([0]);
  });
});
