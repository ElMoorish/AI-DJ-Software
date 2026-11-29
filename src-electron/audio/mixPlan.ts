/**
 * Mix planning for the offline renderer: one master tempo for the set, every
 * track time-stretched to it (key kept), mix points snapped to each track's
 * downbeat grid, and transitions sized in whole bars.
 *
 * Pure functions only — no FFmpeg, no I/O — so the timeline can be tested and
 * the cue sheet can follow exactly what the renderer plays.
 */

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

export function planMix(inputs: MixTrackInput[]): MixPlan {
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
        if (next) {
            const both = tempoMatched && next.tempoMatched && barMs > 0;
            if (both) {
                const requested = t.transition_ms >= 1000 ? Math.round(t.transition_ms / barMs / 4) * 4 : DEFAULT_TRANSITION_BARS;
                bars = Math.min(MAX_TRANSITION_BARS, Math.max(MIN_TRANSITION_BARS, requested));
                // Outgoing: the audio left after the mix-out point. Too little → start the mix
                // earlier, by whole 8-bar phrases, as long as the track still plays on its own.
                let tailBars = Math.floor((usableEnd - srcMixOut) / rate / barMs);
                const want = Math.min(bars, MIN_TRANSITION_BARS * 4);
                while (tailBars < want) {
                    const earlier = srcMixOut - PHRASE_BARS * barSrc;
                    if (earlier < minMixOut) break;
                    srcMixOut = earlier;
                    tailBars = Math.floor((usableEnd - srcMixOut) / rate / barMs);
                }
                // Incoming: its full beat (BEAT cue) should land as this track leaves, so the
                // overlap is the intro's last `bars` bars — no longer than the intro the file has.
                const beatIn = next.t.beat_in_ms != null && next.barSrc > 0 ? snapToBar(next.t.beat_in_ms, next.fd, next.barSrc) : undefined;
                const introBars = beatIn != null ? Math.floor(beatIn / next.barSrc + 1e-6) : Infinity;
                if (introBars >= MIN_TRANSITION_BARS * 2) bars = Math.min(bars, floorTo(introBars, 4));
                if (tailBars < bars) bars = tailBars >= MIN_TRANSITION_BARS ? floorTo(tailBars, 4) : Math.max(1, tailBars);
                transitionMs = bars * barMs;
                // A short intro (< 8 bars) can't carry the overlap: the next track then enters at its mix-in.
                if (beatIn != null && introBars >= MIN_TRANSITION_BARS * 2) {
                    startOverride = beatIn - bars * next.barSrc;
                    dropAligned = bars >= MIN_TRANSITION_BARS;
                }
                // Drop-aligned: the blend ends on the OUTRO downbeat instead of starting there.
                // The outgoing track's last full phrase carries the incoming intro, and the drop
                // lands where the outgoing would wind down (not quiet outro over quiet intro).
                if (dropAligned) {
                    const earlier = srcMixOut - bars * barSrc;
                    if (earlier >= srcStart + prevTransitionMs * rate + DROP_SWAP_MIN_BARS * barSrc) srcMixOut = earlier;
                }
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
        });
        timeline = mixOutMs;
        prevTransitionMs = transitionMs;
    }

    const last = planned[planned.length - 1];
    const totalMs = last ? last.startMs + (last.srcEndMs - last.srcStartMs) / last.rate : 0;
    return { masterBpm: master, barMs, tracks: planned, totalMs };
}
