/**
 * Hot cues: the 8-pad layout, AI generation from beat/structure analysis,
 * and beat-grid quantisation.
 *
 * Pure functions with no DOM or Electron dependencies: shared by the renderer
 * (pads, waveform) and the main process (generation after analysis).
 */

export const HOT_CUE_SLOTS = 8;

/** Fixed pad layout: slot index → label. */
export const HOT_CUE_LABELS = ['INTRO', 'BEAT', 'CORO 1', 'CORO 2', 'CORO 3', 'BREAK', 'RE-BEAT', 'OUTRO'] as const;
export type HotCueLabel = typeof HOT_CUE_LABELS[number];

/** Pad colours (also written to Serato/Rekordbox exports in stage 4). */
export const HOT_CUE_COLORS: Record<HotCueLabel, string> = {
  'INTRO': '#22d3ee',
  'BEAT': '#22c55e',
  'CORO 1': '#f97316',
  'CORO 2': '#fb923c',
  'CORO 3': '#fdba74',
  'BREAK': '#a855f7',
  'RE-BEAT': '#eab308',
  'OUTRO': '#ef4444',
};

export type HotCueSource = 'ai' | 'user';
/** Where an AI cue came from: detected sections, or a phrase grid when the track has no clear structure. */
export type HotCueBasis = 'structure' | 'phrase-grid' | 'manual';

export interface HotCue {
  slot: number;
  position_ms: number;
  label: string;
  color: string;
  source: HotCueSource;
  basis: HotCueBasis;
}

export interface StructureSection {
  index: number;
  start_ms: number;
  end_ms: number;
  start_bar: number;
  bars: number;
  /** 0–1, relative to the track's loud sections. */
  energy: number;
  novelty: number;
  /** Sections with the same id sound alike (repeats). */
  cluster: number;
}

export interface StructureAnalysis {
  duration_ms: number;
  bpm: number;
  beats_ms: number[];
  downbeats_ms: number[];
  sections: StructureSection[];
  bar_count?: number;
  backend?: { beats: string; beats_device?: string; structure: string };
  notes?: string[];
}

export type HotCueSet = (HotCue | null)[];

export function emptyCueSet(): HotCueSet {
  return Array.from({ length: HOT_CUE_SLOTS }, () => null);
}

// ─── Quantisation ────────────────────────────────────────────────────

/** Index of the grid point nearest to `ms` (grid sorted ascending), or -1. */
export function nearestIndex(grid: readonly number[], ms: number): number {
  if (grid.length === 0) return -1;
  let lo = 0, hi = grid.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (grid[mid] < ms) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(grid[lo - 1] - ms) <= Math.abs(grid[lo] - ms)) return lo - 1;
  return lo;
}

/** Snaps to the nearest grid point; returns `ms` unchanged when the grid is empty. */
export function snapToGrid(grid: readonly number[], ms: number): number {
  const i = nearestIndex(grid, ms);
  return i < 0 ? ms : grid[i];
}

/**
 * Quantises a manual cue: to the nearest beat by default, or exactly `ms`
 * when `free` (Alt held). Without a beat grid, falls back to the BPM grid
 * anchored at the first downbeat, then to the raw position.
 */
export function quantizeCue(ms: number, a: Pick<StructureAnalysis, 'beats_ms' | 'downbeats_ms' | 'bpm'> | null, free = false): number {
  if (free || !a) return Math.max(0, ms);
  if (a.beats_ms.length) return snapToGrid(a.beats_ms, ms);
  if (a.bpm > 0) {
    const beat = 60000 / a.bpm;
    const origin = a.downbeats_ms[0] ?? 0;
    return Math.max(0, origin + Math.round((ms - origin) / beat) * beat);
  }
  return Math.max(0, ms);
}

// ─── Generation ──────────────────────────────────────────────────────

const slotOf = (label: HotCueLabel) => HOT_CUE_LABELS.indexOf(label);

function makeCue(label: HotCueLabel, position_ms: number, basis: HotCueBasis): HotCue {
  return { slot: slotOf(label), position_ms, label, color: HOT_CUE_COLORS[label], source: 'ai', basis };
}

/** Median bar length (ms) from the downbeats, else from the BPM (4/4); 0 if unknown. */
export function barLength(a: StructureAnalysis): number {
  const db = a.downbeats_ms.filter(t => t >= 0 && t < a.duration_ms);
  if (db.length >= 2) {
    const gaps = db.slice(1).map((t, i) => t - db[i]).sort((x, y) => x - y);
    return gaps[gaps.length >> 1];
  }
  return a.bpm > 0 ? 4 * 60000 / a.bpm : 0;
}

/** Bar start times covering the whole track (downbeats extended by the median bar). */
export function barGrid(a: StructureAnalysis): number[] {
  const db = a.downbeats_ms.filter(t => t >= 0 && t < a.duration_ms);
  const bar = barLength(a);
  if (!(bar > 0)) return db.length ? db : [0];
  const first = db.length ? db[0] : 0;
  const out: number[] = [];
  for (let t = first - bar * Math.floor(first / bar); t < first - 1e-6; t += bar) out.push(t);
  out.push(...(db.length ? db : [first]));
  for (let t = out[out.length - 1] + bar; t < a.duration_ms; t += bar) out.push(t);
  return out;
}

/** A section at least this loud (share of the loudest) has the kick and bass in. */
export const BEAT_IN_ENERGY = 0.6;
/** Low band within this many dB of the track's body = the kick and bass are fully in. */
export const BASS_IN_DROP_DB = 4;

/** A dropout this long (bars) in the first half means the beat was a cold open, not the main beat. */
export const BEAT_DROPOUT_BARS = 16;
/** Version of the bass-in rule; stored measurements of an older version are measured again. */
export const BASS_IN_RULE = 2;

/**
 * First bar where the kick and bass are fully in and stay in: its low-band level (dB, one value
 * per bar) is within BASS_IN_DROP_DB of the body (70th percentile of bars) and stays there for
 * 3 of the next 4 bars. When they then drop out for BEAT_DROPOUT_BARS or more, starting in the
 * first half of the track (a cold open before a long breakdown), the search starts again after
 * the dropout. Returns the bar index, or -1.
 */
export function bassInBar(barLowDb: readonly number[]): number {
  if (barLowDb.length < 8) return -1;
  const body = [...barLowDb].sort((x, y) => x - y)[Math.floor(barLowDb.length * 0.7)];
  const ok = barLowDb.map(d => d >= body - BASS_IN_DROP_DB);
  const half = ok.length / 2;
  let from = 0;
  for (; ;) {
    let k = -1;
    for (let j = from; j + 4 <= ok.length; j++) {
      if (ok[j] && ok.slice(j, j + 4).filter(Boolean).length >= 3) { k = j; break; }
    }
    if (k < 0) return -1;
    // Long dropout after it, starting in the first half? Then look again after the dropout.
    let j = k, run = 0, runStart = -1;
    for (; j < ok.length && j < half + BEAT_DROPOUT_BARS; j++) {
      if (!ok[j]) { if (run++ === 0) runStart = j; } else run = 0;
      if (run >= BEAT_DROPOUT_BARS && runStart < half) break;
    }
    if (run >= BEAT_DROPOUT_BARS && runStart < half) { from = runStart + run; continue; }
    return k;
  }
}

export interface CueOptions {
  /**
   * Where the kick and bass are fully in (ms, measured from the audio, see bassInBar);
   * -1 when measured and never in; undefined when not measured (sections decide).
   */
  bassInMs?: number;
}

/**
 * Generates the 8 AI hot cues, each snapped to a downbeat.
 *
 * With detected structure (≥ 3 sections):
 *  - INTRO   first downbeat
 *  - BEAT    where the kick and bass are fully in: the measured bar (moved onto a section start
 *            up to a bar away), else the first section that rises clearly and is at least
 *            BEAT_IN_ENERGY of the loudest. None when the beat is in from the start.
 *  - CORO 1–3  up to three high-energy sections (chorus / drop), in time order
 *  - BREAK   quietest section after CORO 1, before the final section
 *  - RE-BEAT the section after BREAK, if it brings the energy back
 *  - OUTRO   last section (or 16 bars before the end when the track ends loud)
 *
 * Without usable structure, cues fall on a 16-bar phrase grid (basis 'phrase-grid').
 * Labels that the track does not support stay empty rather than being invented.
 */
export function generateHotCues(a: StructureAnalysis, opts: CueOptions = {}): HotCueSet {
  const cues = emptyCueSet();
  const bars = barGrid(a);
  const snap = (ms: number) => snapToGrid(bars, ms);
  const put = (label: HotCueLabel, ms: number, basis: HotCueBasis) => {
    const pos = snap(ms);
    if (pos < 0 || pos >= a.duration_ms) return;
    // No two pads on one downbeat, except RE-BEAT, which legitimately lands on
    // the next CORO when a break drops straight back into the chorus.
    const clash = cues.some(c => c && Math.abs(c.position_ms - pos) < 1 && !(label === 'RE-BEAT' && c.label.startsWith('CORO')));
    if (clash) return;
    cues[slotOf(label)] = makeCue(label, pos, basis);
  };

  const raw = [...a.sections].sort((x, y) => x.start_ms - y.start_ms);
  const secs = trimSilentEdges(raw);
  put('INTRO', bars[0] ?? 0, secs.length >= 3 ? 'structure' : 'phrase-grid');

  if (secs.length < 3) {
    phraseGridCues(a, bars, barLength(a), put);
    return cues;
  }

  const maxE = Math.max(...secs.map(s => s.energy), 1e-6);
  // "Loud" = within 75 % of the peak AND within 0.15 of it: energies are
  // per-track 0–1, so a fixed margin matters when the peak is high.
  const hiThr = Math.max(0.75 * maxE, maxE - 0.15);
  const intro = secs[0];
  const last = secs[secs.length - 1];

  // BEAT: where the kick and bass are fully in. Untrimmed sections: a near-silent lead-in
  // folded into the first section must not hide that the beat starts right after it.
  const barLen = barLength(a);
  let beatMs: number | null = null;
  if (opts.bassInMs !== undefined) {
    if (opts.bassInMs > (bars[0] ?? 0) + barLen * 0.5) {
      const near = raw.find(s => Math.abs(s.start_ms - opts.bassInMs!) <= barLen * 1.05);
      beatMs = near ? near.start_ms : opts.bassInMs;
    }
  } else {
    // Sections only: the first section that is clearly in, after any cold open (loud start, then
    // a quiet stretch of BEAT_DROPOUT_BARS+ bars in the first half).
    const isIn = (s: StructureSection, ref: StructureSection) =>
      (s.energy >= ref.energy + 0.12 * maxE || s.energy >= hiThr) && s.energy >= BEAT_IN_ENERGY * maxE;
    let from = 0;
    const halfMs = a.duration_ms / 2;
    for (let i = 1; i < raw.length; i++) {
      const s = raw[i];
      if (s.start_ms < halfMs && s.bars >= BEAT_DROPOUT_BARS && s.energy < 0.35 * maxE
          && raw.slice(0, i).some(p => p.energy >= BEAT_IN_ENERGY * maxE)) from = i;
    }
    if (from === 0 && raw[0].energy >= BEAT_IN_ENERGY * maxE) {
      // Beat in from the start, no cold open: no BEAT pad.
    } else {
      const ref = raw[from];
      const s = raw.slice(from + 1).find(s => isIn(s, ref));
      if (s) beatMs = s.start_ms;
    }
  }
  if (beatMs != null) put('BEAT', beatMs, 'structure');
  const beat = beatMs == null ? undefined : secs.find(s => s.start_ms <= beatMs! + 1 && s.end_ms > beatMs!);

  // CORO 1–3: loud sections, excluding the intro (and the BEAT section when
  // there are enough other loud sections to fill the chorus pads).
  let loud = secs.filter(s => s !== intro && s.energy >= hiThr);
  if (beat && loud.length > 1) loud = loud.filter(s => s !== beat);
  // Prefer sections that repeat (same cluster) when there are more than three.
  if (loud.length > 3) {
    const count = new Map<number, number>();
    loud.forEach(s => count.set(s.cluster, (count.get(s.cluster) ?? 0) + 1));
    loud = [...loud].sort((x, y) => (count.get(y.cluster)! - count.get(x.cluster)!) || (y.energy - x.energy)).slice(0, 3)
      .sort((x, y) => x.start_ms - y.start_ms);
  }
  const coros: HotCueLabel[] = ['CORO 1', 'CORO 2', 'CORO 3'];
  loud.slice(0, 3).forEach((s, i) => put(coros[i], s.start_ms, 'structure'));

  // BREAK: quietest section after CORO 1 and before the final section.
  const c1 = cues[slotOf('CORO 1')];
  const breakCandidates = secs.filter(s => s !== last && s.energy < hiThr && (!c1 || s.start_ms > c1.position_ms));
  const brk = breakCandidates.sort((x, y) => x.energy - y.energy)[0];
  if (brk) {
    put('BREAK', brk.start_ms, 'structure');
    const next = secs[secs.indexOf(brk) + 1];
    if (next && next.energy > brk.energy) put('RE-BEAT', next.start_ms, 'structure');
  }

  // OUTRO: the last section if it winds down, else 16 bars before the end.
  if (last !== intro && last.energy < hiThr) put('OUTRO', last.start_ms, 'structure');
  else put('OUTRO', Math.max(0, a.duration_ms - 16 * barLength(a)), 'structure');

  return cues;
}

/** A short fade-in or fade-out tail is not a musical section. */
export const SILENT_EDGE_ENERGY = 0.15;
export const SILENT_EDGE_MAX_BARS = 8;

/**
 * Folds near-silent, short sections at either end of the track into their
 * neighbour, so OUTRO lands where the mix-out starts, not on the last fade.
 */
export function trimSilentEdges(secs: StructureSection[]): StructureSection[] {
  const out = secs.map(s => ({ ...s }));
  const silent = (s: StructureSection) => s.energy < SILENT_EDGE_ENERGY && s.bars <= SILENT_EDGE_MAX_BARS;
  while (out.length > 1 && silent(out[out.length - 1])) {
    const tail = out.pop()!;
    const prev = out[out.length - 1];
    prev.end_ms = tail.end_ms;
    prev.bars += tail.bars;
  }
  while (out.length > 1 && silent(out[0])) {
    const head = out.shift()!;
    out[0].start_ms = head.start_ms;
    out[0].start_bar = head.start_bar;
    out[0].bars += head.bars;
  }
  return out;
}

/** Chronological order of the pads in a typical track (used by the phrase grid). */
const CHRONO_MIDDLE: HotCueLabel[] = ['BEAT', 'CORO 1', 'CORO 2', 'BREAK', 'RE-BEAT', 'CORO 3'];

/**
 * Cues for tracks without detectable sections: OUTRO 16 bars before the end,
 * and the six middle pads spread evenly over the largest phrase grid (16, 8
 * or 4 bars) that still gives each its own bar line.
 */
function phraseGridCues(
  a: StructureAnalysis, bars: number[], barLen: number,
  put: (l: HotCueLabel, ms: number, b: HotCueBasis) => void,
) {
  if (!(barLen > 0) || bars.length < 2) return;
  const fullBars = Math.floor((a.duration_ms - bars[0]) / barLen);
  if (fullBars < 8) return;
  const outroBar = fullBars >= 32 ? fullBars - 16 : fullBars - Math.max(1, fullBars >> 2);
  put('OUTRO', bars[0] + outroBar * barLen, 'phrase-grid');
  for (const phrase of [16, 8, 4, 2, 1]) {
    const starts: number[] = [];
    for (let b = phrase; b < outroBar; b += phrase) starts.push(b);
    if (starts.length < CHRONO_MIDDLE.length && phrase > 1) continue;
    const n = Math.min(CHRONO_MIDDLE.length, starts.length);
    for (let i = 0; i < n; i++) {
      const idx = n === 1 ? 0 : Math.round(i * (starts.length - 1) / (n - 1));
      put(CHRONO_MIDDLE[i], bars[0] + starts[idx] * barLen, 'phrase-grid');
    }
    return;
  }
}

/** Overlays user cues on AI cues: a user cue always owns its slot. */
export function mergeCues(ai: HotCueSet, user: HotCueSet): HotCueSet {
  return Array.from({ length: HOT_CUE_SLOTS }, (_, i) => user[i] ?? ai[i] ?? null);
}

/** A manual cue for `slot`, keeping the pad's label and colour. */
export function makeUserCue(slot: number, position_ms: number, label?: string): HotCue {
  const def = HOT_CUE_LABELS[slot] ?? 'INTRO';
  return {
    slot,
    position_ms: Math.max(0, position_ms),
    label: label ?? def,
    color: HOT_CUE_COLORS[def],
    source: 'user',
    basis: 'manual',
  };
}
