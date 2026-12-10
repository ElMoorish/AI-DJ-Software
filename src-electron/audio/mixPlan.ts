/**
 * Mix planning for the offline renderer: one master tempo for the set, every
 * track time-stretched to it (key kept), mix points snapped to each track's
 * downbeat grid, and transitions sized in whole bars.
 *
 * Pure functions only — no FFmpeg, no I/O — so the timeline can be tested and
 * the cue sheet can follow exactly what the renderer plays.
 *
 * Vocals (vocals.ts): with vocal maps, a mix-out whose overlap would lay two lead vocals on top
 * of each other moves by whole phrases (or the blend shortens) onto instrumental bars, and each
 * transition gets a vocal technique (stem swap, mid swap, echo out) for whatever clash is left.
 */
import { chooseTechnique, clashBars, NO_VOCAL_HANDLING, VocalMap, VocalMode, VocalTransition } from './vocals';

export interface MixTrackInput {
    title: string;
    artist: string;
    file_path: string;
    duration_ms: number;
    /** Tempo of the (constant) beat grid. 0 / missing → not beat-matched. */
    bpm?: number;
    /** First downbeat (bar 1) of the grid, in ms. */
    first_downbeat_ms?: number;
    /** Where the track enters (INTRO cue or sequencer cue-in). */
    mix_in_ms: number;
    /** Where the transition out of this track starts (OUTRO downbeat). */
    mix_out_ms: number;
    /** Where the full beat comes in (BEAT cue): limits how long the intro overlap may be. */
    beat_in_ms?: number;
    /** Where the audio ends for mixing (before the file's own fade-out); default: duration. */
    audible_end_ms?: number;
    /** Requested length of the transition into the next track. */
    transition_ms: number;
    /** The analysis locked this grid to the kick: render it exactly as analysed. */
    grid_locked?: boolean;
    /** Where the track sings (from its Demucs vocal stem); missing = unknown. */
    vocals?: VocalMap | null;
    /** Instrumental stem (Demucs, everything but the vocals; same timeline as file_path), for stem swaps. */
    instrumental_path?: string | null;
}

export interface PlanOptions {
    /** How transitions treat vocals (default 'auto'). */
    vocalMode?: VocalMode;
}

export interface PlannedTrack {
    input: MixTrackInput;
    /** Playback rate (> 1 = faster); the key is preserved by the stretcher. */
    rate: number;
    /** True when the track's tempo was matched to the master tempo. */
    tempoMatched: boolean;
    /** Source region to play, in ms of the original file. */
    srcStartMs: number;
    srcMixOutMs: number;
    srcEndMs: number;
    /** Mix timeline: where srcStartMs is heard. */
    startMs: number;
    /** Mix timeline: where the transition out of this track starts. */
    mixOutMs: number;
    /** Transition into the next track (0 for the last one). */
    transitionBars: number;
    transitionMs: number;
    /** Offset of the bass swap from the start of the transition (on a bar line). */
    swapOffsetMs: number;
    /**
     * The next track's full beat (BEAT cue) lands as the transition ends: this track keeps its
     * bass until that drop and the swap happens on it. Otherwise the swap is half way.
     */
    dropAligned: boolean;
    /** Mix timeline: where this track takes over (the bass swap into it; 0 for the first). */
    takeoverMs: number;
    /** Vocal handling of the transition into the next track. */
    vocal: VocalTransition;
}

export interface MixPlan {
    masterBpm: number;
    barMs: number;
    tracks: PlannedTrack[];
    totalMs: number;
}

/** Stretch range the renderer accepts (±8 % keeps Rubber Band transparent on music). */
export const MAX_STRETCH = 0.08;
export const MIN_TRANSITION_BARS = 4;
export const DEFAULT_TRANSITION_BARS = 16;
export const MAX_TRANSITION_BARS = 32;
/** A track plays at least this many bars on its own between its two transitions. */
export const MIN_SOLO_BARS = 8;
/** The blend only ends on OUTRO (instead of starting there) when the track still plays this long after its own drop. */
export const DROP_SWAP_MIN_BARS = 32;
/** Mix-out points move in phrases of this many bars. */
export const PHRASE_BARS = 8;
/** A vocal clash may move the mix-out by up to this many bars either way (whole phrases). */
export const VOCAL_MOVE_EARLIER_BARS = 32;
export const VOCAL_MOVE_LATER_BARS = 16;
/** Final fade at the end of the last track. */
export const END_FADE_MS = 6000;

const median = (xs: number[]): number => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};

/** bpm, bpm×2 or bpm÷2: whichever is closest (in ratio) to the reference tempo. */
export function foldTempo(bpm: number, ref: number): number {
    let best = bpm;
    for (const c of [bpm / 2, bpm * 2]) if (Math.abs(Math.log(c / ref)) < Math.abs(Math.log(best / ref))) best = c;
    return best;
}

/** One tempo for the whole set: the median of the (half/double-folded) track tempos. */
export function masterTempo(bpms: number[]): number {
    const valid = bpms.filter(b => b > 0);
    if (!valid.length) return 0;
    const ref = median(valid);
    return median(valid.map(b => foldTempo(b, ref)));
}

/** Snap a source position to the nearest bar line of a constant grid. */
export function snapToBar(ms: number, firstDownbeatMs: number, barSrcMs: number): number {
    if (!(barSrcMs > 0)) return ms;
    return firstDownbeatMs + Math.round((ms - firstDownbeatMs) / barSrcMs) * barSrcMs;
}

const floorTo = (x: number, step: number) => Math.floor(x / step) * step;

export function planMix(inputs: MixTrackInput[], opts: PlanOptions = {}): MixPlan {
    const vocalMode: VocalMode = opts.vocalMode ?? 'auto';
    const master = masterTempo(inputs.map(t => t.bpm ?? 0));
    const barMs = master > 0 ? 240_000 / master : 0;

    // 1. Rate and grid per track.
    const pre = inputs.map(t => {
        const bpm = t.bpm && t.bpm > 0 ? foldTempo(t.bpm, master) : 0;
        let rate = bpm > 0 ? master / bpm : 1;
        const tempoMatched = bpm > 0 && Math.abs(rate - 1) <= MAX_STRETCH;
        if (!tempoMatched) rate = 1;
        // A bar of the source, in source ms (the grid's own tempo, not the master's).
        const barSrc = bpm > 0 ? 240_000 / bpm : 0;
        const fd = t.first_downbeat_ms ?? t.mix_in_ms;
        return { t, rate, tempoMatched, barSrc, fd };
    });

    // 2. Transition lengths (bars at the master tempo) and source regions.
    const planned: PlannedTrack[] = [];
    let timeline = 0;
    let prevTransitionMs = 0;
    // Where the next track starts so that its full beat lands as the transition ends.
    let startOverride: number | undefined;
    for (let i = 0; i < pre.length; i++) {
        const { t, rate, tempoMatched, barSrc, fd } = pre[i];
        const next = pre[i + 1];
        const snap = (ms: number) => (tempoMatched || barSrc > 0 ? snapToBar(ms, fd, barSrc) : ms);

        // On a bar line, never before the file starts (a grid can begin before 0:00).
        let srcStart = startOverride ?? snap(t.mix_in_ms);
        if (barSrc > 0) while (srcStart < 0) srcStart += barSrc;
        else srcStart = Math.max(0, srcStart);
        if (srcStart >= t.duration_ms) srcStart = 0;
        startOverride = undefined;

        // The transition into this track lasts prevTransitionMs of mix time; then MIN_SOLO_BARS alone.
        const barSrcOrDefault = barSrc > 0 ? barSrc : 2000;
        const minMixOut = srcStart + prevTransitionMs * rate + MIN_SOLO_BARS * barSrcOrDefault;
        let srcMixOut = snap(t.mix_out_ms);
        if (!(srcMixOut >= minMixOut)) srcMixOut = snap(minMixOut + barSrcOrDefault / 2);
        // A transition out must be over before the track's own fade-out.
        const usableEnd = Math.min(t.duration_ms, t.audible_end_ms && t.audible_end_ms > 0 ? t.audible_end_ms : t.duration_ms);
        // Clamped to the last bar line before the usable end: a mix-out off the grid would
        // shift every later track off the master grid.
        if (srcMixOut > usableEnd) srcMixOut = barSrc > 0 ? fd + Math.floor((usableEnd - fd) / barSrc + 1e-9) * barSrc : usableEnd;

        let bars = 0;
        let transitionMs = 0;
        let dropAligned = false;
        let vocal: VocalTransition = NO_VOCAL_HANDLING;
        if (next) {
            const both = tempoMatched && next.tempoMatched && barMs > 0;
            if (both) {
                const requested = t.transition_ms >= 1000 ? Math.round(t.transition_ms / barMs / 4) * 4 : DEFAULT_TRANSITION_BARS;
                const requestedBars = Math.min(MAX_TRANSITION_BARS, Math.max(MIN_TRANSITION_BARS, requested));
                const beatIn = next.t.beat_in_ms != null && next.barSrc > 0 ? snapToBar(next.t.beat_in_ms, next.fd, next.barSrc) : undefined;
                const introBars = beatIn != null ? Math.floor(beatIn / next.barSrc + 1e-6) : Infinity;
                // Where the next track starts (as the next loop iteration will place it).
                const nextStart = (override: number | undefined) => {
                    const nsnap = (ms: number) => (next.tempoMatched || next.barSrc > 0 ? snapToBar(ms, next.fd, next.barSrc) : ms);
                    let s0 = override ?? nsnap(next.t.mix_in_ms);
                    if (next.barSrc > 0) while (s0 < 0) s0 += next.barSrc;
                    else s0 = Math.max(0, s0);
                    if (s0 >= next.t.duration_ms) s0 = 0;
                    return s0;
                };
                /** Transition layout from a mix-out point and a length cap. */
                const layout = (mixOut0: number, maxBars: number) => {
                    let mo = mixOut0;
                    let b = Math.min(requestedBars, maxBars);
                    // Outgoing: the audio left after the mix-out point. Too little → start the mix
                    // earlier, by whole 8-bar phrases, as long as the track still plays on its own.
                    let tailBars = Math.floor((usableEnd - mo) / rate / barMs);
                    const want = Math.min(b, MIN_TRANSITION_BARS * 4);
                    while (tailBars < want) {
                        const earlier = mo - PHRASE_BARS * barSrc;
                        if (earlier < minMixOut) break;
                        mo = earlier;
                        tailBars = Math.floor((usableEnd - mo) / rate / barMs);
                    }
                    // Incoming: its full beat (BEAT cue) should land as this track leaves, so the
                    // overlap is the intro's last `bars` bars — no longer than the intro the file has.
                    if (introBars >= MIN_TRANSITION_BARS * 2) b = Math.min(b, floorTo(introBars, 4));
                    if (tailBars < b) b = tailBars >= MIN_TRANSITION_BARS ? floorTo(tailBars, 4) : Math.max(1, tailBars);
                    let override: number | undefined;
                    let aligned = false;
                    // A short intro (< 8 bars) can't carry the overlap: the next track then enters at its mix-in.
                    if (beatIn != null && introBars >= MIN_TRANSITION_BARS * 2) {
                        override = beatIn - b * next.barSrc;
                        aligned = b >= MIN_TRANSITION_BARS;
                    }
                    // Drop-aligned: the blend ends on the OUTRO downbeat instead of starting there.
                    // The outgoing track's last full phrase carries the incoming intro, and the drop
                    // lands where the outgoing would wind down (not quiet outro over quiet intro).
                    if (aligned) {
                        const earlier = mo - b * barSrc;
                        if (earlier >= srcStart + prevTransitionMs * rate + DROP_SWAP_MIN_BARS * barSrc) mo = earlier;
                    }
                    const clash = clashBars(t.vocals, mo, barSrc, next.t.vocals, nextStart(override), next.barSrc, b);
                    return { mo, b, override, aligned, clash };
                };

                const base = layout(srcMixOut, requestedBars);
                let best = base;
                // With both instrumental stems the hand-over removes the clash completely: keep the
                // phrase structure (and the full blend) as planned.
                const stemsBoth = (vocalMode === 'auto' || vocalMode === 'swap') && !!t.instrumental_path && !!next.t.instrumental_path;
                if (vocalMode !== 'off' && !stemsBoth && base.clash != null && base.clash > 0) {
                    // Move the mix-out by whole phrases, and/or shorten the blend, onto instrumental bars.
                    const score = (l: typeof base) => (l.clash ?? 0) * 8
                        + Math.abs(l.mo - base.mo) / barSrc / PHRASE_BARS
                        + Math.max(0, base.b - l.b) / 4 * 1.5;
                    const shifts = [0];
                    for (let m = PHRASE_BARS; m <= VOCAL_MOVE_EARLIER_BARS; m += PHRASE_BARS) shifts.push(-m);
                    for (let m = PHRASE_BARS; m <= VOCAL_MOVE_LATER_BARS; m += PHRASE_BARS) shifts.push(m);
                    for (const sh of shifts) {
                        const mo0 = srcMixOut + sh * barSrc;
                        if (mo0 < minMixOut || mo0 > usableEnd - MIN_TRANSITION_BARS * barSrc) continue;
                        for (const cap of [requestedBars, 8, MIN_TRANSITION_BARS]) {
                            if (cap > requestedBars) continue;
                            const l = layout(mo0, cap);
                            if (l.b < MIN_TRANSITION_BARS && base.b >= MIN_TRANSITION_BARS) continue;
                            if (score(l) < score(best) - 1e-9) best = l;
                        }
                    }
                }
                srcMixOut = best.mo;
                bars = best.b;
                transitionMs = bars * barMs;
                startOverride = best.override;
                dropAligned = best.aligned;
                const tech = chooseTechnique(vocalMode, best.clash, bars, !!t.instrumental_path, !!next.t.instrumental_path);
                vocal = {
                    ...tech,
                    known: best.clash != null,
                    clashBarsBefore: base.clash ?? 0,
                    clashBars: best.clash ?? 0,
                    movedBars: Math.round((best.mo - base.mo) / barSrc),
                    shortenedFromBars: best.b < base.b ? base.b : 0,
                };
            } else {
                // Tempos too far apart to beat-match: a short blend instead.
                bars = 0;
                transitionMs = Math.min(4000, Math.max(0, (t.duration_ms - srcMixOut) / rate));
            }
        }

        const swapBars = bars >= 2 ? Math.floor(bars / 2) : 0;
        // Drop-aligned: the one-beat bass hand-over ends exactly on the drop.
        const swapOffsetMs = dropAligned ? transitionMs - barMs / 4 : bars ? swapBars * barMs : transitionMs / 2;
        const startMs = timeline;
        const mixOutMs = startMs + (srcMixOut - srcStart) / rate;
        const srcEnd = next
            ? Math.min(usableEnd, srcMixOut + transitionMs * rate)
            : t.duration_ms;

        planned.push({
            input: t, rate, tempoMatched,
            srcStartMs: srcStart, srcMixOutMs: srcMixOut, srcEndMs: srcEnd,
            startMs, mixOutMs,
            transitionBars: bars, transitionMs, swapOffsetMs, dropAligned,
            takeoverMs: i === 0 ? 0 : planned[i - 1].mixOutMs + planned[i - 1].swapOffsetMs,
            vocal,
        });
        timeline = mixOutMs;
        prevTransitionMs = transitionMs;
    }

    const last = planned[planned.length - 1];
    const totalMs = last ? last.startMs + (last.srcEndMs - last.srcStartMs) / last.rate : 0;
    return { masterBpm: master, barMs, tracks: planned, totalMs };
}
