/**
 * Sample-level DSP for the offline mix renderer (pure, testable).
 * Buffers are interleaved stereo Float32 at the render sample rate.
 */

/** Crossover between the bass and the rest, for the bass swap. */
export const CROSSOVER_HZ = 160;

/** Linkwitz–Riley 4th-order low-pass (two Butterworth biquads), per channel; `highPass` for the high-pass. */
export class LowPassLR4 {
    private b0: number; private b1: number; private b2: number; private a1: number; private a2: number;
    // [stage][channel] → [x1, x2, y1, y2]
    private z = [[[0, 0, 0, 0], [0, 0, 0, 0]], [[0, 0, 0, 0], [0, 0, 0, 0]]];
    constructor(fc: number, sr: number, highPass = false) {
        const w = 2 * Math.PI * fc / sr, cw = Math.cos(w), alpha = Math.sin(w) / (2 * Math.SQRT1_2);
        const a0 = 1 + alpha;
        if (highPass) { this.b0 = (1 + cw) / 2 / a0; this.b1 = -(1 + cw) / a0; }
        else { this.b0 = (1 - cw) / 2 / a0; this.b1 = (1 - cw) / a0; }
        this.b2 = this.b0;
        this.a1 = -2 * cw / a0; this.a2 = (1 - alpha) / a0;
    }
    /** Low band of `x` (interleaved stereo), written into `out`. */
    process(x: Float32Array, out: Float32Array): void {
        const { b0, b1, b2, a1, a2 } = this;
        for (let ch = 0; ch < 2; ch++) {
            for (let s = 0; s < 2; s++) {
                const z = this.z[s][ch];
                let [x1, x2, y1, y2] = z;
                const src = s === 0 ? x : out;
                for (let i = ch; i < x.length; i += 2) {
                    const xn = src[i];
                    const yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
                    x2 = x1; x1 = xn; y2 = y1; y1 = yn;
                    out[i] = yn;
                }
                z[0] = x1; z[1] = x2; z[2] = y1; z[3] = y2;
            }
        }
    }
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export interface TransitionGains { aLow: number; aHigh: number; bLow: number; bHigh: number }

/**
 * Gains at position u ∈ [0, 1] of a transition.
 * Beat-matched (`swap` = bass-swap point in [0, 1], `swapWidth` = its length):
 * the incoming track's mids and highs rise over the first ¾, the outgoing
 * track's fall over the last ¾, and the bass is handed over once, on a bar line,
 * so two kicks and two bass lines never play together. `aFadeStart` moves the
 * start of the outgoing fade (late for a drop-aligned transition).
 * Not beat-matched (`swap` < 0): a plain equal-power crossfade.
 */
export function transitionGains(u: number, swap: number, swapWidth: number, aFadeStart = 0.25): TransitionGains {
    if (swap < 0) {
        const a = Math.cos(clamp01(u) * Math.PI / 2), b = Math.sin(clamp01(u) * Math.PI / 2);
        return { aLow: a, aHigh: a, bLow: b, bHigh: b };
    }
    const bHigh = Math.sin(clamp01(u / 0.75) * Math.PI / 2);
    const aHigh = Math.cos(clamp01((u - aFadeStart) / (1 - aFadeStart)) * Math.PI / 2);
    const r = swapWidth > 0 ? clamp01((u - swap) / swapWidth) : (u >= swap ? 1 : 0);
    const bLow = Math.sin(r * Math.PI / 2);
    const aLow = Math.cos(r * Math.PI / 2);
    return { aLow, aHigh, bLow, bHigh };
}

/** RMS of the non-silent part of a buffer (frames under −60 dBFS ignored). */
export function activeRms(x: Float32Array): number {
    let sum = 0, n = 0;
    const BLOCK = 4410 * 2;
    for (let i = 0; i < x.length; i += BLOCK) {
        let s = 0;
        const end = Math.min(x.length, i + BLOCK);
        for (let j = i; j < end; j++) s += x[j] * x[j];
        const ms = s / Math.max(1, end - i);
        if (ms > 1e-6) { sum += s; n += end - i; }
    }
    return n ? Math.sqrt(sum / n) : 0;
}

/** Gain (linear) that brings `rms` to `targetRms`, limited to ±maxDb. */
export function loudnessGain(rms: number, targetRms: number, maxDb = 9): number {
    if (!(rms > 0)) return 1;
    const db = Math.max(-maxDb, Math.min(maxDb, 20 * Math.log10(targetRms / rms)));
    return 10 ** (db / 20);
}

/** Bass-onset envelope of interleaved stereo audio: 1 ms frames, kick band (< 120 Hz). */
export function kickEnvelope(x: Float32Array, sr: number): { env: Float32Array; frameMs: number } {
    const lo = new Float32Array(x.length);
    new LowPassLR4(120, sr).process(x, lo);
    const hop = Math.max(1, Math.round(sr / 1000));
    const n = Math.floor(lo.length / 2 / hop);
    const env = new Float32Array(n);
    let prev = 0;
    for (let k = 0; k < n; k++) {
        let s = 0;
        for (let j = k * hop; j < (k + 1) * hop; j++) s += Math.abs(lo[2 * j] + lo[2 * j + 1]);
        env[k] = Math.max(0, s - prev);
        prev = s;
    }
    return { env, frameMs: (hop / sr) * 1000 };
}

const FOLD_BINS = 200;

/** Envelope folded at one beat period: peak sharpness (peak / mean) and peak phase in ms, in [−beat/2, beat/2). */
export function foldBeat(env: Float32Array, frameMs: number, beatMs: number, from = 0, to = env.length): { sharpness: number; phaseMs: number } {
    const h = new Float64Array(FOLD_BINS);
    for (let k = Math.max(0, from); k < Math.min(to, env.length); k++) {
        const ph = ((k * frameMs) % beatMs) / beatMs;
        h[Math.min(FOLD_BINS - 1, Math.floor(ph * FOLD_BINS))] += env[k];
    }
    const at = (i: number) => h[(i + FOLD_BINS) % FOLD_BINS];
    const sm = Array.from({ length: FOLD_BINS }, (_, i) => at(i - 2) + at(i - 1) + at(i) + at(i + 1) + at(i + 2));
    let pk = 0;
    for (let i = 1; i < FOLD_BINS; i++) if (sm[i] > sm[pk]) pk = i;
    const y0 = sm[(pk + FOLD_BINS - 1) % FOLD_BINS], y1 = sm[pk], y2 = sm[(pk + 1) % FOLD_BINS];
    const d = y0 - 2 * y1 + y2;
    const frac = d < 0 ? 0.5 * (y0 - y2) / d : 0;                   // parabolic peak interpolation
    let ph = (pk + 0.5 + frac) / FOLD_BINS;
    if (ph >= 0.5) ph -= 1;
    const mean = sm.reduce((a, b) => a + b, 0) / FOLD_BINS;
    return { sharpness: mean > 0 ? y1 / mean : 0, phaseMs: ph * beatMs };
}

export interface KickGrid {
    bpm: number; phaseMs: number; sharpness: number; gridSharpness: number;
    /** How well the clear-kick sections agree on the phase (0–1; 0 when there are too few). */
    agreement: number;
}

/** Tempo search range around the analysed tempo, in BPM. */
export const TEMPO_SEARCH_BPM = 3;

/**
 * Refine an analysed beat grid against the kick: the tempo (±3 BPM, 0.005 steps)
 * whose fold is sharpest, and where the kick sits relative to the grid
 * (`env` must start on a grid beat). Small tempo errors drift tens of ms over a
 * 30 s overlap; the phase lets two tracks' kicks land together.
 */
export function refineKickGrid(env: Float32Array, frameMs: number, bpm: number): KickGrid {
    const grid = foldBeat(env, frameMs, 60_000 / bpm);
    let best = { bpm, sharpness: grid.sharpness };
    // Coarse-to-fine: 0.05 steps, then 0.005 around the best.
    for (let b = bpm - TEMPO_SEARCH_BPM; b <= bpm + TEMPO_SEARCH_BPM + 1e-9; b += 0.05) {
        const s = foldBeat(env, frameMs, 60_000 / b).sharpness;
        if (s > best.sharpness) best = { bpm: b, sharpness: s };
    }
    const c = best.bpm;
    for (let b = c - 0.05; b <= c + 0.05 + 1e-9; b += 0.005) {
        const s = foldBeat(env, frameMs, 60_000 / b).sharpness;
        if (s > best.sharpness) best = { bpm: b, sharpness: s };
    }
    const beatMs = 60_000 / best.bpm;
    const fin = foldBeat(env, frameMs, beatMs);
    const ph = clearKickPhase(env, frameMs, beatMs);
    if (ph) return { bpm: best.bpm, phaseMs: ph.phaseMs, sharpness: ph.sharpness, gridSharpness: grid.sharpness, agreement: ph.agreement };
    return { bpm: best.bpm, phaseMs: fin.phaseMs, sharpness: fin.sharpness, gridSharpness: grid.sharpness, agreement: 0 };
}

/**
 * Kick phase from the sections where the kick is clear (intros/breaks with offbeat bass
 * would pull it): circular mean over 20 s windows with a sharp fold. Null with < 3 such windows.
 */
export function clearKickPhase(env: Float32Array, frameMs: number, beatMs: number): { phaseMs: number; sharpness: number; agreement: number } | null {
    // 20 s windows (half overlapping) whose fold is sharp: each votes for a phase.
    const win = Math.round(20_000 / frameMs);
    const votes: { ph: number; w: number }[] = [];
    for (let from = 0; from + win <= env.length; from += Math.round(win / 2)) {
        const f = foldBeat(env, frameMs, beatMs, from, from + win);
        if (f.sharpness >= CLEAR_KICK_SHARPNESS) votes.push({ ph: f.phaseMs, w: f.sharpness });
    }
    if (votes.length < 3) return null;
    // The phase most sections agree on (within ±1/8 beat), then the circular mean of those inliers;
    // `agreement` is the inliers' share of the vote, so a few odd sections don't block the lock.
    const tol = beatMs / 8;
    const dist = (a: number, b: number) => { const d = Math.abs(a - b) % beatMs; return Math.min(d, beatMs - d); };
    let best = votes[0], bestW = -1;
    for (const v of votes) {
        const w = votes.reduce((s, u) => s + (dist(u.ph, v.ph) <= tol ? u.w : 0), 0);
        if (w > bestW) { bestW = w; best = v; }
    }
    const inliers = votes.filter(u => dist(u.ph, best.ph) <= tol);
    let sx = 0, sy = 0, sw = 0;
    for (const u of inliers) { const a = (2 * Math.PI * u.ph) / beatMs; sx += u.w * Math.cos(a); sy += u.w * Math.sin(a); sw += u.w; }
    const total = votes.reduce((s, u) => s + u.w, 0);
    return {
        phaseMs: (Math.atan2(sy, sx) / (2 * Math.PI)) * beatMs,
        sharpness: sw / inliers.length,
        agreement: inliers.length >= 3 ? sw / total : 0,
    };
}

/** A 20 s fold at least this sharp has a clear four-on-the-floor kick. */
export const CLEAR_KICK_SHARPNESS = 1.8;
