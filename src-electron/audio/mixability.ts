/**
 * Is a file a mixable music track? Measured from the audio, once per track:
 * - gaps: silences (< −45 dBFS) of 0.4 s or more inside the body (5–95 % of the track);
 *   music has none or one (a deliberate stop), vocal packs and sample packs have many;
 * - silenceRatio: share of 100 ms frames under −45 dBFS in the body;
 * - quietRatio: share of 1 s windows more than 20 dB under the body's loudness;
 * - bassRatio: low band (< 150 Hz) RMS over full-band RMS in the body; acapellas
 *   and spoken word have almost none, anything a DJ beat-matches has a kick or bass.
 */
import { decodeRegion } from './render';
import { LowPassLR4 } from './mixDsp';
import { BASS_IN_RULE, bassInBar } from '../../src/audio/cues';

export interface Mixability {
  gaps: number;
  silenceRatio: number;
  quietRatio: number;
  bassRatio: number;
  /** End of the audio for mixing (ms): the last 0.5 s within 6 dB of the body; the file's fade-out comes after. */
  audibleEndMs?: number;
  /** Where the kick and bass are fully in (ms, a downbeat); -1 if never; undefined if not measured (no grid). */
  bassInMs?: number;
}

const SR = 11025;

export function measureMixability(x: Float32Array, sr: number, downbeatsMs: readonly number[] = []): Mixability {
  const n = x.length / 2;
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = 0.5 * (x[2 * i] + x[2 * i + 1]);
  const lowSt = new Float32Array(x.length);
  new LowPassLR4(150, sr).process(x, lowSt);
  const a = Math.floor(n * 0.05), b = Math.floor(n * 0.95);
  const frame = Math.round(sr * 0.1);
  const silent = 10 ** (-45 / 20);
  let frames = 0, silentFrames = 0, run = 0, gaps = 0, sumAll = 0, sumLow = 0;
  const dbPerSecond: number[] = [];
  let secAcc = 0, secN = 0;
  for (let f = a; f + frame <= b; f += frame) {
    let s = 0, l = 0;
    for (let i = f; i < f + frame; i++) {
      s += mono[i] * mono[i];
      const lm = 0.5 * (lowSt[2 * i] + lowSt[2 * i + 1]);
      l += lm * lm;
    }
    sumAll += s; sumLow += l;
    const rms = Math.sqrt(s / frame);
    frames++;
    if (rms < silent) { silentFrames++; run++; } else { if (run >= 4) gaps++; run = 0; }
    secAcc += s; secN += frame;
    if (secN >= sr) { dbPerSecond.push(10 * Math.log10(secAcc / secN + 1e-12)); secAcc = 0; secN = 0; }
  }
  if (run >= 4) gaps++;
  // Audible end: last 0.5 s block (whole file) within 6 dB of the body.
  const half = Math.round(sr * 0.5), blocks: number[] = [];
  for (let i = 0; i < n; i += half) {
    let s2 = 0; const e = Math.min(n, i + half);
    for (let j = i; j < e; j++) s2 += mono[j] * mono[j];
    blocks.push(10 * Math.log10(s2 / Math.max(1, e - i) + 1e-12));
  }
  // Kick + bass in: low band level per bar of the track's own grid.
  let bassInMs: number | undefined;
  const db = downbeatsMs.filter(d => d >= 0 && d < (n / sr) * 1000);
  if (db.length >= 8) {
    const edges = [...db.map(d => Math.round((d / 1000) * sr)), n];
    const barDb: number[] = [];
    for (let k = 0; k + 1 < edges.length; k++) {
      let s3 = 0;
      for (let i = edges[k]; i < edges[k + 1]; i++) { const lm = 0.5 * (lowSt[2 * i] + lowSt[2 * i + 1]); s3 += lm * lm; }
      barDb.push(10 * Math.log10(s3 / Math.max(1, edges[k + 1] - edges[k]) + 1e-12));
    }
    const k = bassInBar(barDb.slice(0, db.length));
    bassInMs = k < 0 ? -1 : db[k];
  }
  const sorted = [...dbPerSecond].sort((p, q) => p - q);
  const body = sorted[Math.floor(sorted.length * 0.6)] ?? -100;          // loudness of the body
  const quiet = dbPerSecond.filter(d => d < body - 20).length;
  return {
    gaps,
    silenceRatio: frames ? silentFrames / frames : 1,
    quietRatio: dbPerSecond.length ? quiet / dbPerSecond.length : 1,
    bassRatio: sumAll > 0 ? Math.sqrt(sumLow / sumAll) : 0,
    audibleEndMs: (() => {
      const bodyDb = [...blocks].sort((p, q) => p - q)[Math.floor(blocks.length * 0.6)] ?? -120;
      let last = blocks.length - 1;
      while (last > 0 && blocks[last] < bodyDb - 6) last--;
      return Math.min((n / sr) * 1000, (last + 1) * 500);
    })(),
    bassInMs,
  };
}

export async function assessMixability(filePath: string, durationMs: number, downbeatsMs: readonly number[] = []): Promise<Mixability> {
  const x = await decodeRegion(filePath, 0, durationMs, 1, SR);
  return measureMixability(x, SR, downbeatsMs);
}

/**
 * Thresholds from a survey of 42 tracks: music had <= 1 gap, < 1.5 % silence/quiet and bass
 * 0.6-0.9; vocal packs 16-19 gaps, 14-15 % silence, bass 0.09-0.14; a song with long silent
 * passages 24 % silence.
 */
export const MIX_MAX_GAPS = 2;
export const MIX_MAX_SILENCE = 0.03;
export const MIX_MAX_QUIET = 0.08;
export const MIX_MIN_BASS = 0.25;

interface Db {
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<unknown>;
}

export async function saveMixability(db: Db, trackId: string, m: Mixability): Promise<void> {
  await db.run(`INSERT OR REPLACE INTO track_mixability (track_id, gaps, silence_ratio, quiet_ratio, bass_ratio, audible_end_ms, bass_in_ms, bass_in_rule, measured_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [trackId, m.gaps, m.silenceRatio, m.quietRatio, m.bassRatio, m.audibleEndMs ?? null, m.bassInMs ?? null, BASS_IN_RULE, new Date().toISOString()]);
}

/**
 * Measure every track that has a beat grid but no (complete) mixability yet, in the background,
 * one at a time. `onMeasured` runs after each (e.g. to place the BEAT cue on the bass-in bar).
 */
export async function backfillMixability(db: Db, onMeasured?: (trackId: string, m: Mixability) => Promise<void>): Promise<number> {
  const rows = await db.all<{ track_id: string; file_path: string; duration_ms: number; downbeats_json: string }>(`
    SELECT t.track_id, t.file_path, COALESCE(s.duration_ms, t.duration_ms) AS duration_ms, s.downbeats_json
    FROM tracks t JOIN track_structure s ON s.track_id = t.track_id
    LEFT JOIN track_mixability m ON m.track_id = t.track_id
    WHERE m.track_id IS NULL OR m.audible_end_ms IS NULL OR m.bass_in_ms IS NULL
       OR m.bass_in_rule IS NULL OR m.bass_in_rule < ?`, [BASS_IN_RULE]);
  let done = 0;
  for (const r of rows) {
    try {
      let downbeats: number[] = [];
      try { downbeats = JSON.parse(r.downbeats_json || '[]'); } catch { /* no grid */ }
      const m = await assessMixability(r.file_path, r.duration_ms, downbeats);
      // Too few bars to measure: record "never" so the track is not measured again on every start.
      if (m.bassInMs === undefined) m.bassInMs = -1;
      await saveMixability(db, r.track_id, m);
      await onMeasured?.(r.track_id, m);
      done++;
    } catch (e) { console.warn(`[Mixability] ${r.file_path}:`, (e as Error).message); }
  }
  return done;
}

export function isMixable(m: Mixability | null | undefined): boolean {
  if (!m) return true;                       // not measured yet: don't exclude
  return m.gaps <= MIX_MAX_GAPS && m.silenceRatio <= MIX_MAX_SILENCE && m.quietRatio <= MIX_MAX_QUIET && m.bassRatio >= MIX_MIN_BASS;
}
