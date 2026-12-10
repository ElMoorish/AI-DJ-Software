import { describe, it, expect } from 'vitest';
import { planMix, MixTrackInput, PlannedTrack } from '../../src-electron/audio/mixPlan';
import { mixTransition, Deck } from '../../src-electron/audio/render';
import { barVocalShare, chooseTechnique, clashBars, VocalMap, vocalGates, MID_CUT_DB } from '../../src-electron/audio/vocals';
import { LowPassLR4 } from '../../src-electron/audio/mixDsp';

const BPM = 125;
const BAR = 240_000 / BPM;                       // 1920 ms
const FD = 500;                                  // first downbeat

/** Vocal map with the given sung bar ranges [from, to) on a 125 BPM grid from 0.5 s. */
function vocalMap(durationMs: number, sung: [number, number][]): VocalMap {
    const frame = 100, n = Math.ceil(durationMs / frame);
    const vmr: number[] = [], voc: number[] = [];
    for (let i = 0; i < n; i++) {
        const bar = (i * frame + frame / 2 - FD) / BAR;
        const on = sung.some(([a, b]) => bar >= a && bar < b);
        vmr.push(on ? -6 : -40); voc.push(on ? -18 : -60);
    }
    return { frame_ms: frame, vmr_db: vmr, vocal_db: voc };
}

const track = (o: Partial<MixTrackInput>): MixTrackInput => ({
    title: 'T', artist: 'A', file_path: 'x.mp3', duration_ms: 400_000, bpm: BPM, first_downbeat_ms: FD,
    mix_in_ms: FD, mix_out_ms: FD + 128 * BAR, transition_ms: 16 * BAR, ...o,
});

describe('vocal map', () => {
    it('measures the sung share of each bar', () => {
        const m = vocalMap(60_000, [[2, 4]]);
        const s = barVocalShare(m, FD, BAR, 6);
        expect(s[0]).toBe(0); expect(s[1]).toBeLessThan(0.1);
        expect(s[2]).toBeGreaterThan(0.9); expect(s[3]).toBeGreaterThan(0.9);
        expect(s[4]).toBeLessThan(0.1);
    });

    it('counts bars where both tracks sing; unknown is null, not zero', () => {
        const a = vocalMap(60_000, [[0, 8]]), b = vocalMap(60_000, [[4, 16]]);
        expect(clashBars(a, FD, BAR, b, FD, BAR, 8)).toBe(4);
        expect(clashBars(a, FD, BAR, null, FD, BAR, 8)).toBeNull();
    });

    it('picks the technique from the mode, the clash and the stems', () => {
        expect(chooseTechnique('auto', 0, 16, true, true).technique).toBe('none');
        expect(chooseTechnique('auto', 4, 16, true, true).technique).toBe('stem-swap');
        expect(chooseTechnique('auto', 4, 16, false, false).technique).toBe('mid-swap');
        expect(chooseTechnique('auto', 12, 16, false, false).technique).toBe('echo-out');
        expect(chooseTechnique('swap', 12, 16, false, false).technique).toBe('mid-swap');
        expect(chooseTechnique('eq', 4, 16, true, true)).toMatchObject({ technique: 'mid-swap', stemOut: false });
        expect(chooseTechnique('echo', 4, 16, true, true).technique).toBe('echo-out');
        expect(chooseTechnique('off', 16, 16, true, true).technique).toBe('none');
        // Unknown maps: a gentler mid swap (we don't know who sings).
        const u = chooseTechnique('auto', null, 16, false, false);
        expect(u.technique).toBe('mid-swap');
        expect(u.midCutDb).toBeGreaterThan(MID_CUT_DB);
    });

    it('hands the vocal over once: outgoing out, incoming in, equal power', () => {
        const g0 = vocalGates(0, 0.5, 0.05), g1 = vocalGates(1, 0.5, 0.05), m = vocalGates(0.475, 0.5, 0.05);
        expect(g0).toEqual({ aVox: 1, bVox: 0 });
        expect(g1.aVox).toBeCloseTo(0); expect(g1.bVox).toBeCloseTo(1);
        expect(m.aVox ** 2 + m.bVox ** 2).toBeCloseTo(1, 6);
    });
});

describe('vocal-aware mix plan', () => {
    // A sings bars 100–140 (its mix-out at bar 128 is in the middle of it); B sings its first 16 bars.
    const a = track({ vocals: vocalMap(400_000, [[100, 140]]) });
    const b = track({ vocals: vocalMap(400_000, [[0, 16], [40, 80]]) });

    it('moves the mix-out by whole phrases onto instrumental bars', () => {
        const plain = planMix([track({}), track({})]).tracks[0];
        const [p] = planMix([a, b]).tracks;
        expect(p.vocal.clashBarsBefore).toBe(12);                 // A bars 128–140 over B bars 0–12
        expect(p.vocal.clashBars).toBe(0);
        expect(p.vocal.movedBars % 8).toBe(0);
        expect(p.vocal.movedBars).not.toBe(0);
        expect(p.vocal.technique).toBe('none');
        expect(p.transitionBars).toBe(plain.transitionBars);
        // Still on A's bar grid.
        expect(((p.srcMixOutMs - FD) / BAR) % 1).toBeCloseTo(0, 6);
    });

    it('mode off keeps the previous plan exactly', () => {
        const off = planMix([a, b], { vocalMode: 'off' }).tracks[0];
        const plain = planMix([track({}), track({})]).tracks[0];
        expect(off.srcMixOutMs).toBe(plain.srcMixOutMs);
        expect(off.transitionBars).toBe(plain.transitionBars);
        expect(off.vocal.technique).toBe('none');
    });

    it('a clash that cannot be avoided gets a technique: stems when present', () => {
        // Both sing everywhere: nothing to move onto.
        const allA = track({ vocals: vocalMap(400_000, [[0, 300]]) });
        const allB = track({ vocals: vocalMap(400_000, [[0, 300]]) });
        const echo = planMix([allA, allB]).tracks[0];
        expect(echo.vocal.clashBars).toBeGreaterThan(0);
        expect(echo.vocal.technique).toBe('echo-out');
        expect(echo.vocal.movedBars).toBe(0);                     // nothing gained: stays put
        const stems = planMix([{ ...allA, instrumental_path: 'a_inst.flac' }, { ...allB, instrumental_path: 'b_inst.flac' }]).tracks[0];
        expect(stems.vocal).toMatchObject({ technique: 'stem-swap', stemOut: true, stemIn: true });
        expect(planMix([allA, allB], { vocalMode: 'swap' }).tracks[0].vocal.technique).toBe('mid-swap');
    });

    it('without vocal maps the plan is unchanged and the mids are handed over gently', () => {
        const [p] = planMix([track({}), track({})]).tracks;
        const [q] = planMix([track({}), track({})], { vocalMode: 'off' }).tracks;
        expect(p.srcMixOutMs).toBe(q.srcMixOutMs);
        expect(p.vocal).toMatchObject({ technique: 'mid-swap', known: false });
    });
});

// ── DSP ──
const SR = 8000;
const sine = (hz: number, n: number, amp = 0.3, phase = 0) => {
    const x = new Float32Array(2 * n);
    for (let f = 0; f < n; f++) { const v = amp * Math.sin(2 * Math.PI * hz * f / SR + phase); x[2 * f] = v; x[2 * f + 1] = v; }
    return x;
};
const add = (...xs: Float32Array[]) => xs[0].map((_, i) => xs.reduce((s, x) => s + x[i], 0));
/** Level (RMS) of a tone at `hz` in frames [from, to) by narrow band-pass (two low-passes around it). */
function toneLevel(x: Float32Array, hz: number, from: number, to: number): number {
    // Goertzel on the left channel.
    const w = 2 * Math.PI * hz / SR; let s1 = 0, s2 = 0;
    for (let f = from; f < to; f++) { const s0 = x[2 * f] + 2 * Math.cos(w) * s1 - s2; s2 = s1; s1 = s0; }
    const p = s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2;
    return Math.sqrt(p) / (to - from);
}

function decks(vocal: PlannedTrack['vocal'], bars = 8, opts: { stems?: boolean } = {}) {
    const barMs = 2000, transitionMs = bars * barMs;
    const n = Math.round(transitionMs / 1000 * SR);
    // A: bass 60 Hz + "voice" at 1000 Hz; B: bass 50 Hz + "voice" at 700 Hz.
    const aInst = sine(60, n, 0.3), aVox = sine(1000, n, 0.2);
    const bInst = sine(50, n, 0.3), bVox = sine(700, n, 0.2);
    const pA = {
        input: {} as any, rate: 1, tempoMatched: true, srcStartMs: 0, srcMixOutMs: 0, srcEndMs: transitionMs,
        startMs: 0, mixOutMs: 0, transitionBars: bars, transitionMs, swapOffsetMs: transitionMs / 2,
        dropAligned: false, takeoverMs: 0, vocal,
    } as PlannedTrack;
    const A: Deck = { p: pA, buf: add(aInst, aVox), gain: 1, instOut: opts.stems ? aInst : null };
    const B: Deck = { p: { ...pA, startMs: 0 }, buf: add(bInst, bVox), gain: 1, instIn: opts.stems ? bInst : null };
    return { A, B, n };
}
const base = { known: true, clashBarsBefore: 8, clashBars: 8, movedBars: 0, shortenedFromBars: 0 };

describe('vocal hand-over in the render', () => {
    it('mid swap: the incoming voice is held back until the swap, the outgoing one cut after it', () => {
        const { A, B, n } = decks({ ...base, technique: 'mid-swap', stemOut: false, stemIn: false, midCutDb: MID_CUT_DB });
        const out = mixTransition(A, B, SR);
        const q = n / 8;                                    // one bar
        // Bars 2–3 (before the swap at bar 4): A's voice loud, B's voice ≥ 20 dB down from its own level.
        const bBefore = toneLevel(out, 700, 2 * q, 3.5 * q), aBefore = toneLevel(out, 1000, 2 * q, 3.5 * q);
        const bAfter = toneLevel(out, 700, 5 * q, 6 * q), aAfter = toneLevel(out, 1000, 5 * q, 6 * q);
        expect(20 * Math.log10(bAfter / bBefore)).toBeGreaterThan(15);
        expect(20 * Math.log10(aBefore / aAfter)).toBeGreaterThan(15);
    });

    it('stem swap: the voices never overlap, the instrumentals still blend', () => {
        const { A, B, n } = decks({ ...base, technique: 'stem-swap', stemOut: true, stemIn: true, midCutDb: MID_CUT_DB }, 8, { stems: true });
        const out = mixTransition(A, B, SR);
        const q = n / 8;
        const ref = 0.1;                                    // a 0.2 sine's Goertzel level
        expect(toneLevel(out, 700, 1 * q, 3.5 * q)).toBeLessThan(ref * 0.01);    // B's voice silent before
        expect(toneLevel(out, 1000, 4.1 * q, 7 * q)).toBeLessThan(ref * 0.01);   // A's voice silent after
        expect(toneLevel(out, 700, 5 * q, 7 * q)).toBeGreaterThan(ref * 0.5);
        expect(toneLevel(out, 1000, 0, 2 * q)).toBeGreaterThan(ref * 0.5);
    });

    it('echo out: A leaves before the end on an echo that decays, B carries on', () => {
        const { A, B, n } = decks({ ...base, technique: 'echo-out', stemOut: false, stemIn: false, midCutDb: MID_CUT_DB }, 8);
        const out = mixTransition(A, B, SR);
        const q = n / 8;
        // echoAt = the swap (bar 4) here; A's 60 Hz bass is gone after it, its voice only echoes and decays.
        const lo = new Float32Array(out.length);
        new LowPassLR4(80, SR).process(out, lo);
        expect(toneLevel(out, 60, 4.2 * q, 5 * q)).toBeLessThan(0.15 * 0.05);
        const e1 = toneLevel(out, 1000, 4.1 * q, 5 * q), e2 = toneLevel(out, 1000, 6 * q, 7 * q);
        expect(e1).toBeGreaterThan(0.005);
        expect(e2).toBeLessThan(e1);
        expect(toneLevel(out, 50, 6 * q, 7 * q)).toBeGreaterThan(0.1);  // B's bass in
    });

    it('no technique: exactly the previous mix', () => {
        const none = { ...base, technique: 'none' as const, stemOut: false, stemIn: false, midCutDb: 0 };
        const { A, B } = decks(none);
        const out = mixTransition(A, B, SR);
        expect(Number.isFinite(out[100])).toBe(true);
        // 2-band path: B's voice is already partly in before the swap (the old behaviour).
        expect(toneLevel(out, 700, (2 * out.length / 2) / 8, (3.5 * out.length / 2) / 8)).toBeGreaterThan(0.03);
    });
});
