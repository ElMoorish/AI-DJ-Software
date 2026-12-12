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
import { isMixable, Mixability } from '../audio/mixability';

export interface GridQuality {
  /** 'kick' = grid on the kick; 'tracker-phase' = kick tempo, tracker phase (syncopated kicks). */
  lock: 'kick' | 'tracker-phase' | null;
  regular: boolean;
  sharpness: number | null;
  /** Share of the clear-kick sections that agreed on the phase. */
  agreement?: number | null;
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
  /** BEAT cue: where the main beat starts (the incoming drop lands here). */
  beatMs?: number | null;
  /** null = analysed before grid quality was recorded. */
  grid: GridQuality | null;
  embedding?: number[] | null;
  /** Dropouts / bass measured from the audio; null = not measured yet. */
  mix?: Mixability | null;
}

export interface SetRequest {
  durationMs: number;
  bpmMin?: number;
  bpmMax?: number;
  seedIds?: string[];
  excludeIds?: string[];
  /** Target energy (0–1, relative) at position 0…1 of the set. */
  energyTarget?: (fraction: number) => number;
  /** Length of a mix of these tracks in this order (the renderer's plan); default: INTRO→OUTRO spans. */
  lengthOf?: (tracks: SetCandidate[]) => number;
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

/** A track whose main part (BEAT → OUTRO) is shorter than this is heard only briefly in a mix. */
export const MIN_BODY_BARS = 48;

/** Bars from the main beat (BEAT, else INTRO) to OUTRO; Infinity when unknown. */
export function bodyBars(c: SetCandidate): number {
  if (!(c.bpm > 0)) return Infinity;
  const from = c.beatMs != null && c.beatMs > c.mixInMs ? c.beatMs : c.mixInMs;
  return (c.mixOutMs - from) / (240_000 / c.bpm);
}
const shortBody = (c: SetCandidate) => bodyBars(c) < MIN_BODY_BARS;

/** Below these, a kick lock is uncertain (seen: 30-50 ms flams with agreement ~0.7, sharpness ~1.7). */
export const CONFIDENT_AGREEMENT = 0.85;
export const CONFIDENT_SHARPNESS = 1.9;

/**
 * Grid tier: 2 = confidently locked to the kick; 1 = a weaker lock, the tracker's phase on
 * the kick's tempo (syncopated kicks), a regular grid, or not yet rated; 0 = tracker beats only.
 */
export function gridTier(g: GridQuality | null): number {
  if (!g) return 1;
  if (g.lock === 'kick' && (g.agreement ?? 1) >= CONFIDENT_AGREEMENT && (g.sharpness ?? 2) >= CONFIDENT_SHARPNESS) return 2;
  if (g.lock || g.regular) return 1;
  return 0;
}

/** Words that say nothing about which song it is. */
const NOISE = new Set(['official', 'audio', 'video', 'music', 'lyrics', 'lyric', 'visualizer', 'hd', 'hq', 'bonus', 'free', 'feat', 'ft', 'the', 'and']);
function titleTokens(t: string): Set<string> {
  const s = t.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/^\s*\d+\s*[.)-]\s*/, '').normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ');
  return new Set(s.split(/\s+/).filter(w => w.length >= 3 && !NOISE.has(w)));
}

/** Two files of the same song (re-uploads, "bonus" copies): never both in one mix. */
export function sameSong(a: SetCandidate, b: SetCandidate): boolean {
  const ta = titleTokens(a.title), tb = titleTokens(b.title);
  if (ta.size >= 3 && tb.size >= 3) {
    let inter = 0;
    for (const w of ta) if (tb.has(w)) inter++;
    if (inter / Math.min(ta.size, tb.size) >= 0.8) return true;
  }
  return Math.abs(a.durationMs - b.durationMs) < 2000 && cosine(a.embedding, b.embedding) > 0.995;
}

function quality(c: SetCandidate): number {
  const tier = gridTier(c.grid);
  const sharp = c.grid?.sharpness ?? 2;
  return tier === 2 ? 1 + 0.5 * Math.min(1, Math.max(0, (sharp - 1.8) / 1.5)) : tier === 1 ? 0.2 : -1;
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
  const k = keyScore(a.key, b.key);
  // A key clash costs more than a good match earns: avoided whenever another track exists.
  return (k === 0 ? -0.6 : k) - 10 * Math.abs(Math.log(tb / ta)) + 0.2 * cosine(a.embedding, b.embedding);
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
  const unmixable = all.filter(c => !isMixable(c.mix));
  if (unmixable.length) notes.push(`${unmixable.length} file(s) left out: dropouts or no kick/bass (acapellas, packs, spoken word)`);
  const usable = all.filter(c => !exclude.has(c.id) && c.bpm > 0 && c.durationMs >= MIN_TRACK_MS && isMixable(c.mix));
  if (usable.length < 3) throw new Error(`Only ${usable.length} tracks have a beat grid and are at least 2 minutes long. Analyse more tracks (Library → Analyze) or widen the genre filter.`);

  // Prefer kick-locked grids; fall back tier by tier only when there aren't enough.
  const { tempo, window, note } = chooseTempo(usable.filter(c => gridTier(c.grid) >= 1), req);
  if (note) notes.push(note);
  const inRange = usable.filter(c => inWindow(c, tempo) && (!req.bpmMin || foldTempo(c.bpm, tempo) >= window[0] - 1e-9) && (!req.bpmMax || foldTempo(c.bpm, tempo) <= window[1] + 1e-9));
  const seeds = inRange.filter(c => req.seedIds?.includes(c.id));
  const missingSeeds = (req.seedIds ?? []).filter(id => !seeds.some(s => s.id === id));
  if (missingSeeds.length) notes.push(`${missingSeeds.length} seed track(s) left out: outside the tempo window or without a beat grid`);

  const target = req.durationMs;
  const lengthOf = req.lengthOf ?? ((ts: SetCandidate[]) => ts.reduce((sum, t) => sum + playMs(t), 0));

  // Choice pool: kick-locked grids first; lower tiers only when the locked ones leave too
  // little room to choose (1.5 x the mix length).
  const pool: SetCandidate[] = [];
  // Weaker locks join to leave room to choose (1.5 x the length); tracker-only grids
  // only when the rest cannot fill the mix at all (they put tracks up to a beat off).
  // Tracks with a short main part (heard for well under a minute) come in only when needed.
  pool.push(...inRange.filter(c => gridTier(c.grid) === 2 && !shortBody(c) && !seeds.includes(c)));
  if (lengthOf([...seeds, ...pool]) < target * 1.5) pool.push(...inRange.filter(c => gridTier(c.grid) === 1 && !shortBody(c) && !seeds.includes(c)));
  if (lengthOf([...seeds, ...pool]) < target * 1.5) pool.push(...inRange.filter(c => gridTier(c.grid) >= 1 && shortBody(c) && !seeds.includes(c)));
  if (lengthOf([...seeds, ...pool]) < target) pool.push(...inRange.filter(c => gridTier(c.grid) === 0 && !seeds.includes(c)));
  const everyone = [...seeds, ...pool];
  if (everyone.length < 2) throw new Error(`Not enough tracks around ${tempo.toFixed(1)} BPM to build a mix (found ${everyone.length}).`);

  const centroid = seeds.find(c => c.embedding)?.embedding ?? null;
  const merit = (c: SetCandidate) => quality(c) + 0.3 * (1 - Math.abs(foldTempo(c.bpm, tempo) / tempo - 1) / TEMPO_WINDOW) + 0.3 * cosine(centroid, c.embedding);
  // Energy targets on the pool's own energy range (10th to 90th percentile).
  const es = everyone.map(c => c.energy).filter((e): e is number => e != null).sort((a, b) => a - b);
  const eLo = es[Math.floor(es.length * 0.1)] ?? 0, eHi = es[Math.floor(es.length * 0.9)] ?? 0;
  const useEnergy = !!req.energyTarget && es.length >= everyone.length * 0.6 && eHi - eLo >= 0.03;
  const probe = [0, 0.25, 0.5, 0.75, 1].map(f => (req.energyTarget ? req.energyTarget(f) : 0));
  const rLo = Math.min(...probe), rHi = Math.max(...probe);
  const targetAt = (f: number) => (rHi - rLo < 1e-6 ? (eLo + eHi) / 2 : eLo + ((req.energyTarget!(f) - rLo) / (rHi - rLo)) * (eHi - eLo));
  const nodeAt = (c: SetCandidate, f: number) => (useEnergy && c.energy != null ? -4 * Math.abs(c.energy - targetAt(f)) : 0);
  // Beat alignment is felt more than a key step: a confident grid outweighs a good key match.
  const QUALITY_WEIGHT = 1.0;
  const total = (seq: SetCandidate[]) => {
    let v = 0;
    for (let k = 0; k < seq.length; k++) {
      v += QUALITY_WEIGHT * merit(seq[k]) + nodeAt(seq[k], seq.length > 1 ? k / (seq.length - 1) : 0);
      if (k + 1 < seq.length) v += edgeScore(seq[k], seq[k + 1], tempo);
    }
    return v;
  };

  // Grow a path from a start track until the mix is long enough, always to the track that
  // mixes best from the last one; then improve it (replace with an unused track, move, drop).
  const grow = (start: SetCandidate[]) => {
    const seq = start.slice();
    const used = new Set(seq.map(c => c.id));
    while (lengthOf(seq) < target) {
      const last = seq[seq.length - 1], f = Math.min(1, lengthOf(seq) / target);
      let best: SetCandidate | null = null, bv = -Infinity;
      for (const c of everyone) {
        if (used.has(c.id) || seq.some(s => sameSong(s, c))) continue;
        const v = edgeScore(last, c, tempo) + nodeAt(c, f) + QUALITY_WEIGHT * merit(c);
        if (v > bv) { bv = v; best = c; }
      }
      if (!best) break;
      seq.push(best); used.add(best.id);
    }
    return seq;
  };
  const fixed = seeds.length ? 1 : 0;
  const mustKeep = new Set(seeds.map(c => c.id));
  const improve = (start: SetCandidate[]) => {
    let seq = start, cur = total(seq);
    for (let pass = 0; pass < 60; pass++) {
      let improved = false;
      for (let a = fixed; a < seq.length; a++) {
        if (mustKeep.has(seq[a].id)) continue;
        for (const u of everyone) {
          if (seq.includes(u) || seq.some((s, k) => k !== a && sameSong(s, u))) continue;
          const cand = seq.slice(); cand[a] = u;
          if (lengthOf(cand) < Math.min(target, lengthOf(seq))) continue;
          const v = total(cand);
          if (v > cur + 1e-9) { seq = cand; cur = v; improved = true; }
        }
      }
      for (let a = fixed; a < seq.length; a++) for (let b = fixed; b < seq.length; b++) {
        if (a === b) continue;
        const cand = seq.slice(); const [x] = cand.splice(a, 1); cand.splice(b, 0, x);
        const v = total(cand);
        if (v > cur + 1e-9) { seq = cand; cur = v; improved = true; }
      }
      // Drop a track whose removal keeps the length and helps (e.g. one bad key between two).
      for (let a = fixed; a < seq.length && seq.length > 3; a++) {
        if (mustKeep.has(seq[a].id)) continue;
        const cand = seq.slice(); cand.splice(a, 1);
        if (lengthOf(cand) < target) continue;
        const v = total(cand);
        if (v > cur + 1e-9) { seq = cand; cur = v; improved = true; }
      }
      if (!improved) break;
    }
    return seq;
  };

  // Starts: the best tracks overall plus the best track of each key, so a strong but
  // isolated group of keys cannot trap the search.
  const byMerit = [...everyone].sort((a, b) => merit(b) - merit(a));
  const startSet = new Map<string, SetCandidate>();
  for (const c of byMerit.slice(0, 6)) startSet.set(c.id, c);
  const seenKeys = new Set<string>();
  for (const c of byMerit) if (!seenKeys.has(c.key ?? '?')) { seenKeys.add(c.key ?? '?'); startSet.set(c.id, c); }
  const starts = seeds.length ? [seeds] : [...startSet.values()].map(c => [c]);
  let bestSeq: SetCandidate[] = [], bestV = -Infinity;
  for (const st of starts) {
    const seq = improve(grow(st));
    const v = total(seq);
    if (v > bestV) { bestV = v; bestSeq = seq; }
  }
  // Exact order for the chosen tracks when the set is small enough.
  if (bestSeq.length <= EXACT_ORDER_MAX) {
    const ordered = orderSet(bestSeq, tempo, { ...req, energyTarget: useEnergy ? targetAt : undefined, seedIds: seeds.length ? [seeds[0].id] : undefined });
    if (total(ordered) >= bestV - 1e-9) bestSeq = ordered;
  }

  if (bestSeq.some(c => gridTier(c.grid) < 2)) notes.push(bestSeq.some(c => gridTier(c.grid) === 0)
    ? 'Some tracks have no steady grid (tracker beats only): their transitions may drift'
    : 'Some tracks have a grid that is not locked to a kick (or not yet rated: re-analyse them)');
  const len = lengthOf(bestSeq);
  if (len < target * 0.95) notes.push(`Only ${bestSeq.length} tracks fit the tempo window: the mix is about ${Math.round(len / 60000)} min, not ${Math.round(target / 60000)}`);
  const clashes = bestSeq.slice(1).filter((c, k) => keyScore(bestSeq[k].key, c.key) === 0).length;
  if (clashes) notes.push(`${clashes} transition(s) between incompatible keys: no compatible track was available`);
  return { tracks: bestSeq, tempo, window, notes };
}

/**
 * Why a genre filter left too few tracks, and what to do about it. Genres come from folder names,
 * so a library without genre folders has none and every genre request comes back empty.
 */
export function genreShortfallMessage(found: number, requested: string[], libraryHasGenres: boolean): string {
  const asked = requested.map(g => `"${g}"`).join(', ');
  const hint = libraryHasGenres
    ? 'Pick another genre, or choose "Any genre" to build the mix from the whole library.'
    : 'This library has no genres (they are read from folder names such as House or Techno). Leave Genre empty to build the mix from all tracks.';
  return `Only ${found} analysed track${found === 1 ? '' : 's'} match the genre ${asked}; a mix needs at least 3. ${hint}`;
}
