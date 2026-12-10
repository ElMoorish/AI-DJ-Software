/**
 * Mix pre-render: a beat-matched offline render of a whole playlist.
 *
 * - One master tempo for the set; each track is time-stretched to it by
 *   Rubber Band (key preserved), so beats stay locked through every overlap
 *   and nothing jumps in tempo when a transition ends.
 * - Mix points sit on bar lines of each track's beat grid (mixPlan.ts).
 * - Transitions are mixed here at sample accuracy: mids/highs blended, bass
 *   handed over once on a bar line, tracks loudness-matched, master limited.
 * - Beat grids come from the analysis (locked to each track's kick); unlocked ones get a tempo check.
 *
 * FFmpeg only decodes (and stretches) and encodes. Runs fully locally.
 */
import { spawn } from 'child_process';
import * as os from 'os';
import { ffmpegPath, ffmpegStatus } from './ffmpeg';
import { planMix, MixPlan, MixTrackInput, PlannedTrack, END_FADE_MS } from './mixPlan';
import { activeRms, CROSSOVER_HZ, kickEnvelope, loudnessGain, LowPassLR4, refineKickGrid, transitionGains } from './mixDsp';
import { dbToGain, MID_HIGH_HZ, NO_VOCAL_HANDLING, VocalMode, VocalTechnique } from './vocals';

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
    /** How transitions treat vocals (default 'auto', see vocals.ts). */
    vocalMode?: VocalMode;
}

export interface RenderReport {
    masterBpm: number;
    /** Leading silence of the first track that was skipped (mix time 0 = this point). */
    startSkippedMs?: number;
    durationMs: number;
    tracks: { title: string; artist: string; startMs: number; takeoverMs: number; rate: number; tempoMatched: boolean; gainDb: number; grid?: GridLock }[];
    transitions: {
        from: string; to: string; atMs: number; bars: number; lengthMs: number; swapAtMs: number;
        /** Vocal handling: technique, bars where both sing (as first planned / as rendered), mix-out move. */
        vocal: { technique: VocalTechnique; known: boolean; clashBarsBefore: number; clashBars: number; movedBars: number; shortenedFromBars: number; stemsUsed: number };
    }[];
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
        const proc = spawn(ffmpegPath(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
        // Brick-wall safety only (tracks are loudness-matched): −1.5 dB, so MP3 decoding stays under 0 dBTP.
        '-af', `aresample=${sr * 4},alimiter=limit=0.84:attack=5:release=60:level=0,aresample=${sr}`,   // 4× oversampled ≈ true peak
        ...QUALITY_SETTINGS[format][quality], output];
    const proc = spawn(ffmpegPath(), args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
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

export interface GridLock { bpmFrom: number; bpmTo: number; sharpness: number }

/** Accept a refined tempo only when it folds clearly sharper than the analysed one. */
const TEMPO_GAIN_MIN = 1.05;
/** Smaller tempo differences are measurement noise, not a wrong grid. */
const MIN_TEMPO_FIX_BPM = 0.02;

/**
 * Beat-grid check before planning, for tracks the analysis could not lock to a kick
 * (`grid_locked` false/unknown). Locked grids are rendered exactly as analysed: a second
 * opinion here (tempo tweaks of 0.005 BPM, peak-based shifts) measurably added error.
 * For the others it only fixes a clearly wrong tempo (sharper fold, >= 0.02 BPM off).
 */
export async function lockGrid(t: RenderTrack, sr: number): Promise<{ track: RenderTrack; lock?: GridLock }> {
    if (t.grid_locked || !(t.bpm && t.bpm > 0) || t.first_downbeat_ms == null) return { track: t };
    const fd = Math.max(0, t.first_downbeat_ms);
    const x = await decodeRegion(t.file_path, fd, t.duration_ms, 1, sr);
    const { env, frameMs } = kickEnvelope(x, sr);
    const k = refineKickGrid(env, frameMs, t.bpm);
    const bpm = k.sharpness >= k.gridSharpness * TEMPO_GAIN_MIN && Math.abs(k.bpm - t.bpm) >= MIN_TEMPO_FIX_BPM ? k.bpm : t.bpm;
    return {
        track: { ...t, bpm },
        lock: { bpmFrom: t.bpm, bpmTo: Math.round(bpm * 1000) / 1000, sharpness: Math.round(k.sharpness * 100) / 100 },
    };
}

/** Silence before the first audible sample (−45 dBFS), when longer than 250 ms; else 0. */
export function leadingSilenceFrames(x: Float32Array, sr: number): number {
    const thr = 10 ** (-45 / 20);
    let f = 0;
    while (f < x.length / 2 && Math.abs(x[2 * f]) < thr && Math.abs(x[2 * f + 1]) < thr) f++;
    if (f >= x.length / 2) return 0;
    return f / sr > 0.25 ? Math.max(0, f - Math.round(0.005 * sr)) : 0;
}

export interface Deck {
    p: PlannedTrack; buf: Float32Array; gain: number;
    /** Instrumental stem over the transition into this track (frame 0 = this deck's frame 0). */
    instIn?: Float32Array | null;
    /** Instrumental stem over the transition out of this track (frame 0 = its mix-out). */
    instOut?: Float32Array | null;
}

/** Stem decode; a missing or broken stem file falls back to the EQ hand-over (null). */
async function decodeStem(file: string | null | undefined, startMs: number, endMs: number, rate: number, sr: number): Promise<Float32Array | null> {
    if (!file || !(endMs > startMs)) return null;
    try { return await decodeRegion(file, startMs, endMs, rate, sr); } catch (e) {
        console.warn('[Render] instrumental stem not used:', (e as Error).message);
        return null;
    }
}

async function loadDeck(p: PlannedTrack, prev: PlannedTrack | undefined, sr: number): Promise<Deck> {
    const buf = await decodeRegion(p.input.file_path, p.srcStartMs, p.srcEndMs, p.rate, sr);
    const d: Deck = { p, buf, gain: loudnessGain(activeRms(buf), TARGET_RMS) };
    // Stems only over the overlaps that hand vocals over (same region start and stretch as the mix,
    // so the two line up): the intro under the previous track, the outro under the next one.
    if (prev?.vocal.stemIn) d.instIn = await decodeStem(p.input.instrumental_path, p.srcStartMs, p.srcStartMs + prev.transitionMs * p.rate, p.rate, sr);
    if (p.vocal.stemOut) d.instOut = await decodeStem(p.input.instrumental_path, p.srcMixOutMs, p.srcEndMs, p.rate, sr);
    return d;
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

/** Copy frames [from, to) of a stem buffer with a deck's gain; past the end reads as silence. */
function sliceStem(x: Float32Array | null | undefined, gain: number, from: number, to: number): Float32Array | null {
    if (!x) return null;
    return slice({ buf: x, gain } as Deck, from, to);
}

/** Echo of the outgoing track: delay in beats, feedback per repeat. */
export const ECHO_BEATS = 1;
export const ECHO_FEEDBACK = 0.55;
export const ECHO_HIGHPASS_HZ = 300;

/**
 * Mix the overlap of A (outgoing) and B (incoming).
 *
 * Bass: handed over once, on a bar line (two kicks and two bass lines never play together).
 * Vocals (A's plan `vocal`, see vocals.ts), handed over on the same bar line:
 *  - stem swap: A's mix turns into its instrumental stem there, B plays its instrumental stem until then;
 *  - mid swap (a side without a stem): that side's vocal band (160 Hz–3.5 kHz) is cut instead;
 *  - echo out: A leaves on a one-beat echo of its mids and highs, two bars before B's drop.
 */
export function mixTransition(a: Deck, b: Deck, sr: number) {
    const p = a.p;
    const start = frameAt(a, p.mixOutMs, sr);
    const n = Math.round((p.transitionMs / 1000) * sr);
    const xa = slice(a, start, start + n), xb = slice(b, 0, n);

    const beatMatched = p.transitionBars > 0;
    const swap = beatMatched ? p.swapOffsetMs / p.transitionMs : -1;
    const beatMs = beatMatched ? p.transitionMs / p.transitionBars / 4 : 0;
    const swapWidth = beatMatched ? beatMs / p.transitionMs : 0;     // the bass hand-over takes one beat
    // Drop-aligned: the outgoing track stays whole until its last bar, its bass until the drop.
    const aFadeStart = p.dropAligned ? Math.max(0.25, 1 - (4 * beatMs) / p.transitionMs) : 0.25;
    const v = beatMatched ? (p.vocal ?? NO_VOCAL_HANDLING) : NO_VOCAL_HANDLING;
    const out = new Float32Array(xa.length);

    if (v.technique === 'none') {
        const la = new Float32Array(xa.length), lb = new Float32Array(xb.length);
        new LowPassLR4(CROSSOVER_HZ, sr).process(xa, la);
        new LowPassLR4(CROSSOVER_HZ, sr).process(xb, lb);
        for (let f = 0; f < n; f++) {
            const g = transitionGains(f / n, swap, swapWidth, aFadeStart);
            for (let c = 0; c < 2; c++) {
                const i = 2 * f + c;
                out[i] = g.aLow * la[i] + g.aHigh * (xa[i] - la[i]) + g.bLow * lb[i] + g.bHigh * (xb[i] - lb[i]);
            }
        }
        return out;
    }

    // ── Vocal hand-over ──
    const beatF = Math.max(1, Math.round((beatMs / 1000) * sr));
    const barF = 4 * beatF;
    // On the bar line of the bass swap (the drop when drop-aligned): the hand-over ramp is the half beat before it.
    const swapLineF = p.dropAligned ? n : Math.round(p.swapOffsetMs / 1000 * sr);
    const echo = v.technique === 'echo-out';
    // Echo out: A leaves two bars before the drop / at the swap, and its echo rings out over B's intro.
    const echoAtF = echo ? Math.max(barF, Math.min(swapLineF, n - 2 * barF)) : n;
    const openF = echo ? Math.min(n, Math.max(swapLineF, echoAtF + barF)) : swapLineF;   // B's voice in
    const rampF = Math.max(1, Math.round(beatF / 2));
    const ramp = (f: number, line: number) => Math.min(1, Math.max(0, (f - (line - rampF)) / rampF));

    // Stems: A turns into its instrumental from the hand-over; B is its instrumental until then.
    const aInst = v.stemOut ? sliceStem(a.instOut, a.gain, 0, n) : null;
    const bInst = v.stemIn ? sliceStem(b.instIn, b.gain, 0, n) : null;
    const ya = new Float32Array(xa.length), yb = new Float32Array(xb.length);
    for (let f = 0; f < n; f++) {
        const ra = ramp(f, swapLineF), rb = ramp(f, openF);
        for (let c = 0; c < 2; c++) {
            const i = 2 * f + c;
            ya[i] = aInst ? (1 - ra) * xa[i] + ra * aInst[i] : xa[i];       // linear: the two are correlated
            yb[i] = bInst ? rb * xb[i] + (1 - rb) * bInst[i] : xb[i];
        }
    }
    // Three bands: low (< 160 Hz), mid = the vocal range (160 Hz–3.5 kHz), high. Linkwitz–Riley
    // low- and high-pass pairs: they add back to a flat (all-pass) whole, and each band really
    // rejects the others (a subtractive split leaks a third of the mids into the highs).
    const split = (x: Float32Array) => {
        const lo = new Float32Array(x.length), rest = new Float32Array(x.length);
        const mid = new Float32Array(x.length), hi = new Float32Array(x.length);
        new LowPassLR4(CROSSOVER_HZ, sr).process(x, lo);
        new LowPassLR4(CROSSOVER_HZ, sr, true).process(x, rest);
        new LowPassLR4(MID_HIGH_HZ, sr).process(rest, mid);
        new LowPassLR4(MID_HIGH_HZ, sr, true).process(rest, hi);
        return { lo, mid, hi };
    };
    const A = split(ya), B = split(yb);
    const cut = dbToGain(v.midCutDb || -24);
    const aMidCut = !aInst, bMidCut = !bInst;

    // Echo line on A's mids and highs: fed over the beat before A leaves, then rings out.
    const delayF = Math.round(ECHO_BEATS * beatF);
    const echoBuf = echo ? new Float32Array(xa.length) : null;
    // The echo carries no bass (a true high-pass: A's bass must leave with it, not ring on).
    const echoIn = echo ? new Float32Array(xa.length) : null;
    if (echoIn) new LowPassLR4(ECHO_HIGHPASS_HZ, sr, true).process(ya, echoIn);
    const tailFadeF = beatF;
    for (let f = 0; f < n; f++) {
        const g = transitionGains(f / n, swap, swapWidth, aFadeStart);
        const ra = ramp(f, swapLineF), rb = ramp(f, openF);
        const aMid = aMidCut ? (1 - ra) + ra * cut : 1;
        const bMid = bMidCut ? rb + (1 - rb) * cut : 1;
        // Echo out: A's dry signal leaves over 1/8 beat at echoAt; its last beat feeds the echo.
        const aDry = echo ? 1 - Math.min(1, Math.max(0, (f - echoAtF) / Math.max(1, beatF / 8))) : 1;
        const send = echo && f >= echoAtF - beatF && f < echoAtF + beatF / 8 ? aDry : 0;
        const tail = echo ? Math.min(1, Math.max(0, (n - f) / tailFadeF)) : 1;
        for (let c = 0; c < 2; c++) {
            const i = 2 * f + c;
            const aRest = A.mid[i] * aMid + A.hi[i];
            let y = aDry * (g.aLow * A.lo[i] + g.aHigh * aRest)
                + g.bLow * B.lo[i] + g.bHigh * (B.mid[i] * bMid + B.hi[i]);
            if (echoBuf) {
                const fb = f >= delayF ? echoBuf[i - 2 * delayF] : 0;
                echoBuf[i] = send * g.aHigh * echoIn![i] + ECHO_FEEDBACK * fb;
                if (f >= echoAtF) y += tail * fb;
            }
            out[i] = y;
        }
    }
    return out;
}

export async function renderMix(opts: RenderOptions): Promise<RenderReport> {
    const { output_path, format, quality, sample_rate: sr = 44100, onProgress, onError, lockGrids = true, vocalMode = 'auto' } = opts;
    if (!opts.tracks.length) throw new Error('No tracks to render');
    // Fail before any work when this FFmpeg cannot do the job (instead of a skipped stretch or a broken file).
    const ff = await ffmpegStatus();
    if (!ff.found || !ff.rubberband) throw new Error(ff.problems.join(' '));
    if (format === 'mp3' && !ff.mp3) throw new Error(ff.problems.find(p => p.includes('MP3')) ?? 'No MP3 encoder in this FFmpeg.');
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
        const plan: MixPlan = planMix(tracks, { vocalMode });
        enc = startEncoder(output_path, format, quality, sr);
        const report: RenderReport = { masterBpm: plan.masterBpm, durationMs: 0, tracks: [], transitions: [] };
        const pct = (x: number) => 20 + Math.round(x * 77);

        onProgress?.(20, tracks[0].title);
        let cur = await loadDeck(plan.tracks[0], undefined, sr);
        // No dead air at the start: skip the first track's leading silence (the timeline and
        // report are shifted to match), then a 5 ms fade-in so the first sample never clicks.
        const lead = leadingSilenceFrames(cur.buf, sr);
        const head = slice(cur, lead, lead + Math.round(0.005 * sr));
        for (let f = 0; f < head.length / 2; f++) { const g = f / (head.length / 2); head[2 * f] *= g; head[2 * f + 1] *= g; }
        await enc.write(head);
        let pos = lead + head.length / 2;
        const skipMs = (lead / sr) * 1000;

        for (let i = 0; i < plan.tracks.length; i++) {
            const p = cur.p;
            report.tracks.push({
                title: p.input.title, artist: p.input.artist, startMs: p.startMs, takeoverMs: p.takeoverMs,
                rate: p.rate, tempoMatched: p.tempoMatched, gainDb: Math.round(200 * Math.log10(cur.gain)) / 10, grid: locks[i],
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

            const next = await loadDeck(plan.tracks[i + 1], p, sr);
            const out = mixTransition(cur, next, sr);
            await enc.write(out);
            report.transitions.push({
                from: p.input.title, to: next.p.input.title, atMs: Math.round(p.mixOutMs), bars: p.transitionBars,
                lengthMs: Math.round(p.transitionMs), swapAtMs: Math.round(p.mixOutMs + p.swapOffsetMs),
                vocal: {
                    technique: p.vocal.technique, known: p.vocal.known, clashBarsBefore: p.vocal.clashBarsBefore,
                    clashBars: p.vocal.clashBars, movedBars: p.vocal.movedBars, shortenedFromBars: p.vocal.shortenedFromBars,
                    stemsUsed: (cur.instOut ? 1 : 0) + (next.instIn ? 1 : 0),
                },
            });
            cur = next;
            pos = out.length / 2;
            onProgress?.(pct((i + 1) / plan.tracks.length), next.p.input.title);
        }
        onProgress?.(97, 'Finishing...');
        await enc.end();
        report.durationMs = Math.round((enc.frames() / sr) * 1000);
        if (skipMs > 0) {
            for (const t of report.tracks) { t.startMs = Math.max(0, t.startMs - skipMs); t.takeoverMs = Math.max(0, t.takeoverMs - skipMs); }
            for (const t of report.transitions) { t.atMs = Math.round(t.atMs - skipMs); t.swapAtMs = Math.round(t.swapAtMs - skipMs); }
            report.startSkippedMs = Math.round(skipMs);
        }
        onProgress?.(100, '');
        return report;
    } catch (err: any) {
        enc?.kill();
        console.error('[Render] Fatal Error:', err);
        onError?.(err.message);
        throw err;
    }
}
