/**
 * Vocal awareness for transitions (pure, testable).
 *
 * A track's vocal map comes from its Demucs vocal stem (ml-sidecar/vocals.py): per frame, how
 * loud the vocal stem is against the whole mix. From that the planner knows, bar by bar,
 * where each track sings, so two lead vocals are never laid on top of each other:
 *
 *  1. placement: the mix-out moves by whole phrases (and the blend may shorten) so the
 *     overlap falls on instrumental bars;
 *  2. what is left is handled at the vocal hand-over (on the bass swap, a bar line):
 *     - stem swap: the outgoing vocal stem is cut there, the incoming one held back until then;
 *     - mid swap: without stems, the vocal range (160 Hz–3.5 kHz) is handed over instead;
 *     - echo out: the outgoing track leaves on a tempo-synced echo, two bars before the drop.
 */

/** Vocal map of one track, on the source file's own timeline. */
export interface VocalMap {
    /** Frame length in ms. */
    frame_ms: number;
    /** Vocal-stem level minus mix level per frame, in dB (≤ −60: no vocal). */
    vmr_db: number[];
    /** Vocal-stem level per frame in dBFS. */
    vocal_db: number[];
}

/** How transitions treat vocals. */
export type VocalMode =
    /** Place the overlap on instrumental bars, then the best technique available (default). */
    | 'auto'
    /** Like auto, but always hand vocals over (stems when present, else mid swap), never echo. */
    | 'swap'
    /** Never use stems: vocal range handed over by EQ only. */
    | 'eq'
    /** Echo the outgoing track out wherever the vocals would clash. */
    | 'echo'
    /** Previous behaviour: no vocal handling at all. */
    | 'off';

export const VOCAL_MODES: VocalMode[] = ['auto', 'swap', 'eq', 'echo', 'off'];

export type VocalTechnique = 'none' | 'stem-swap' | 'mid-swap' | 'echo-out';

/** A frame is sung when the vocal stem is within this many dB of the whole mix… */
export const VOCAL_VMR_DB = -15;
/** …and the vocal stem is above this level (Demucs bleed in quiet parts stays out). */
export const VOCAL_FLOOR_DB = -42;
/** A bar is a vocal bar when at least this share of it is sung. */
export const VOCAL_BAR_SHARE = 0.25;
/** Mid cut for the track that must not sing yet / any more, when both maps say they clash. */
export const MID_CUT_DB = -24;
/** Gentler mid cut when a vocal map is missing (we don't know, so don't hollow out the mix). */
export const MID_CUT_UNKNOWN_DB = -12;
/** Upper edge of the vocal (mid) band; the lower edge is the bass crossover. */
export const MID_HIGH_HZ = 3500;

/** Is this frame sung? */
export function frameIsVocal(map: VocalMap, i: number): boolean {
    return (map.vmr_db[i] ?? -99) >= VOCAL_VMR_DB && (map.vocal_db[i] ?? -99) >= VOCAL_FLOOR_DB;
}

/** Share (0–1) of each of `n` bars that is sung, bars starting at `fromMs` (source ms), each `barMs` long. */
export function barVocalShare(map: VocalMap, fromMs: number, barMs: number, n: number): number[] {
    const out: number[] = [];
    const fm = map.frame_ms > 0 ? map.frame_ms : 100;
    for (let k = 0; k < n; k++) {
        const a = Math.max(0, Math.floor((fromMs + k * barMs) / fm));
        const b = Math.min(map.vmr_db.length, Math.ceil((fromMs + (k + 1) * barMs) / fm));
        let sung = 0, total = 0;
        for (let i = a; i < b; i++) { total++; if (frameIsVocal(map, i)) sung++; }
        out.push(total ? sung / total : 0);
    }
    return out;
}

export const isVocalBar = (share: number) => share >= VOCAL_BAR_SHARE;

/**
 * Bars of an overlap in which both tracks sing. `aFrom` / `bFrom` are where the overlap starts in
 * each source (ms), `aBar` / `bBar` one bar of each source (ms), `bars` its length.
 * Null when either map is missing (unknown, not "no clash").
 */
export function clashBars(a: VocalMap | null | undefined, aFrom: number, aBar: number,
    b: VocalMap | null | undefined, bFrom: number, bBar: number, bars: number): number | null {
    if (!a || !b || bars <= 0) return null;
    const sa = barVocalShare(a, aFrom, aBar, bars);
    const sb = barVocalShare(b, bFrom, bBar, bars);
    let n = 0;
    for (let k = 0; k < bars; k++) if (isVocalBar(sa[k]) && isVocalBar(sb[k])) n++;
    return n;
}

/** Vocal handling chosen for one transition (reported and used by the renderer). */
export interface VocalTransition {
    technique: VocalTechnique;
    /** Both vocal maps were known. */
    known: boolean;
    /** Bars where both tracks sing in the overlap: as first planned, and as rendered. */
    clashBarsBefore: number;
    clashBars: number;
    /** The mix-out moved by this many bars of the outgoing track (negative = earlier). */
    movedBars: number;
    /** The blend was shortened from this many bars (0 = not shortened). */
    shortenedFromBars: number;
    /** Use the outgoing / incoming vocal stems in the render. */
    stemOut: boolean;
    stemIn: boolean;
    /** Mid-band cut (dB) for the side that must not sing (without its stem). */
    midCutDb: number;
}

export const NO_VOCAL_HANDLING: VocalTransition = {
    technique: 'none', known: false, clashBarsBefore: 0, clashBars: 0, movedBars: 0, shortenedFromBars: 0,
    stemOut: false, stemIn: false, midCutDb: 0,
};

/**
 * Technique for a transition once its placement is fixed.
 * `clash` is null when a vocal map is missing; `stemA` / `stemB` say whether vocal stems exist.
 */
export function chooseTechnique(mode: VocalMode, clash: number | null, bars: number, stemA: boolean, stemB: boolean): Pick<VocalTransition, 'technique' | 'stemOut' | 'stemIn' | 'midCutDb'> {
    const none = { technique: 'none' as const, stemOut: false, stemIn: false, midCutDb: 0 };
    if (mode === 'off' || bars <= 0) return none;
    if (clash === 0) return none;                                   // known, and nobody sings over anybody
    const known = clash != null;
    const midCutDb = known ? MID_CUT_DB : MID_CUT_UNKNOWN_DB;
    if (mode === 'echo' && known) return { technique: 'echo-out', stemOut: false, stemIn: false, midCutDb };
    const useStems = mode !== 'eq';
    const stemOut = useStems && stemA, stemIn = useStems && stemB;
    if (stemOut || stemIn) return { technique: 'stem-swap', stemOut, stemIn, midCutDb };
    // Auto, without stems: when the clash fills most of the blend, an EQ swap still leaves two
    // voices audible through the high band, so the outgoing track echoes out instead.
    if (mode === 'auto' && known && clash! >= Math.max(2, bars / 2)) return { technique: 'echo-out', stemOut: false, stemIn: false, midCutDb };
    return { technique: 'mid-swap', stemOut: false, stemIn: false, midCutDb };
}

/**
 * Gain envelopes of the vocal hand-over at position u ∈ [0, 1] of a transition.
 * `vswap` is the hand-over point (u), `ramp` its length (u). Before it the outgoing track keeps its
 * vocal (gate 1) and the incoming one is held back (0); after it the other way round.
 */
export function vocalGates(u: number, vswap: number, ramp: number): { aVox: number; bVox: number } {
    const r = ramp > 0 ? Math.min(1, Math.max(0, (u - (vswap - ramp)) / ramp)) : (u >= vswap ? 1 : 0);
    return { aVox: Math.cos(r * Math.PI / 2), bVox: Math.sin(r * Math.PI / 2) };
}

/** Linear gain of a dB value. */
export const dbToGain = (db: number) => 10 ** (db / 20);
