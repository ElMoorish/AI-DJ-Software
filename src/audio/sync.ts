/**
 * Beat-grid maths for seamless mixing: beat/bar phase, tempo matching, phase
 * error, and transition planning.
 *
 * Pure functions with no Web Audio dependency, so they can be tested exactly.
 * Times named `*Ms` are track positions; times named `*Ctx` are
 * `AudioContext` seconds (the hardware clock everything is scheduled on).
 */
import { TransportAnchor } from './transport';

export interface BeatGrid {
  bpm: number;
  beats_ms: number[];
  downbeats_ms: number[];
}

/** Playback-rate range for tempo matching (±16 %, a common DJ pitch range). */
export const TEMPO_MIN = 0.84;
export const TEMPO_MAX = 1.16;
/** Phase-lock: the largest temporary rate correction, and the correction horizon. */
export const PLL_MAX_ADJUST = 0.02;
export const PLL_HORIZON_SEC = 1.0;
/** Phase errors below this (in beats, ≈1 ms at 128 BPM) are left alone. */
export const PLL_DEADBAND_BEATS = 0.002;

export function isUsableGrid(g: BeatGrid | null | undefined): g is BeatGrid {
  return !!g && g.bpm > 0 && g.beats_ms.length >= 8;
}

/** A steady track's beats may sit at most this far (RMS, ms) from a straight line. */
export const REGULAR_MAX_RMS_MS = 8;
/** Beats further than this from the fit are tracker errors (e.g. a sparse intro). */
export const REGULAR_OUTLIER_MS = 30;
/** Share of beats that must fit for the grid to count as constant-tempo. */
export const REGULAR_MIN_INLIERS = 0.85;

export interface RegularizedGrid {
  grid: BeatGrid;
  /** True when the grid was replaced by a constant-tempo fit. */
  regular: boolean;
  rmsMs: number;
  outliers: number;
}

function linFit(x: number[], y: number[]): [number, number] {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sxx += (x[i] - mx) ** 2; sxy += (x[i] - mx) * (y[i] - my); }
  const slope = sxy / sxx;
  return [slope, my - slope * mx];
}

/**
 * Constant-tempo grid for steady tracks. Beat trackers are least sure in
 * sparse intros and breakdowns; there a single beat can sit 100 ms off, which
 * would make a mix enter out of phase and a phase lock chase the error. When
 * ≥ 85 % of the beats lie within a few ms of one straight line, the whole grid
 * is replaced by that line (extended over the track, bar phase kept from the
 * detected downbeats). Tracks whose tempo really moves keep their beats.
 */
export function regularizeGrid(g: BeatGrid, durationMs?: number): RegularizedGrid {
  const b = g.beats_ms;
  const n = b.length;
  if (n < 16) return { grid: g, regular: false, rmsMs: NaN, outliers: 0 };
  const gaps = b.slice(1).map((t, i) => t - b[i]).sort((x, y) => x - y);
  const med = gaps[gaps.length >> 1];
  if (!(med > 0)) return { grid: g, regular: false, rmsMs: NaN, outliers: 0 };
  // Number beats by rounding each gap on its own (a missed beat counts 2).
  const idx = [0];
  for (let i = 1; i < n; i++) idx.push(idx[i - 1] + Math.max(1, Math.round((b[i] - b[i - 1]) / med)));
  let [slope, icpt] = linFit(idx, b);
  let keep = idx.map((_, i) => true);
  for (let iter = 0; iter < 3; iter++) {
    keep = idx.map((k, i) => Math.abs(b[i] - (slope * k + icpt)) <= REGULAR_OUTLIER_MS);
    const xs = idx.filter((_, i) => keep[i]);
    const ys = b.filter((_, i) => keep[i]);
    if (xs.length < 8) return { grid: g, regular: false, rmsMs: NaN, outliers: n - xs.length };
    [slope, icpt] = linFit(xs, ys);
  }
  let ss = 0, m = 0;
  idx.forEach((k, i) => { if (keep[i]) { ss += (b[i] - (slope * k + icpt)) ** 2; m++; } });
  const rmsMs = Math.sqrt(ss / m);
  const outliers = n - m;
  if (rmsMs > REGULAR_MAX_RMS_MS || m < REGULAR_MIN_INLIERS * n || !(slope > 0)) {
    return { grid: g, regular: false, rmsMs, outliers };
  }
  const end = durationMs ?? b[n - 1] + slope;
  const kStart = Math.ceil(-icpt / slope - 1e-9);
  const kEnd = Math.floor((end - icpt) / slope);
  const beats: number[] = [];
  for (let k = kStart; k <= kEnd; k++) beats.push(icpt + slope * k);
  // Bar phase: where most detected downbeats land on the new grid.
  const votes = [0, 0, 0, 0];
  for (const d of g.downbeats_ms) {
    const k = Math.round((d - icpt) / slope);
    if (Math.abs(d - (icpt + slope * k)) <= REGULAR_OUTLIER_MS) votes[(((k - kStart) % 4) + 4) % 4]++;
  }
  const phase = votes.indexOf(Math.max(...votes));
  const downbeats = beats.filter((_, i) => i % 4 === phase);
  return { grid: { bpm: 60000 / slope, beats_ms: beats, downbeats_ms: downbeats }, regular: true, rmsMs, outliers };
}

/** Nearest downbeat to `ms` (or `ms` itself when the grid has none). */
export function snapToDownbeat(g: BeatGrid, ms: number): number {
  const d = g.downbeats_ms;
  if (d.length === 0) return ms;
  let best = d[0];
  for (const t of d) if (Math.abs(t - ms) < Math.abs(best - ms)) best = t;
  return best;
}

function upperBound(a: readonly number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * Fractional index of `ms` in a sorted time list (beats or downbeats):
 * linear between neighbours, extrapolated with the edge spacing outside.
 */
export function fractionalIndex(times: readonly number[], ms: number): number {
  const n = times.length;
  if (n === 0) return 0;
  if (n === 1) return ms - times[0];
  if (ms <= times[0]) return (ms - times[0]) / (times[1] - times[0]);
  if (ms >= times[n - 1]) return n - 1 + (ms - times[n - 1]) / (times[n - 1] - times[n - 2]);
  const i = upperBound(times, ms) - 1;
  return i + (ms - times[i]) / (times[i + 1] - times[i]);
}

/** Inverse of `fractionalIndex`. */
export function timeAtIndex(times: readonly number[], idx: number): number {
  const n = times.length;
  if (n === 0) return 0;
  if (n === 1) return times[0] + idx;
  if (idx <= 0) return times[0] + idx * (times[1] - times[0]);
  if (idx >= n - 1) return times[n - 1] + (idx - (n - 1)) * (times[n - 1] - times[n - 2]);
  const i = Math.floor(idx);
  return times[i] + (idx - i) * (times[i + 1] - times[i]);
}

export const beatIndexAt = (g: BeatGrid, ms: number) => fractionalIndex(g.beats_ms, ms);
export const msAtBeatIndex = (g: BeatGrid, idx: number) => timeAtIndex(g.beats_ms, idx);
export const barIndexAt = (g: BeatGrid, ms: number) => fractionalIndex(g.downbeats_ms, ms);
export const msAtBarIndex = (g: BeatGrid, idx: number) => timeAtIndex(g.downbeats_ms, idx);

/** Position within the bar, in beats [0, 4). */
export function beatInBar(g: BeatGrid, ms: number): number {
  const frac = barIndexAt(g, ms) - Math.floor(barIndexAt(g, ms));
  return frac * 4;
}

/** Wraps a phase difference (in beats) to [-0.5, 0.5). */
export function wrapPhase(beats: number): number {
  return beats - Math.floor(beats + 0.5);
}

/**
 * Playback rate that makes a track of `slaveBpm` play at `targetBpm`. When the
 * plain ratio is out of range, half- or double-time matching is tried
 * (e.g. a 214 BPM track against 107). Returns null when nothing fits.
 */
export function matchTempo(targetBpm: number, slaveBpm: number, min = TEMPO_MIN, max = TEMPO_MAX): { rate: number; ratio: 1 | 2 | 0.5 } | null {
  if (!(targetBpm > 0) || !(slaveBpm > 0)) return null;
  for (const ratio of [1, 2, 0.5] as const) {
    const rate = (targetBpm * ratio) / slaveBpm;
    if (rate >= min && rate <= max) return { rate, ratio };
  }
  return null;
}

/**
 * Temporary rate multiplier that pulls the slave back into phase over
 * `PLL_HORIZON_SEC`. `errorBeats` > 0 means the master is ahead.
 */
export function phaseCorrection(errorBeats: number, beatSecReal: number): number {
  if (Math.abs(errorBeats) < PLL_DEADBAND_BEATS || !(beatSecReal > 0)) return 1;
  const adj = (errorBeats * beatSecReal) / PLL_HORIZON_SEC;
  return 1 + Math.max(-PLL_MAX_ADJUST, Math.min(PLL_MAX_ADJUST, adj));
}

/** Phase-lock loop state (one per synced deck). */
export interface PllState {
  /** ∫ phase error dt, in seconds². */
  integral: number;
}

/** Proportional and integral gains: critically damped (Ki = Kp² / 4). */
export const PLL_KP = 1 / PLL_HORIZON_SEC;
export const PLL_KI = (PLL_KP * PLL_KP) / 4;

/**
 * One PI phase-lock step. The proportional term pulls the phase back; the
 * integral term learns a constant tempo mismatch (a grid whose real tempo is
 * slightly off its stated BPM), so the steady-state error goes to zero.
 * Returns the rate multiplier for the slave, within ±PLL_MAX_ADJUST.
 */
export function pllStep(st: PllState, errorBeats: number, beatSecReal: number, dt: number): number {
  if (!(beatSecReal > 0)) return 1;
  const e = errorBeats * beatSecReal;
  const iMax = PLL_MAX_ADJUST / PLL_KI;
  st.integral = Math.max(-iMax, Math.min(iMax, st.integral + e * Math.max(0, Math.min(0.5, dt))));
  const adj = PLL_KP * e + PLL_KI * st.integral;
  return 1 + Math.max(-PLL_MAX_ADJUST, Math.min(PLL_MAX_ADJUST, adj));
}

/** Track position (s) of a deck at context time `t` (no loop). */
export function posAtCtx(a: TransportAnchor, t: number): number {
  return a.positionSec + (t - a.contextTime) * a.rate;
}

/** Context time at which a deck reaches track position `sec` (no loop). */
export function ctxAtPos(a: TransportAnchor, sec: number): number {
  return a.contextTime + (sec - a.positionSec) / a.rate;
}

export interface TransitionInput {
  /** Earliest context time anything may be scheduled at. */
  earliestCtx: number;
  from: { anchor: TransportAnchor; grid: BeatGrid; durationMs: number; outroMs: number | null };
  /** `beatMs`: the BEAT cue (where the full beat comes in) — the drop lands as the blend ends. */
  to: { grid: BeatGrid; durationMs: number; introMs: number | null; beatMs?: number | null };
  /** Requested length of the blend, in bars. */
  bars: number;
  /** Phrase length the mix should start on (bars), when not starting at OUTRO. */
  phraseBars?: number;
}

export interface TransitionPlan {
  /** Context time the incoming track starts (a downbeat of the outgoing one). */
  startCtx: number;
  /** Bass swap (mid-blend downbeat) and end of the blend. */
  swapCtx: number;
  endCtx: number;
  /** Outgoing track position where the blend starts (ms). */
  fromStartMs: number;
  /** Incoming track start position (one of its downbeats, ms). */
  toOffsetMs: number;
  /** Playback rate for the incoming deck so its tempo equals the outgoing one. */
  toRate: number;
  tempoRatio: 1 | 2 | 0.5;
  bars: number;
  barSec: number;
  beatSec: number;
  /** Why the start point was chosen. */
  startReason: 'outro' | 'phrase' | 'next-bar';
  /**
   * The incoming BEAT cue lands exactly at endCtx: the outgoing track stays whole until its
   * last bar and the bass is handed over on that drop (swapCtx = one beat before endCtx).
   */
  dropAligned: boolean;
}

/** Shortest blend that keeps phrase structure, and the phrase the mix-out moves by. */
export const MIN_BLEND_BARS = 4;
export const PHRASE_MOVE_BARS = 8;
/** The blend only ends on OUTRO when at least this many bars are still ahead before it starts (as the renderer). */
export const DROP_SWAP_MIN_BARS = 32;

/**
 * Plans a phrase-aligned, tempo-matched blend:
 *  - starts on the outgoing track's OUTRO downbeat, or the next phrase
 *    boundary if OUTRO is already behind the playhead (or missing);
 *  - the incoming track enters on its INTRO downbeat, at the outgoing tempo,
 *    so their bar lines coincide for the whole blend;
 *  - the blend is shortened (to ≥ 4 bars) if the outgoing track would end first.
 */
export function planTransition(inp: TransitionInput): TransitionPlan | null {
  const { from, to } = inp;
  const tempo = matchTempo(from.grid.bpm * from.anchor.rate, to.grid.bpm);
  if (!tempo) return null;

  const barMsFrom = (4 * 60000) / from.grid.bpm;                  // track time
  const barMsTo = (4 * 60000) / to.grid.bpm;
  const barSec = barMsFrom / 1000 / from.anchor.rate;             // real time
  const beatSec = barSec / 4;
  const nowMs = posAtCtx(from.anchor, inp.earliestCtx) * 1000;
  const remainingBars = (from.durationMs - nowMs) / barMsFrom;
  if (remainingBars < 2) return null;

  const firstDb = from.grid.downbeats_ms[0] ?? 0;
  const barAt = (ms: number) => fractionalIndex(from.grid.downbeats_ms, ms);
  const ceilBar = (ms: number) => Math.ceil(barAt(ms) - 1e-6);

  // Incoming: how much intro there is before its BEAT cue. With 8+ bars the overlap is the
  // intro's last `bars` bars, so the full beat (the drop) lands as the outgoing track leaves.
  const beatIdx = to.beatMs != null && to.beatMs > 0
    ? Math.round(fractionalIndex(to.grid.downbeats_ms, snapToDownbeat(to.grid, to.beatMs))) : null;
  const firstToDb = to.grid.downbeats_ms.find(t => t >= 0) ?? 0;
  const introBars = beatIdx != null
    ? Math.floor((timeAtIndex(to.grid.downbeats_ms, beatIdx) - firstToDb) / barMsTo + 1e-6) : 0;
  let want = inp.bars;
  if (introBars >= 2 * MIN_BLEND_BARS) want = Math.min(want, introBars - (introBars % 4));

  let startMs: number;
  let reason: TransitionPlan['startReason'];
  const outro = from.outroMs !== null ? snapToDownbeat(from.grid, from.outroMs) : null;
  if (outro !== null && outro > nowMs + 1) {
    startMs = outro;
    reason = 'outro';
    // Too little track after OUTRO for the blend: start it earlier, by whole phrases, while still ahead.
    while ((from.durationMs - startMs) / barMsFrom < want && startMs - PHRASE_MOVE_BARS * barMsFrom > nowMs + 1) {
      startMs -= PHRASE_MOVE_BARS * barMsFrom;
    }
  } else {
    const phrase = inp.phraseBars ?? 8;
    let b = ceilBar(nowMs);
    const nextPhrase = Math.ceil(b / phrase) * phrase;
    // Use the next phrase boundary if it leaves room for a 4-bar blend.
    if (timeAtIndex(from.grid.downbeats_ms, nextPhrase) + 4 * barMsFrom <= from.durationMs) {
      b = nextPhrase;
      reason = 'phrase';
    } else {
      reason = 'next-bar';
    }
    startMs = Math.max(firstDb, timeAtIndex(from.grid.downbeats_ms, b));
  }

  const roomBars = Math.floor((from.durationMs - startMs) / barMsFrom);
  let bars = Math.min(want, roomBars);
  if (bars >= 8) bars = bars - (bars % 4);                        // keep phrase-sized blends
  if (bars < 2) return null;

  // Entry: BEAT cue minus the blend (drop-aligned) when the intro carries it; else INTRO.
  let toOffsetMs: number;
  let dropAligned = false;
  if (beatIdx != null && introBars >= 2 * MIN_BLEND_BARS && bars >= MIN_BLEND_BARS && beatIdx - bars >= 0
      && timeAtIndex(to.grid.downbeats_ms, beatIdx - bars) >= 0) {
    toOffsetMs = timeAtIndex(to.grid.downbeats_ms, beatIdx - bars);
    dropAligned = true;
  } else {
    // Cue positions may come from an older, unregularised grid: land on this grid's downbeat.
    toOffsetMs = Math.max(0, to.introMs !== null ? snapToDownbeat(to.grid, to.introMs) : firstToDb);
  }
  // Drop-aligned from the OUTRO cue: the blend ends on OUTRO instead of starting there, so the
  // outgoing track's last full phrase carries the incoming intro (as the offline renderer does).
  if (dropAligned && reason === 'outro' && startMs - bars * barMsFrom >= nowMs + DROP_SWAP_MIN_BARS * barMsFrom) startMs -= bars * barMsFrom;
  const startCtx = ctxAtPos(from.anchor, startMs / 1000);
  const endCtx = startCtx + bars * barSec;
  const half = Math.max(1, Math.round(bars / 2));
  return {
    startCtx,
    swapCtx: dropAligned ? endCtx - beatSec : startCtx + half * barSec,
    endCtx,
    fromStartMs: startMs,
    toOffsetMs,
    toRate: tempo.rate,
    tempoRatio: tempo.ratio,
    bars,
    barSec,
    beatSec,
    startReason: reason,
    dropAligned,
  };
}

/**
 * Channel gains over a blend (u = 0…1), the renderer's shape (mixDsp.transitionGains):
 * incoming rises over the first ¾; outgoing stays whole until `aFadeStart` (its last bar
 * when drop-aligned, else ¼ in) and fades out by the end. The bass hand-over is separate.
 */
export function blendGains(u: number, aFadeStart: number): { out: number; in: number } {
  const c = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
  return {
    in: Math.sin(c(u / 0.75) * Math.PI / 2),
    out: Math.cos(c((u - aFadeStart) / (1 - aFadeStart)) * Math.PI / 2),
  };
}

/** Equal-power fade curves for `n` points: [fadeOut, fadeIn], u from 0 to 1. */
export function equalPowerCurves(n: number): [Float32Array, Float32Array] {
  const out = new Float32Array(n);
  const inn = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const u = n === 1 ? 1 : i / (n - 1);
    out[i] = Math.cos((u * Math.PI) / 2);
    inn[i] = Math.sin((u * Math.PI) / 2);
  }
  return [out, inn];
}
