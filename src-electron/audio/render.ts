/**
 * Mix pre-render: a beat-matched offline render of a whole playlist.
 *
 * - One master tempo for the set; each track is time-stretched to it by
 *   Rubber Band (key preserved), so beats stay locked through every overlap
 *   and nothing jumps in tempo when a transition ends.
 * - Mix points sit on bar lines of each track's beat grid (mixPlan.ts).
 * - Transitions are mixed here at sample accuracy: mids/highs blended, bass
 *   handed over once on a bar line, tracks loudness-matched, master limited.
 * - Beat grids are first locked to each track's kick (tempo and phase).
 *
 * FFmpeg only decodes (and stretches) and encodes. Runs fully locally.
 */
import { spawn } from 'child_process';
import * as os from 'os';
import { planMix, MixPlan, MixTrackInput, PlannedTrack, END_FADE_MS } from './mixPlan';
import { activeRms, clearKickPhase, CROSSOVER_HZ, kickEnvelope, loudnessGain, LowPassLR4, refineKickGrid, transitionGains } from './mixDsp';

export type RenderFormat = 'wav' | 'mp3' | 'flac';
export type RenderQuality = 'high' | 'standard' | 'compressed';
export type RenderTrack = MixTrackInput;

export interface RenderOptions {
    tracks: RenderTrack[];
    output_path: string;
    format: RenderFormat;
    quality: RenderQuality;
    sample_rate?: number;
    onProgress?: (percent: number, currentTrack: string) => void;
    onError?: (msg: string) => void;
    /** Refine each beat grid against its kick before planning (default true). */
    lockGrids?: boolean;
}

export interface RenderReport {
    masterBpm: number;
    durationMs: number;
    tracks: { title: string; artist: string; startMs: number; takeoverMs: number; rate: number; tempoMatched: boolean; gainDb: number; grid?: GridLock }[];
    transitions: { from: string; to: string; atMs: number; bars: number; lengthMs: number; swapAtMs: number }[];
}

const QUALITY_SETTINGS: Record<RenderFormat, Record<RenderQuality, string[]>> = {
    wav: { high: ['-acodec', 'pcm_s24le'], standard: ['-acodec', 'pcm_s16le'], compressed: ['-acodec', 'pcm_s16le'] },
    mp3: {
        high: ['-codec:a', 'libmp3lame', '-b:a', '320k'],
        standard: ['-codec:a', 'libmp3lame', '-b:a', '192k'],
        compressed: ['-codec:a', 'libmp3lame', '-b:a', '128k'],
    },
    flac: {
        high: ['-codec:a', 'flac', '-compression_level', '8'],
        standard: ['-codec:a', 'flac', '-compression_level', '5'],
        compressed: ['-codec:a', 'flac', '-compression_level', '3'],
    },
};

/** Loudness every track is matched to (RMS of its non-silent part). */
const TARGET_RMS = 10 ** (-12 / 20);
/** Decoded before the region and dropped, so the stretcher is settled at the mix-in. */
const PREROLL_MS = 1000;

const lowPriority = (pid?: number) => { if (pid) try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ } };

/**
 * Decode [startMs, endMs) of a file as interleaved stereo Float32, stretched by
 * `rate` (> 1 = faster, pitch kept). Frame 0 is the audio at startMs.
 */
export function decodeRegion(file: string, startMs: number, endMs: number, rate: number, sr: number): Promise<Float32Array> {
    const pre = Math.min(PREROLL_MS, startMs);
    const from = (startMs - pre) / 1000;
    const len = (endMs - startMs + pre) / 1000;
    const filters = [`aresample=${sr}`];
    if (Math.abs(rate - 1) > 1e-6) filters.push(`rubberband=tempo=${rate.toFixed(6)}:channels=together`);
    const args = ['-v', 'error', '-ss', from.toFixed(4), '-t', len.toFixed(4), '-i', file,
        '-af', filters.join(','), '-ac', '2', '-ar', String(sr), '-f', 'f32le', 'pipe:1'];
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        lowPriority(proc.pid);
        const chunks: Buffer[] = [];
        let err = '';
        proc.stdout.on('data', (d: Buffer) => chunks.push(d));
        proc.stderr.on('data', (d: Buffer) => { err += d.toString(); });
        proc.on('error', reject);
        proc.on('close', code => {
            if (code !== 0) return reject(new Error(`ffmpeg decode failed (${code}): ${err.slice(-300)}`));
            const buf = Buffer.concat(chunks);
            const all = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length & ~7)));
            const drop = Math.round((pre / 1000 / rate) * sr) * 2;
            resolve(all.subarray(Math.min(drop, all.length)));
        });
    });
}

/** FFmpeg encoder fed with interleaved Float32 on stdin; resolves when the file is written. */
function startEncoder(output: string, format: RenderFormat, quality: RenderQuality, sr: number) {
    const args = ['-y', '-v', 'error', '-f', 'f32le', '-ar', String(sr), '-ac', '2', '-i', 'pipe:0',
        // Brick-wall safety only (tracks are loudness-matched): −1 dB, so MP3 decoding stays under 0 dBTP.
        '-af', `aresample=${sr * 4},alimiter=limit=0.89:attack=5:release=60:level=0,aresample=${sr}`,   // 4× oversampled ≈ true peak
        ...QUALITY_SETTINGS[format][quality], output];
    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    lowPriority(proc.pid);
    let err = '';
    proc.stderr!.on('data', (d: Buffer) => { err += d.toString(); });
    const done = new Promise<void>((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg encode failed (${code}): ${err.slice(-300)}`))));
    });
    let frames = 0;
    const write = (x: Float32Array) => new Promise<void>((resolve, reject) => {
        if (!x.length) return resolve();
        frames += x.length / 2;
        const ok = proc.stdin!.write(Buffer.from(x.buffer, x.byteOffset, x.byteLength), e => (e ? reject(e) : undefined));
        if (ok) resolve(); else proc.stdin!.once('drain', resolve);
    });
    const end = () => { proc.stdin!.end(); return done; };
    return { write, end, frames: () => frames, kill: () => proc.kill() };
}

export interface GridLock { bpmFrom: number; bpmTo: number; shiftMs: number; sharpness: number; /** post-stretch correction */ residualMs?: number }

/** Accept a refined tempo only when it folds clearly sharper than the analysed one. */
const TEMPO_GAIN_MIN = 1.05;
/** Move the grid onto the kick only when the kick pattern is clear. */
const PHASE_SHARPNESS_MIN = 1.6;
/** Share of the clear-kick sections that must agree to move a grid by up to half a beat. */
const PHASE_AGREEMENT_MIN = 0.7;

/**
 * Beat-grid lock: fold each track's kick over the whole track, fix small tempo
 * errors and put the grid line on the kick, so every track's kick lands on the
 * same master grid line in the overlaps.
 */
export async function lockGrid(t: RenderTrack, sr: number): Promise<{ track: RenderTrack; lock?: GridLock }> {
    if (!(t.bpm && t.bpm > 0) || t.first_downbeat_ms == null) return { track: t };
    const fd = Math.max(0, t.first_downbeat_ms);
    const x = await decodeRegion(t.file_path, fd, t.duration_ms, 1, sr);
    const { env, frameMs } = kickEnvelope(x, sr);
    const k = refineKickGrid(env, frameMs, t.bpm);
    const bpm = k.sharpness >= k.gridSharpness * TEMPO_GAIN_MIN ? k.bpm : t.bpm;
    const beat = 60_000 / bpm;
    const maxShift = k.agreement >= PHASE_AGREEMENT_MIN ? beat / 2 : beat / 4;
    const shift = k.sharpness >= PHASE_SHARPNESS_MIN && Math.abs(k.phaseMs) <= maxShift ? k.phaseMs : 0;
    return {
        track: { ...t, bpm, first_downbeat_ms: fd + shift },
        lock: { bpmFrom: t.bpm, bpmTo: Math.round(bpm * 1000) / 1000, shiftMs: Math.round(shift * 10) / 10, sharpness: Math.round(k.sharpness * 100) / 100 },
    };
}

interface Deck { p: PlannedTrack; buf: Float32Array; gain: number; residualMs: number }

/** Largest post-stretch correction (the stretcher smears low kicks by a few tens of ms). */
const MAX_RESIDUAL_MS = 60;

async function loadDeck(p: PlannedTrack, sr: number, beatMs: number, lockGrids: boolean): Promise<Deck> {
    let buf = await decodeRegion(p.input.file_path, p.srcStartMs, p.srcEndMs, p.rate, sr);
    let residualMs = 0;
    if (lockGrids && p.tempoMatched && beatMs > 0) {
        // Frame 0 is a grid bar line: re-measure the kick as it will be heard (stretched)
        // and move the audio so it lands on the master grid.
        const { env, frameMs } = kickEnvelope(buf, sr);
        const ph = clearKickPhase(env, frameMs, beatMs);
        if (ph && ph.agreement >= PHASE_AGREEMENT_MIN && Math.abs(ph.phaseMs) <= MAX_RESIDUAL_MS) {
            residualMs = ph.phaseMs;
            const d = Math.round((residualMs / 1000) * sr);
            if (d > 0) buf = buf.subarray(d * 2);
            else if (d < 0) { const padded = new Float32Array(buf.length - d * 2); padded.set(buf, -d * 2); buf = padded; }
        }
    }
    return { p, buf, gain: loudnessGain(activeRms(buf), TARGET_RMS), residualMs };
}

/** Frame index (into a deck's buffer) of a mix-timeline position. */
const frameAt = (d: Deck, timelineMs: number, sr: number) => Math.round(((timelineMs - d.p.startMs) / 1000) * sr);

/** Copy frames [from, to) of a deck, with its gain; past the end reads as silence. */
function slice(d: Deck, from: number, to: number): Float32Array {
    const out = new Float32Array(Math.max(0, to - from) * 2);
    const end = Math.min(to, d.buf.length / 2);
    for (let f = Math.max(0, from); f < end; f++) {
        out[(f - from) * 2] = d.buf[f * 2] * d.gain;
        out[(f - from) * 2 + 1] = d.buf[f * 2 + 1] * d.gain;
    }
    return out;
}

/** Mix the overlap of A (outgoing) and B (incoming). */
export function mixTransition(a: Deck, b: Deck, sr: number) {
    const p = a.p;
    const start = frameAt(a, p.mixOutMs, sr);
    const n = Math.round((p.transitionMs / 1000) * sr);
    const xa = slice(a, start, start + n), xb = slice(b, 0, n);
    const la = new Float32Array(xa.length), lb = new Float32Array(xb.length);
    new LowPassLR4(CROSSOVER_HZ, sr).process(xa, la);
    new LowPassLR4(CROSSOVER_HZ, sr).process(xb, lb);

    const beatMatched = p.transitionBars > 0;
    const swap = beatMatched ? p.swapOffsetMs / p.transitionMs : -1;
    const beatMs = beatMatched ? p.transitionMs / p.transitionBars / 4 : 0;
    const swapWidth = beatMatched ? beatMs / p.transitionMs : 0;     // the bass hand-over takes one beat
    // Drop-aligned: the outgoing track stays whole until its last bar, its bass until the drop.
    const aFadeStart = p.dropAligned ? Math.max(0.25, 1 - (4 * beatMs) / p.transitionMs) : 0.25;
    const out = new Float32Array(xa.length);
    for (let f = 0; f < n; f++) {
        const g = transitionGains(f / n, swap, swapWidth, aFadeStart);
        for (let c = 0; c < 2; c++) {
            const i = 2 * f + c;
            out[i] = g.aLow * la[i] + g.aHigh * (xa[i] - la[i]) + g.bLow * lb[i] + g.bHigh * (xb[i] - lb[i]);
        }
    }
    return out;
}

export async function renderMix(opts: RenderOptions): Promise<RenderReport> {
    const { output_path, format, quality, sample_rate: sr = 44100, onProgress, onError, lockGrids = true } = opts;
    if (!opts.tracks.length) throw new Error('No tracks to render');
    let enc: ReturnType<typeof startEncoder> | null = null;
    try {
        // 1. Beat-grid lock (≈ 20 % of the work).
        const locks: (GridLock | undefined)[] = [];
        const tracks: RenderTrack[] = [];
        for (let i = 0; i < opts.tracks.length; i++) {
            onProgress?.(Math.round((i / opts.tracks.length) * 20), `Locking beat grid: ${opts.tracks[i].title}`);
            const r = lockGrids ? await lockGrid(opts.tracks[i], sr) : { track: opts.tracks[i], lock: undefined };
            tracks.push(r.track); locks.push(r.lock);
        }
        const plan: MixPlan = planMix(tracks);
        enc = startEncoder(output_path, format, quality, sr);
        const report: RenderReport = { masterBpm: plan.masterBpm, durationMs: 0, tracks: [], transitions: [] };
        const pct = (x: number) => 20 + Math.round(x * 77);

        onProgress?.(20, tracks[0].title);
        const beatMs = plan.barMs / 4;
        let cur = await loadDeck(plan.tracks[0], sr, beatMs, lockGrids);
        // 5 ms fade-in so the first sample never clicks.
        const head = slice(cur, 0, Math.round(0.005 * sr));
        for (let f = 0; f < head.length / 2; f++) { const g = f / (head.length / 2); head[2 * f] *= g; head[2 * f + 1] *= g; }
        await enc.write(head);
        let pos = head.length / 2;

        for (let i = 0; i < plan.tracks.length; i++) {
            const p = cur.p;
            report.tracks.push({
                title: p.input.title, artist: p.input.artist, startMs: p.startMs, takeoverMs: p.takeoverMs,
                rate: p.rate, tempoMatched: p.tempoMatched, gainDb: Math.round(200 * Math.log10(cur.gain)) / 10, grid: locks[i] && { ...locks[i]!, residualMs: Math.round(cur.residualMs * 10) / 10 },
            });
            if (i === plan.tracks.length - 1) {
                const tail = slice(cur, pos, cur.buf.length / 2);
                const nf = tail.length / 2, fade = Math.min(nf, Math.round((END_FADE_MS / 1000) * sr));
                for (let f = nf - fade; f < nf; f++) {
                    const g = Math.cos(((f - (nf - fade)) / fade) * Math.PI / 2);
                    tail[2 * f] *= g; tail[2 * f + 1] *= g;
                }
                await enc.write(tail);
                break;
            }
            await enc.write(slice(cur, pos, frameAt(cur, p.mixOutMs, sr)));
            onProgress?.(pct((i + 0.5) / plan.tracks.length), plan.tracks[i + 1].input.title);

            const next = await loadDeck(plan.tracks[i + 1], sr, beatMs, lockGrids);
            const out = mixTransition(cur, next, sr);
            await enc.write(out);
            report.transitions.push({
                from: p.input.title, to: next.p.input.title, atMs: Math.round(p.mixOutMs), bars: p.transitionBars,
                lengthMs: Math.round(p.transitionMs), swapAtMs: Math.round(p.mixOutMs + p.swapOffsetMs),
            });
            cur = next;
            pos = out.length / 2;
            onProgress?.(pct((i + 1) / plan.tracks.length), next.p.input.title);
        }
        onProgress?.(97, 'Finishing...');
        await enc.end();
        report.durationMs = Math.round((enc.frames() / sr) * 1000);
        onProgress?.(100, '');
        return report;
    } catch (err: any) {
        enc?.kill();
        console.error('[Render] Fatal Error:', err);
        onError?.(err.message);
        throw err;
    }
}
