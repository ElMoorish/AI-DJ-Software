/**
 * Set building for rendered mixes: which tracks, how many, in what order.
 *
 * The renderer plays the whole set at one master tempo (stretch ≤ ±8 %) and lines
 * up beats from the analysed grids, so a set is only as good as:
 *   1. a tempo window narrow enough to beat-match every transition (±5 %);
 *   2. tracks whose beat grids are reliable (locked to the kick by the analysis);
 *   3. an order with compatible keys, smooth tempo steps and the requested energy shape.
 * Pure functions — the sequencer loads the data and persists the result.
 */
import { foldTempo } from '../audio/mixPlan';

export interface GridQuality {
  /** 'kick' = grid on the kick; 'tracker-phase' = kick tempo, tracker phase (syncopated kicks). */
  lock: 'kick' | 'tracker-phase' | null;
  regular: boolean;
  sharpness: number | null;
}

export interface SetCandidate {
  id: string;
  title: string;
  /** Tempo of the analysed beat grid. */
  bpm: number;
  key: string | null;
  /** 0–1, comparable across tracks. */
  energy: number | null;
  durationMs: number;
  /** INTRO and OUTRO cues (or estimates): what the track contributes to a mix. */
  mixInMs: number;
  mixOutMs: number;
  /** null = analysed before grid quality was recorded. */
  grid: GridQuality | null;
  embedding?: number[] | null;
}

export interface SetRequest {
  durationMs: number;
  bpmMin?: number;
  bpmMax?: number;
  seedIds?: string[];
  excludeIds?: string[];
  /** Target energy (0–1, relative) at position 0…1 of the set. */
  energyTarget?: (fraction: number) => number;
}

export interface SetResult {
  tracks: SetCandidate[];
  /** Tempo the window is centred on (the renderer's master tempo is the median of the set). */
  tempo: number;
  window: [number, number];
  notes: string[];
}

/** Tempo window half-width: every track within ±5 % of the centre. */
export const TEMPO_WINDOW = 0.05;
export const MIN_TRACK_MS = 120_000;
/** Above this many tracks, ordering uses local search instead of the exact search. */
const EXACT_ORDER_MAX = 11;

/** Grid tier: 2 = locked to the kick, 1 = regular or not yet rated, 0 = tracker beats only. */
export function gridTier(g: GridQuality | null): number {
  if (!g) return 1;
  if (g.lock) return 2;
  return g.regular ? 1 : 0;
}

function quality(c: SetCandidate): number {
  const tier = gridTier(c.grid);
  const sharp = c.grid?.sharpness ?? 2;
  return tier === 2 ? 1 + 0.5 * Math.min(1, Math.max(0, (sharp - 1.8) / 1.5)) : tier === 1 ? 0.6 : 0.1;
}

// ── Keys ────────────────────────────────────────────────────────────────

/** Camelot compatibility 0–1: same key 1, relative major/minor or ±1 0.85, ±2 (energy boost) 0.35. */
export function keyScore(a: string | null, b: string | null): number {
  const pa = a?.match(/^(\d{1,2})([AB])$/), pb = b?.match(/^(\d{1,2})([AB])$/);
  if (!pa || !pb) return 0.5;
  const na = +pa[1], nb = +pb[1];
  const d = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  if (d === 0) return pa[2] === pb[2] ? 1 : 0.85;
  if (pa[2] === pb[2]) return d === 1 ? 0.85 : d === 2 ? 0.35 : 0;
  return 0;
}

function cosine(a?: number[] | null, b?: number[] | null): number {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : 0;
}

/** What a track adds to a mix's length: its INTRO→OUTRO span (minus nothing: the overlap is in it). */
export function playMs(c: SetCandidate): number {
  const span = c.mixOutMs - c.mixInMs;
  return span > 30_000 ? span : c.durationMs * 0.75;
}

// ── 1. Tempo window ─────────────────────────────────────────────────────

export function chooseTempo(pool: SetCandidate[], req: SetRequest): { tempo: number; window: [number, number]; note?: string } {
  const seeds = pool.filter(c => req.seedIds?.includes(c.id));
  if (req.bpmMin && req.bpmMax) {
    const centre = Math.sqrt(req.bpmMin * req.bpmMax);
    const lo = Math.max(req.bpmMin, centre / (1 + TEMPO_WINDOW)), hi = Math.min(req.bpmMax, centre * (1 + TEMPO_WINDOW));
    const note = lo > req.bpmMin || hi < req.bpmMax
      ? `BPM range narrowed to ${lo.toFixed(1)}–${hi.toFixed(1)}: one master tempo per mix keeps every transition beat-matched` : undefined;
    return { tempo: centre, window: [lo, hi], note };
  }
  let tempo: number;
  if (seeds.length) tempo = seeds[0].bpm;
  else {
    // The tempo most (good) tracks share, counting half/double time as the same.
    let best = -1;
    tempo = pool[0]?.bpm ?? 120;
    for (const c of pool) {
      let w = 0;
      for (const d of pool) if (Math.abs(foldTempo(d.bpm, c.bpm) / c.bpm - 1) <= TEMPO_WINDOW) w += quality(d);
      if (w > best + 1e-9) { best = w; tempo = c.bpm; }
    }
    // Centre on the median of that group, not on whichever member was tried first.
    const group = pool.map(d => foldTempo(d.bpm, tempo)).filter(b => Math.abs(b / tempo - 1) <= TEMPO_WINDOW).sort((a, b) => a - b);
    if (group.length) tempo = group[Math.floor(group.length / 2)];
  }
  return { tempo, window: [tempo / (1 + TEMPO_WINDOW), tempo * (1 + TEMPO_WINDOW)] };
}

const inWindow = (c: SetCandidate, tempo: number) => Math.abs(foldTempo(c.bpm, tempo) / tempo - 1) <= TEMPO_WINDOW + 1e-9;

// ── 2 + 3. Selection and order ──────────────────────────────────────────

function edgeScore(a: SetCandidate, b: SetCandidate, tempo: number): number {
  const ta = foldTempo(a.bpm, tempo), tb = foldTempo(b.bpm, tempo);
  return keyScore(a.key, b.key) - 10 * Math.abs(Math.log(tb / ta)) + 0.2 * cosine(a.embedding, b.embedding);
}

/** Energy target at each position, mapped onto the energies the chosen tracks actually have. */
function positionTargets(tracks: SetCandidate[], req: SetRequest): number[] | null {
  const es = tracks.map(t => t.energy).filter((e): e is number => e != null).sort((a, b) => a - b);
  if (!req.energyTarget || es.length < tracks.length * 0.6 || es[es.length - 1] - es[0] < 0.03) return null;
  const n = tracks.length, raw = Array.from({ length: n }, (_, i) => req.energyTarget!(n > 1 ? i / (n - 1) : 0));
  const rlo = Math.min(...raw), rhi = Math.max(...raw), lo = es[0], hi = es[es.length - 1];
  return raw.map(r => (rhi - rlo < 1e-6 ? (lo + hi) / 2 : lo + ((r - rlo) / (rhi - rlo)) * (hi - lo)));
}

export function orderScore(order: SetCandidate[], tempo: number, targets: number[] | null): number {
  let s = 0;
  for (let i = 0; i + 1 < order.length; i++) s += edgeScore(order[i], order[i + 1], tempo);
  if (targets) for (let i = 0; i < order.length; i++) {
    const e = order[i].energy;
    if (e != null) s -= 4 * Math.abs(e - targets[i]);
  }
  return s;
}

/** Best order: exact search over subsets for small sets, local search (swaps and moves) for larger. */
export function orderSet(tracks: SetCandidate[], tempo: number, req: SetRequest): SetCandidate[] {
  const n = tracks.length;
  if (n <= 2) return tracks.slice();
  const targets = positionTargets(tracks, req);
  const firstFixed = tracks.findIndex(t => req.seedIds?.[0] === t.id);
  const edge = tracks.map(a => tracks.map(b => edgeScore(a, b, tempo)));
  const node = (pos: number, i: number) => {
    const e = tracks[i].energy;
    return targets && e != null ? -4 * Math.abs(e - targets[pos]) : 0;
  };

  if (n <= EXACT_ORDER_MAX) {
    const FULL = (1 << n) - 1;
    const dp = new Float64Array((1 << n) * n).fill(-Infinity);
    const par = new Int8Array((1 << n) * n).fill(-1);
    for (let i = 0; i < n; i++) if (firstFixed < 0 || i === firstFixed) dp[(1 << i) * n + i] = node(0, i);
    for (let m = 1; m <= FULL; m++) {
      const pos = popcount(m);
      for (let i = 0; i < n; i++) {
        const v = dp[m * n + i];
        if (v === -Infinity) continue;
        for (let j = 0; j < n; j++) {
          if (m & (1 << j)) continue;
          const mm = m | (1 << j), w = v + edge[i][j] + node(pos, j);
          if (w > dp[mm * n + j]) { dp[mm * n + j] = w; par[mm * n + j] = i; }
        }
      }
    }
    let end = 0;
    for (let i = 1; i < n; i++) if (dp[FULL * n + i] > dp[FULL * n + end]) end = i;
    const order: number[] = [];
    for (let m = FULL, i = end; i >= 0;) { order.unshift(i); const p = par[m * n + i]; m &= ~(1 << i); i = p; }
    return order.map(i => tracks[i]);
  }

  // Local search from a greedy start: swap and move until no improvement (deterministic).
  const total = (o: number[]) => {
    let s = 0;
    for (let k = 0; k < o.length; k++) { s += node(k, o[k]); if (k + 1 < o.length) s += edge[o[k]][o[k + 1]]; }
    return s;
  };
  const start = firstFixed >= 0 ? firstFixed : 0;
  const order = [start];
  const used = new Set(order);
  while (order.length < n) {
    const last = order[order.length - 1];
    let best = -1, bv = -Infinity;
    for (let j = 0; j < n; j++) if (!used.has(j)) { const v = edge[last][j] + node(order.length, j); if (v > bv) { bv = v; best = j; } }
    order.push(best); used.add(best);
  }
  let cur = total(order), improved = true;
  const lo = firstFixed >= 0 ? 1 : 0;
  for (let pass = 0; improved && pass < 200; pass++) {
    improved = false;
    for (let a = lo; a < n; a++) for (let b = a + 1; b < n; b++) {
      [order[a], order[b]] = [order[b], order[a]];
      const v = total(order);
      if (v > cur + 1e-9) { cur = v; improved = true; } else [order[a], order[b]] = [order[b], order[a]];
    }
    for (let a = lo; a < n; a++) for (let b = lo; b < n; b++) {
      if (a === b) continue;
      const moved = order.slice(); const [x] = moved.splice(a, 1); moved.splice(b, 0, x);
      const v = total(moved);
      if (v > cur + 1e-9) { cur = v; improved = true; order.splice(0, n, ...moved); }
    }
  }
  return order.map(i => tracks[i]);
}

function popcount(m: number): number { let c = 0; while (m) { m &= m - 1; c++; } return c; }

/** Pick and order the tracks for a mix of about `req.durationMs`. */
export function buildSet(all: SetCandidate[], req: SetRequest): SetResult {
  const notes: string[] = [];
  const exclude = new Set(req.excludeIds ?? []);
  const usable = all.filter(c => !exclude.has(c.id) && c.bpm > 0 && c.durationMs >= MIN_TRACK_MS);
  if (usable.length < 3) throw new Error(`Only ${usable.length} tracks have a beat grid and are at least 2 minutes long. Analyse more tracks (Library → Analyze) or widen the genre filter.`);

  // Prefer kick-locked grids; fall back tier by tier only when there aren't enough.
  const { tempo, window, note } = chooseTempo(usable.filter(c => gridTier(c.grid) >= 1), req);
  if (note) notes.push(note);
  const inRange = usable.filter(c => inWindow(c, tempo) && (!req.bpmMin || foldTempo(c.bpm, tempo) >= window[0] - 1e-9) && (!req.bpmMax || foldTempo(c.bpm, tempo) <= window[1] + 1e-9));
  const seeds = inRange.filter(c => req.seedIds?.includes(c.id));
  const missingSeeds = (req.seedIds ?? []).filter(id => !seeds.some(s => s.id === id));
  if (missingSeeds.length) notes.push(`${missingSeeds.length} seed track(s) left out: outside the tempo window or without a beat grid`);

  const ranked = (tier: number) => inRange.filter(c => gridTier(c.grid) === tier && !seeds.includes(c));
  const pool: SetCandidate[] = [...seeds];
  const target = req.durationMs;
  const length = (ts: SetCandidate[]) => ts.reduce((s, t) => s + playMs(t), 0);
  const centroid = seeds.find(s => s.embedding)?.embedding ?? null;
  const rank = (c: SetCandidate) => quality(c) + 0.3 * (1 - Math.abs(foldTempo(c.bpm, tempo) / tempo - 1) / TEMPO_WINDOW) + 0.3 * cosine(centroid, c.embedding);
  for (const tier of [2, 1, 0]) {
    const cands = ranked(tier).sort((a, b) => rank(b) - rank(a));
    if (tier < 2 && cands.length && length(pool) < target) notes.push(tier === 1
      ? 'Some tracks have a regular grid that is not locked to a kick'
      : 'Some tracks have no steady grid (tracker beats only): transitions may drift');
    for (const c of cands) {
      if (length(pool) >= target) break;
      pool.push(c);
    }
    if (length(pool) >= target) break;
  }
  if (pool.length < 2) throw new Error(`Not enough tracks around ${tempo.toFixed(1)} BPM to build a mix (found ${pool.length}).`);
  if (length(pool) < target * 0.9) notes.push(`Only ${pool.length} tracks fit the tempo window: the mix is about ${Math.round(length(pool) / 60000)} min, not ${Math.round(target / 60000)}`);

  return { tracks: orderSet(pool, tempo, req), tempo, window, notes };
}
