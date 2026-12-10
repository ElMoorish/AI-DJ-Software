import { describe, it, expect } from 'vitest';
import { AudioEngine, VOCAL_DIP_DB } from '../../src/audio/webAudioEngine';
import { DECLICK_SEC } from '../../src/audio/params';
import { BeatGrid, beatInBar, blendGains, ctxAtPos } from '../../src/audio/sync';
import { FakeAudioBuffer, FakeAudioContext, FakeGain, ParamEvent } from './fakeAudio';

const PREROLL = 0.015;

function grid(bpm: number, bars: number, firstDownbeatMs = 0, actualBpm = bpm): BeatGrid {
  const beat = 60000 / actualBpm;
  const beats = Array.from({ length: bars * 4 }, (_, i) => firstDownbeatMs + i * beat);
  return { bpm, beats_ms: beats, downbeats_ms: beats.filter((_, i) => i % 4 === 0) };
}

function setup() {
  const ctx = new FakeAudioContext();
  const engine = new AudioEngine({ createContext: () => ctx as unknown as AudioContext, ipc: { invoke: async () => ({}) }, now: () => 0 });
  return { ctx, engine };
}

function load(engine: AudioEngine, deck: 'A' | 'B', g: BeatGrid, sec = 215) {
  engine.loadBuffer(deck, { track_id: deck, title: deck, artist: '', bpm: g.bpm }, new FakeAudioBuffer(44100, sec) as unknown as AudioBuffer);
  engine.setBeatGrid(deck, g);
}

const anchorOf = (engine: AudioEngine, deck: 'A' | 'B') => (engine as any).decks[deck].anchor;
const xfadeOf = (engine: AudioEngine, deck: 'A' | 'B') => (engine as any).decks[deck].xfade as FakeGain;
const autoLowOf = (engine: AudioEngine, deck: 'A' | 'B') => (engine as any).decks[deck].autoLow;

describe('beat-quantised hot-cue jumps', () => {
  it('a jump while playing lands on the next beat, and the playhead runs on until then', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(120, 100));
    await engine.play('A');
    ctx.currentTime = 1.13;
    const when = await engine.jumpTo('A', 30_000);
    expect(when).toBeCloseTo(1.5, 9);                        // next beat (120 BPM → every 0.5 s)
    const [old, fresh] = ctx.sources;
    // Starts 15 ms early (pre-roll keeps the attack) and reaches 30 s exactly on the beat.
    expect(fresh.startedAt!.when).toBeCloseTo(1.5 - PREROLL, 9);
    expect(fresh.startedAt!.offset).toBeCloseTo(30 - PREROLL, 9);
    expect(fresh.startedAt!.offset + (1.5 - fresh.startedAt!.when) * 1).toBeCloseTo(30, 9);
    expect(old.stoppedAt).toBeCloseTo(1.5 - PREROLL + DECLICK_SEC + 0.001, 9);
    ctx.currentTime = 1.3;
    expect(engine.getPositionMs('A')).toBeCloseTo(1300, 6);  // still the old position
    ctx.currentTime = 1.6;
    expect(engine.getPositionMs('A')).toBeCloseTo(30_100, 6);
  });

  it('pre-roll never reaches before the start of the track', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(120, 100));
    await engine.play('A');
    ctx.currentTime = 1.13;
    await engine.jumpTo('A', 5);                              // 5 ms into the track
    expect(ctx.sources.at(-1)!.startedAt!.offset).toBe(0);
  });

  it('quantize off jumps immediately; a synced deck waits for the next bar', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(120, 100));
    load(engine, 'B', grid(120, 100));
    await engine.play('A');
    ctx.currentTime = 1.13;
    expect(await engine.jumpTo('A', 30_000, { quantize: 'off' })).toBeCloseTo(1.13, 9);
    ctx.currentTime = 2.0;
    await engine.play('B');
    engine.setSync('B', true);
    ctx.currentTime = 5.3;
    const when = await engine.jumpTo('B', 40_000);
    const bAnchorBefore = (engine as any).decks.B.prev.anchor;
    // Next downbeat of B after its position at 5.32 s.
    const pos = bAnchorBefore.positionSec + (when - bAnchorBefore.contextTime) * bAnchorBefore.rate;
    expect(Math.abs(pos / 2 - Math.round(pos / 2))).toBeLessThan(1e-6);   // bars are 2 s at 120 BPM
  });
});

describe('reloading a track', () => {
  it('keeps the beat grid when the same track is loaded again, drops it for a new one', async () => {
    const ctx = new FakeAudioContext();
    const engine = new AudioEngine({
      createContext: () => ctx as unknown as AudioContext,
      ipc: { invoke: async (ch: string, arg: any) => ch === 'mixer:load-track' ? { track: { track_id: arg.trackId, title: arg.trackId, artist: '' } } : new Uint8Array([1, 2, 3]) },
    });
    await engine.loadTrack('A', 't1');
    engine.setBeatGrid('A', grid(120, 40));
    await engine.loadTrack('A', 't1');
    expect(engine.getDeck('A').has_grid).toBe(true);
    await engine.loadTrack('A', 't2');
    expect(engine.getDeck('A').has_grid).toBe(false);
  });
});

describe('SYNC', () => {
  it('matches tempo and starts the paused deck on the master\'s next beat, same beat in the bar', async () => {
    const { ctx, engine } = setup();
    const gA = grid(124, 110, 990);
    const gB = grid(128, 112, 1810);
    load(engine, 'A', gA);
    load(engine, 'B', gB);
    await engine.play('A');
    ctx.currentTime = 7.77;
    expect(engine.setSync('B', true)).toBe(true);
    expect(engine.getDeck('B').playback_rate).toBeCloseTo(124 / 128, 12);
    engine.seek('B', 33_000);
    await engine.play('B');
    const src = ctx.sources.at(-1)!;
    const rateB = engine.getDeck('B').playback_rate;
    const tStart = src.startedAt!.when + PREROLL / rateB;     // when B's beat sounds
    const beatOffset = src.startedAt!.offset + PREROLL;
    const aPosMs = (anchorOf(engine, 'A').positionSec + (tStart - anchorOf(engine, 'A').contextTime)) * 1000;
    expect(Math.abs((aPosMs - 990) / (60000 / 124) - Math.round((aPosMs - 990) / (60000 / 124)))).toBeLessThan(1e-6); // on an A beat
    expect(Math.round(beatInBar(gB, beatOffset * 1000)) % 4).toBe(Math.round(beatInBar(gA, aPosMs)) % 4);
    ctx.currentTime = tStart + 3;
    expect(Math.abs(engine.phaseErrorBeats('B')!)).toBeLessThan(1e-6);
  });

  it('snaps a playing, out-of-phase deck into phase with a scheduled jump', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(124, 110, 990));
    load(engine, 'B', grid(128, 112, 1810));
    await engine.play('A');
    engine.seek('B', 20_123);                                // deliberately off-beat
    await engine.play('B');
    ctx.currentTime = 4.0;
    engine.setSync('B', true);
    const jumpAt = ctx.sources.at(-1)!.startedAt!.when;
    ctx.currentTime = jumpAt + 0.5;
    expect(Math.abs(engine.phaseErrorBeats('B')!)).toBeLessThan(1e-6);
  });

  it('the phase-lock loop holds a drifting deck within 2 ms, settling under 0.5 ms', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(124, 110, 990));
    // B's grid says 128 BPM but its real beats run 0.23 % faster: uncorrected,
    // it drifts ~45 ms in 20 s.
    load(engine, 'B', grid(128, 112, 1810, 128.3));
    await engine.play('A');
    engine.setSync('B', true);
    await engine.play('B');
    const start = ctx.sources.at(-1)!.startedAt!.when;
    let worst = 0, worstLate = 0;
    for (let t = start + 0.05; t < start + 20; t += 0.1) {
      ctx.currentTime = t;
      engine.phaseLockTick();
      const err = engine.phaseErrorBeats('B');
      if (err === null) continue;
      const sec = Math.abs(err) * 60 / 124;
      worst = Math.max(worst, sec);
      if (t > start + 10) worstLate = Math.max(worstLate, sec);
    }
    expect(worst).toBeLessThan(0.002);
    expect(worstLate).toBeLessThan(0.0005);
    await engine.dispose();
  });

  it('half-time match for a 214 BPM grid against 124', async () => {
    const { engine } = setup();
    load(engine, 'A', grid(124, 110));
    load(engine, 'B', grid(214, 150));
    await engine.play('A');
    expect(engine.setSync('B', true)).toBe(true);
    expect(engine.getDeck('B').playback_rate).toBeCloseTo(248 / 214, 12);
    await engine.dispose();
  });
});

describe('auto mix', () => {
  async function mixing() {
    const { ctx, engine } = setup();
    const gA = grid(124, 110, 990);
    const gB = grid(128, 112, 1810);
    load(engine, 'A', gA);
    load(engine, 'B', gB);
    engine.setCrossfader(0);
    await engine.play('A');
    ctx.currentTime = 60;
    const res = engine.startAutoMix('A', 'B', { bars: 16, outroMs: gA.downbeats_ms[80], introMs: gB.downbeats_ms[0] });
    if (!res.ok) throw new Error(res.reason);
    return { ctx, engine, gA, gB, plan: res.plan };
  }

  it('the incoming track enters on the OUTRO downbeat, tempo-matched, bar lines aligned', async () => {
    const { ctx, engine, gA, gB, plan } = await mixing();
    const b = ctx.sources.at(-1)!;
    expect(plan.startCtx).toBeCloseTo(ctxAtPos(anchorOf(engine, 'A'), gA.downbeats_ms[80] / 1000), 9);
    expect(b.startedAt!.when).toBeCloseTo(plan.startCtx - PREROLL / plan.toRate, 9);
    expect(b.startedAt!.offset).toBeCloseTo(gB.downbeats_ms[0] / 1000 - PREROLL, 9);
    expect(b.playbackRate.value).toBeCloseTo(124 / 128, 12);
    const bA = anchorOf(engine, 'B');
    for (let k = 0; k <= plan.bars; k++) {
      const tB = bA.contextTime + (gB.downbeats_ms[k] / 1000 - bA.positionSec) / bA.rate;
      const tA = ctxAtPos(anchorOf(engine, 'A'), gA.downbeats_ms[80 + k] / 1000);
      expect(Math.abs(tB - tA)).toBeLessThan(1e-9);
    }
    await engine.dispose();
  });

  it('schedules the renderer level shape and a bass swap on the mid-blend downbeat', async () => {
    const { engine, plan } = await mixing();
    const curve = (d: 'A' | 'B') => xfadeOf(engine, d).gain.events.find((e: ParamEvent) => e.kind === 'curve') as Extract<ParamEvent, { kind: 'curve' }>;
    for (const d of ['A', 'B'] as const) {
      expect(curve(d).time).toBeCloseTo(plan.startCtx, 9);
      expect(curve(d).duration).toBeCloseTo(plan.endCtx - plan.startCtx, 9);
    }
    const a = curve('A').values, b = curve('B').values;
    expect(a[0]).toBeCloseTo(1, 6); expect(a.at(-1)!).toBeCloseTo(0, 6);
    expect(b[0]).toBeCloseTo(0, 6); expect(b.at(-1)!).toBeCloseTo(1, 6);
    // Incoming up over the first 3/4, outgoing whole until 1/4 in (no BEAT cue: not drop-aligned).
    for (let i = 0; i < a.length; i++) {
      const g = blendGains(i / (a.length - 1), 0.25);
      expect(a[i]).toBeCloseTo(g.out, 6);
      expect(b[i]).toBeCloseTo(g.in, 6);
    }
    const q = plan.beatSec / 8;
    expect(autoLowOf(engine, 'B').gain.events.at(-1)).toEqual({ kind: 'linearRamp', value: 0, time: plan.swapCtx + q });
    expect(autoLowOf(engine, 'A').gain.events.at(-1)).toEqual({ kind: 'linearRamp', value: -40, time: plan.swapCtx + q });
    expect(plan.swapCtx).toBeCloseTo(plan.startCtx + 8 * plan.barSec, 9);    // a downbeat, mid-blend
    await engine.dispose();
  });

  it('hands the vocal range over on the swap bar line: B held back before it, A dipped after it', async () => {
    const { engine, plan } = await mixing();
    const midOf = (d: 'A' | 'B') => (engine as any).decks[d].autoMid;
    const b = midOf('B').gain.events, a = midOf('A').gain.events;
    expect(midOf('B').type).toBe('peaking');
    expect(b.at(-2)).toEqual({ kind: 'setValueAtTime', value: VOCAL_DIP_DB, time: plan.swapCtx - plan.beatSec / 2 });
    expect(b.at(-1)).toEqual({ kind: 'linearRamp', value: 0, time: plan.swapCtx });
    expect(a.at(-2)).toEqual({ kind: 'setValueAtTime', value: 0, time: plan.swapCtx - plan.beatSec / 2 });
    expect(a.at(-1)).toEqual({ kind: 'linearRamp', value: VOCAL_DIP_DB, time: plan.swapCtx });
    // Cancelling glides both back to flat.
    engine.cancelAutoMix();
    for (const d of ['A', 'B'] as const) expect(midOf(d).gain.events.at(-1)).toMatchObject({ kind: 'setTargetAtTime', target: 0 });
    await engine.dispose();
  });

  it('vocal hand-over can be turned off', async () => {
    const { ctx, engine } = setup();
    const gA = grid(124, 110, 990), gB = grid(128, 112, 1810);
    load(engine, 'A', gA); load(engine, 'B', gB);
    await engine.play('A');
    ctx.currentTime = 60;
    const res = engine.startAutoMix('A', 'B', { bars: 16, outroMs: gA.downbeats_ms[80], vocalSwap: false });
    expect(res.ok).toBe(true);
    for (const d of ['A', 'B'] as const) {
      const ev = (engine as any).decks[d].autoMid.gain.events as ParamEvent[];
      expect(ev.every(e => !('value' in e) || e.value === 0)).toBe(true);
    }
    await engine.dispose();
  });

  it('drop-aligned: the BEAT cue of B lands as the blend ends, A stays whole to its last bar, bass on the drop', async () => {
    const { ctx, engine } = setup();
    const gA = grid(124, 110, 990);
    const gB = grid(128, 112, 1810);
    load(engine, 'A', gA);
    load(engine, 'B', gB);
    engine.setCrossfader(0);
    await engine.play('A');
    ctx.currentTime = 60;
    engine.setTransitionPoints('B', { introMs: gB.downbeats_ms[0], outroMs: null, beatMs: gB.downbeats_ms[32] });
    const res = engine.startAutoMix('A', 'B', { bars: 16, outroMs: gA.downbeats_ms[80] });
    if (!res.ok) throw new Error(res.reason);
    const plan = res.plan;
    expect(plan.dropAligned).toBe(true);
    // B enters 16 bars before its BEAT cue; that cue is heard exactly at the end of the blend.
    const bA = anchorOf(engine, 'B');
    const beatHeard = bA.contextTime + (gB.downbeats_ms[32] / 1000 - bA.positionSec) / bA.rate;
    expect(beatHeard).toBeCloseTo(plan.endCtx, 9);
    // A's level is untouched until its last bar; B is fully up by 3/4.
    const curve = (d: 'A' | 'B') => (xfadeOf(engine, d).gain.events.find((e: ParamEvent) => e.kind === 'curve') as any).values as Float32Array;
    const a = curve('A'), b = curve('B'), n = a.length;
    const lastBar = 1 - 1 / plan.bars;
    for (let i = 0; i < n; i++) if (i / (n - 1) < lastBar - 1e-9) expect(a[i]).toBeCloseTo(1, 6);
    expect(a[n - 1]).toBeCloseTo(0, 6);
    expect(b[Math.ceil(0.75 * (n - 1))]).toBeCloseTo(1, 3);
    // Bass hand-over over the last beat, finished on the drop.
    expect(autoLowOf(engine, 'B').gain.events.at(-1)).toEqual({ kind: 'linearRamp', value: 0, time: plan.endCtx });
    expect(autoLowOf(engine, 'A').gain.events.at(-1)).toEqual({ kind: 'linearRamp', value: -40, time: plan.endCtx });
    expect(plan.swapCtx).toBeCloseTo(plan.endCtx - plan.beatSec, 9);
    await engine.dispose();
  });

  it('the outgoing deck stops when the blend ends; then B is the master', async () => {
    const { ctx, engine, plan } = await mixing();
    expect(ctx.sources[0].stoppedAt).toBeCloseTo(plan.endCtx + DECLICK_SEC + 0.001, 9);
    ctx.currentTime = (plan.startCtx + plan.endCtx) / 2;
    expect(engine.crossfaderNow()).toBeCloseTo(0.5, 9);
    ctx.currentTime = plan.endCtx + 0.05;
    (engine as any).finishAutoMix();
    expect(engine.getDeck('A').is_playing).toBe(false);
    expect(engine.getDeck('B').is_playing).toBe(true);
    expect(engine.getDeck('B').sync).toBe(false);
    expect(engine.getMaster().crossfader).toBe(1);
    expect(engine.getMaster().auto_mix).toBeNull();
    await engine.dispose();
  });

  it('cancelling before the entry drops the incoming start and keeps A playing', async () => {
    const { ctx, engine, plan } = await mixing();
    const bSrc = ctx.sources.at(-1)!;
    ctx.currentTime = plan.startCtx - 1;
    engine.cancelAutoMix();
    expect(bSrc.stoppedAt).not.toBeNull();
    expect(engine.getDeck('B').is_playing).toBe(false);
    expect(engine.getDeck('A').is_playing).toBe(true);
    const live = ctx.sources.at(-1)!;                         // A's replacement source
    expect(live.stoppedAt).toBeNull();
    expect(engine.getMaster().auto_mix).toBeNull();
    await engine.dispose();
  });

  it('touching the crossfader or pausing a deck cancels the auto mix', async () => {
    const { engine } = await mixing();
    engine.setCrossfader(0.3);
    expect(engine.getMaster().auto_mix).toBeNull();
    await engine.dispose();
    const second = await mixing();
    second.engine.pause('B');
    expect(second.engine.getMaster().auto_mix).toBeNull();
    await second.engine.dispose();
  });

  it('refuses without beat grids, a playing source deck, or a tempo match', async () => {
    const { ctx, engine } = setup();
    load(engine, 'A', grid(124, 110));
    load(engine, 'B', grid(90, 100));
    expect(engine.startAutoMix('A', 'B')).toMatchObject({ ok: false });       // A not playing
    await engine.play('A');
    ctx.currentTime = 10;
    expect(engine.startAutoMix('A', 'B')).toMatchObject({ ok: false });       // 124 vs 90: no match
    engine.setBeatGrid('B', null);
    expect(engine.startAutoMix('A', 'B')).toMatchObject({ ok: false });
    await engine.dispose();
  });
});
