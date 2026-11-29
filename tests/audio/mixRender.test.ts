import { describe, it, expect } from 'vitest';
import { foldTempo, masterTempo, planMix, snapToBar, MixTrackInput } from '../../src-electron/audio/mixPlan';
import { LowPassLR4, transitionGains, loudnessGain, kickEnvelope, refineKickGrid } from '../../src-electron/audio/mixDsp';
import { buildCueSheet } from '../../src-electron/playlist/exporter';
import { leadingSilenceFrames } from '../../src-electron/audio/render';

const track = (o: Partial<MixTrackInput>): MixTrackInput => ({
    title: 'T', artist: 'A', file_path: 'x.mp3', duration_ms: 300_000, bpm: 125, first_downbeat_ms: 500,
    mix_in_ms: 500, mix_out_ms: 240_500, transition_ms: 30_000, ...o,
});

describe('mix plan', () => {
    it('one master tempo: median of half/double-folded tempos', () => {
        expect(foldTempo(64, 128)).toBe(128);
        expect(foldTempo(250, 125)).toBe(125);
        expect(masterTempo([124, 126, 128, 63])).toBe(126);
    });

    it('snaps mix points to bar lines of the track grid', () => {
        // 120 BPM → 2 s bars from 0.5 s.
        expect(snapToBar(10_400, 500, 2000)).toBe(10_500);
        expect(snapToBar(11_400, 500, 2000)).toBe(10_500);
    });

    it('stretches every track to the master tempo and chains the timeline', () => {
        const plan = planMix([track({ bpm: 124 }), track({ bpm: 126, beat_in_ms: 500 + 16 * 240_000 / 126 }), track({ bpm: 125 })]);
        expect(plan.masterBpm).toBe(125);
        const [a, b, c] = plan.tracks;
        expect(a.rate).toBeCloseTo(125 / 124, 6);
        expect(b.rate).toBeCloseTo(125 / 126, 6);
        // B enters exactly where A's transition starts; C where B's does.
        expect(b.startMs).toBeCloseTo(a.mixOutMs, 6);
        expect(c.startMs).toBeCloseTo(b.mixOutMs, 6);
        // Transitions in whole bars at the master tempo; A→B limited to B's 16-bar intro.
        expect(a.transitionBars).toBe(16);
        expect(a.transitionMs).toBeCloseTo(16 * plan.barMs, 6);
        // B's BEAT lands at the end → drop-aligned swap; C has no BEAT cue → half way, on a bar line.
        expect(a.dropAligned).toBe(true);
        expect(b.dropAligned).toBe(false);
        expect(b.swapOffsetMs).toBeCloseTo(8 * plan.barMs, 6);
        expect(c.takeoverMs).toBeCloseTo(b.mixOutMs + 8 * plan.barMs, 6);
        // Source region of A covers the whole transition.
        expect(a.srcEndMs).toBeCloseTo(a.srcMixOutMs + a.transitionMs * a.rate, 6);
        expect(c.transitionBars).toBe(0);
        expect(c.srcEndMs).toBe(300_000);
    });

    it('the incoming track starts so its full beat lands as the transition ends', () => {
        const bar = 240_000 / 125;
        const plan = planMix([track({}), track({ mix_in_ms: 500, beat_in_ms: 500 + 40 * bar })]);
        const [a, b] = plan.tracks;
        expect(a.transitionBars).toBe(16);
        expect(b.srcStartMs).toBeCloseTo(500 + 24 * bar, 6);                    // 16 bars before BEAT
        expect(b.startMs + (500 + 40 * bar - b.srcStartMs) / b.rate).toBeCloseTo(a.mixOutMs + a.transitionMs, 6);
        // the bass swap ends on the drop
        expect(a.dropAligned).toBe(true);
        expect(a.swapOffsetMs + plan.barMs / 4).toBeCloseTo(a.transitionMs, 6);
        expect(b.takeoverMs).toBeCloseTo(a.mixOutMs + a.transitionMs - plan.barMs / 4, 6);
        // the blend ends on A's OUTRO downbeat (bar 125): A's last full phrase carries B's intro
        expect(a.srcMixOutMs).toBeCloseTo(500 + 109 * bar, 6);
        expect(a.srcEndMs).toBeCloseTo(240_500, 6);
        // ...but not when that would leave the track under 32 bars after its own drop
        const shortPlan = planMix([track({}), track({ mix_in_ms: 500, beat_in_ms: 500 + 40 * bar, mix_out_ms: 500 + 80 * bar }), track({ beat_in_ms: 500 + 40 * bar })]);
        expect(shortPlan.tracks[1].srcMixOutMs).toBeCloseTo(500 + 80 * bar, 6);   // drop at 40, OUTRO at 80: starts on OUTRO
        // a 6-bar intro is too short to carry the overlap: enter at the mix-in instead
        const short = planMix([track({}), track({ mix_in_ms: 500, beat_in_ms: 500 + 6 * bar })]).tracks[1];
        expect(short.srcStartMs).toBeCloseTo(500, 6);
    });

    it('a grid that begins before 0:00 still starts the track on a bar line', () => {
        const bar = 240_000 / 125;
        const b = planMix([track({}), track({ first_downbeat_ms: -150, mix_in_ms: 40 })]).tracks[1];
        expect(b.srcStartMs).toBeCloseTo(-150 + bar, 6);
    });

    it('mix-out on the grid; never too early to play the track on its own', () => {
        const plan = planMix([track({ mix_out_ms: 241_000 }), track({ mix_out_ms: 20_000 }), track({})]);
        const bar = 240_000 / 125;
        expect(((plan.tracks[0].srcMixOutMs - 500) / bar) % 1).toBeCloseTo(0, 6);
        const b = plan.tracks[1];
        expect(b.srcMixOutMs - b.srcStartMs).toBeGreaterThanOrEqual(plan.tracks[0].transitionMs * b.rate + 8 * bar - 1e-6);
    });

    it('a short tail moves the mix-out back by phrases; if it cannot, the transition shortens', () => {
        const bar = 1920;
        const early = planMix([track({ mix_out_ms: 500 + 150 * bar }), track({})]);    // 150 bars in, ~6 bars left
        expect(early.tracks[0].transitionBars).toBe(16);
        expect(early.tracks[0].srcMixOutMs).toBeCloseTo(500 + 134 * bar, 6);         // two phrases earlier
        const short = planMix([track({ duration_ms: 500 + 14 * bar, mix_out_ms: 500 + 8 * bar }), track({})]);
        expect(short.tracks[0].transitionBars).toBe(4);
    });

    it('the transition out is over before the track fades out', () => {
        const bar = 240_000 / 125;
        // OUTRO at bar 140 leaves 15 bars of file, but the audio fades from bar 146 on.
        const plan = planMix([track({ mix_out_ms: 500 + 140 * bar, duration_ms: 500 + 155 * bar, audible_end_ms: 500 + 146 * bar }), track({})]);
        const a = plan.tracks[0];
        expect(a.srcEndMs).toBeLessThanOrEqual(500 + 146 * bar + 1e-6);
        expect(a.transitionBars).toBe(16);                       // moved back by phrases to fit
        expect(a.srcMixOutMs).toBeCloseTo(500 + 124 * bar, 6);
    });

    it('an OUTRO after the usable end is clamped to a bar line, keeping later tracks on the grid', () => {
        const bar = 240_000 / 125;
        const plan = planMix([track({ mix_out_ms: 500 + 150 * bar, duration_ms: 500 + 160 * bar, audible_end_ms: 500 + 145.6 * bar }), track({}), track({})]);
        const a = plan.tracks[0];
        expect(((a.srcMixOutMs - 500) / bar) % 1).toBeCloseTo(0, 9);
        expect(a.srcMixOutMs).toBeLessThanOrEqual(500 + 145.6 * bar);
        const beat = plan.barMs / 4;
        for (const t of plan.tracks) expect(((t.startMs / beat) % 1 + 1) % 1).toBeCloseTo(0, 6);   // every start on the master grid
    });

    it('tempos too far apart get a short blend', () => {
        const far = planMix([track({ bpm: 125 }), track({ bpm: 125 }), track({ bpm: 100 })]);
        expect(far.tracks[2].tempoMatched).toBe(false);
        expect(far.tracks[2].rate).toBe(1);
        expect(far.tracks[1].transitionBars).toBe(0);
        expect(far.tracks[1].transitionMs).toBeLessThanOrEqual(4000);
    });
});

describe('mix DSP', () => {
    it('low band + rest reconstructs the signal exactly', () => {
        const x = new Float32Array(8820).map((_, i) => Math.sin(i * 0.01) + 0.3 * Math.sin(i * 0.9));
        const lo = new Float32Array(x.length);
        new LowPassLR4(160, 44100).process(x, lo);
        let maxErr = 0;
        for (let i = 0; i < x.length; i++) maxErr = Math.max(maxErr, Math.abs(lo[i] + (x[i] - lo[i]) - x[i]));
        expect(maxErr).toBeLessThan(1e-6);
        // and the 3.1 kHz part (i·0.9 rad) is gone from the low band after settling
        const tail = lo.subarray(4000);
        expect(Math.max(...Array.from(tail, Math.abs))).toBeLessThan(1.05);
    });

    it('transition gains: starts all-A, ends all-B, one bass owner at a time', () => {
        const g0 = transitionGains(0, 0.5, 1 / 64), g1 = transitionGains(1, 0.5, 1 / 64);
        expect([g0.aLow, g0.aHigh, g0.bLow, g0.bHigh]).toEqual([1, 1, 0, 0]);
        expect(g1.aLow).toBeCloseTo(0); expect(g1.aHigh).toBeCloseTo(0); expect(g1.bLow).toBe(1); expect(g1.bHigh).toBe(1);
        expect(transitionGains(0.49, 0.5, 1 / 64).bLow).toBe(0);
        expect(transitionGains(0.6, 0.5, 1 / 64).aLow).toBeCloseTo(0);
        // the hand-over itself is equal-power
        const m = transitionGains(0.5 + 1 / 128, 0.5, 1 / 64);
        expect(m.aLow ** 2 + m.bLow ** 2).toBeCloseTo(1, 6);
        // late outgoing fade (drop-aligned)
        expect(transitionGains(0.8, 0.98, 0.02, 0.875).aHigh).toBe(1);
        expect(transitionGains(0.9375, 0.98, 0.02, 0.875).aHigh).toBeCloseTo(Math.SQRT1_2, 6);
        const ep = transitionGains(0.3, -1, 0);
        expect(ep.aLow ** 2 + ep.bLow ** 2).toBeCloseTo(1, 6);
    });

    it('loudness gain is bounded', () => {
        expect(loudnessGain(0.1, 0.2)).toBeCloseTo(2, 6);
        expect(loudnessGain(0.001, 1)).toBeCloseTo(10 ** (9 / 20), 6);
        expect(loudnessGain(0, 1)).toBe(1);
    });

    it('grid lock: recovers a slightly wrong tempo and where the kick sits', () => {
        const sr = 22050, bpm = 126, secs = 90, x = new Float32Array(sr * secs * 2);
        for (let t = 0.03; t < secs; t += 60 / bpm) {          // kick 30 ms after each grid beat
            const s0 = Math.round(t * sr);
            for (let k = 0; k < 3000 && s0 + k < sr * secs; k++) {
                const v = Math.sin(2 * Math.PI * 50 * k / sr) * Math.exp(-k / 900);
                x[2 * (s0 + k)] = v; x[2 * (s0 + k) + 1] = v;
            }
        }
        const { env, frameMs } = kickEnvelope(x, sr);
        const g = refineKickGrid(env, frameMs, 126.35);
        expect(Math.abs(g.bpm - 126)).toBeLessThan(0.01);
        expect(g.sharpness).toBeGreaterThan(g.gridSharpness * 1.05);
        // the envelope peaks a few ms into the kick's rise
        expect(g.phaseMs).toBeGreaterThan(30);
        expect(g.phaseMs).toBeLessThan(45);
    });

    it('skips more than 250 ms of leading silence, keeping 5 ms before the first sound', () => {
        const sr = 1000, x = new Float32Array(2 * 3000);
        for (let f = 1200; f < 3000; f++) { x[2 * f] = 0.5; x[2 * f + 1] = 0.5; }
        expect(leadingSilenceFrames(x, sr)).toBe(1195);
        const short = new Float32Array(2 * 3000); for (let f = 200; f < 3000; f++) short[2 * f] = 0.5;
        expect(leadingSilenceFrames(short, sr)).toBe(0);
        expect(leadingSilenceFrames(new Float32Array(2000), sr)).toBe(0);    // all silent: nothing skipped
    });

    it('cue sheet can use the renderer\'s exact positions', () => {
        const cue = buildCueSheet('S', 'AI DJ', 'C:\\m\\set.mp3', [{ title: 'a', artist: 'x' }, { title: 'b', artist: 'y' }], [0, 61_000]);
        expect(cue).toContain('INDEX 01 00:00:00');
        expect(cue).toContain('INDEX 01 01:01:00');
    });
});
