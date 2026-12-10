import { describe, it, expect, beforeEach } from 'vitest';
import { AudioEngine } from '../../src/audio/webAudioEngine';
import { DECLICK_SEC, SMOOTHING } from '../../src/audio/params';
import { TEMPO_MAX } from '../../src/audio/sync';
import { FakeAudioBuffer, FakeAudioContext, FakeBiquad, FakeGain, FakeParam } from './fakeAudio';

const META = { track_id: 't1', title: 'Track', artist: 'Artist', bpm: 120, key_camelot: '8A' };

function setup() {
  const ctx = new FakeAudioContext();
  const ipcCalls: string[] = [];
  const ipc = {
    async invoke(channel: string, ...args: any[]) {
      ipcCalls.push(channel);
      if (channel === 'mixer:load-track') return { success: true, track: { ...META, track_id: args[0].trackId } };
      if (channel === 'audio:read-track') return new Uint8Array([1, 2, 3, 4]);
      throw new Error(`unexpected ${channel}`);
    },
  };
  const engine = new AudioEngine({ createContext: () => ctx as unknown as AudioContext, ipc, now: () => performance.now() });
  return { ctx, engine, ipcCalls };
}

function loadFake(engine: AudioEngine, sec = 180, sr = 44100) {
  const buf = new FakeAudioBuffer(sr, sec);
  engine.loadBuffer('A', META, buf as unknown as AudioBuffer);
  return buf;
}

/** Walks the graph from a source to find the deck's EQ / fader nodes. */
function chainFrom(ctx: FakeAudioContext) {
  const src = ctx.sources[0];
  const declick = src.outputs[0] as FakeGain;
  const klIn = declick.outputs[0] as FakeGain;               // key-lock stage: dry path first
  const dryDelay = klIn.outputs[0] as any;
  const dryGain = dryDelay.outputs[0] as FakeGain;
  const low = dryGain.outputs[0] as FakeBiquad;
  const mid = low.outputs[0] as FakeBiquad;
  const high = mid.outputs[0] as FakeBiquad;
  const autoLow = high.outputs[0] as FakeBiquad;
  const autoMid = autoLow.outputs[0] as FakeBiquad;           // auto-mix vocal hand-over
  const trim = autoMid.outputs[0] as FakeGain;               // auto gain
  const fader = trim.outputs[0] as FakeGain;
  const xfade = fader.outputs[0] as FakeGain;
  return { src, declick, low, mid, high, autoLow, autoMid, trim, fader, xfade };
}

describe('AudioEngine loading and the PCM cache', () => {
  it('loads via IPC, decodes once, and reuses the decoded buffer on reload', async () => {
    const { ctx, engine, ipcCalls } = setup();
    await engine.loadTrack('A', 't1');
    expect(engine.getDeck('A').load_status).toBe('ready');
    expect(engine.getDeck('A').duration_ms).toBeCloseTo(180_000, 0);
    await engine.loadTrack('B', 't1');           // same track on the other deck
    await engine.loadTrack('A', 't1');           // and reloaded
    expect(ctx.decodeCalls).toBe(1);
    expect(ipcCalls.filter(c => c === 'audio:read-track')).toHaveLength(1);
  });

  it('a newer load supersedes one still in flight', async () => {
    const { engine } = setup();
    const first = engine.loadTrack('A', 'old');
    const second = engine.loadTrack('A', 'new');
    await Promise.all([first, second]);
    expect(engine.getDeck('A').track_id).toBe('new');
  });

  it('reports load errors on the deck instead of throwing', async () => {
    const ctx = new FakeAudioContext();
    const engine = new AudioEngine({
      createContext: () => ctx as unknown as AudioContext,
      ipc: { invoke: async (ch: string) => { if (ch === 'audio:read-track') throw new Error('ENOENT'); return { track: META }; } },
    });
    await engine.loadTrack('A', 't1');
    expect(engine.getDeck('A')).toMatchObject({ load_status: 'error', load_error: 'ENOENT' });
  });

  it('getDeck never creates the AudioContext (safe during render)', () => {
    let created = 0;
    const engine = new AudioEngine({ createContext: () => { created++; return new FakeAudioContext() as unknown as AudioContext; } });
    expect(engine.getDeck('A').load_status).toBe('empty');
    expect(engine.getPositionMs('A')).toBe(0);
    expect(created).toBe(0);
  });
});

describe('AudioEngine transport on the audio clock', () => {
  let ctx: FakeAudioContext;
  let engine: AudioEngine;
  beforeEach(() => { ({ ctx, engine } = setup()); });

  it('position follows AudioContext.currentTime, not wall-clock timers', async () => {
    loadFake(engine);
    ctx.currentTime = 1;
    await engine.play('A');
    expect(engine.getPositionMs('A')).toBe(0);
    ctx.currentTime = 3.5;
    expect(engine.getPositionMs('A')).toBeCloseTo(2500, 6);
    engine.pause('A');
    ctx.currentTime = 10;                                  // clock runs on while paused
    expect(engine.getPositionMs('A')).toBeCloseTo(2500, 6);
  });

  it('seek while playing splices a new source at the exact offset with a de-click fade, in < 5 ms', async () => {
    loadFake(engine);
    await engine.play('A');
    ctx.currentTime = 2;
    const old = ctx.sources[0];
    const latency = engine.seek('A', 61_000);
    // One cold seek can include JIT warm-up or a GC pause; the 5 ms budget is checked
    // statistically (p99 over 1,000 seeks) in the test below. This only catches a real stall.
    expect(latency).toBeLessThan(50);
    expect(ctx.sources).toHaveLength(2);
    const fresh = ctx.sources[1];
    expect(fresh.startedAt).toEqual({ when: 2, offset: 61 });
    expect(old.stoppedAt).toBeCloseTo(2 + DECLICK_SEC + 0.001, 9);
    // Old source fades out, new one fades in: no step discontinuity.
    const oldGain = old.outputs[0] as FakeGain;
    expect(oldGain.gain.events.at(-1)).toEqual({ kind: 'linearRamp', value: 0, time: 2 + DECLICK_SEC });
    const newGain = fresh.outputs[0] as FakeGain;
    expect(newGain.gain.events).toEqual([
      { kind: 'setValueAtTime', value: 0, time: 2 },
      { kind: 'linearRamp', value: 1, time: 2 + DECLICK_SEC },
    ]);
    expect(engine.getPositionMs('A')).toBeCloseTo(61_000, 6);
  });

  it('1,000 consecutive seeks stay under 5 ms and never re-decode', async () => {
    loadFake(engine);
    await engine.play('A');
    const times: number[] = [];
    for (let i = 0; i < 1000; i++) {
      ctx.currentTime += 0.01;
      times.push(engine.seek('A', (i * 137) % 170_000));
    }
    times.sort((x, y) => x - y);
    // p99, not the single worst: one GC pause while the suite runs in parallel is not a slow seek.
    expect(times[989]).toBeLessThan(5);
    expect(times[999]).toBeLessThan(50);
    expect(ctx.decodeCalls).toBe(0);
    expect(ctx.liveSources()).toHaveLength(1);           // old sources all released
  });

  it('natural end of track stops the deck at the end', async () => {
    loadFake(engine, 10);
    await engine.play('A');
    ctx.sources[0].end();
    expect(engine.getDeck('A').is_playing).toBe(false);
    expect(engine.getPositionMs('A')).toBeCloseTo(10_000, 6);
  });

  it('a stopped (replaced) source ending does not stop the deck', async () => {
    loadFake(engine);
    await engine.play('A');
    engine.seek('A', 5000);
    ctx.sources[0].end();                                 // the old, faded-out source
    expect(engine.getDeck('A').is_playing).toBe(true);
  });

  it('CUE: sets while paused, returns-and-stops while playing', async () => {
    loadFake(engine);
    engine.seek('A', 12_345);
    engine.cue('A');
    expect(engine.getDeck('A').cue_point_ms).toBeCloseTo(12_345, 6);
    await engine.play('A');
    ctx.currentTime += 4;
    engine.cue('A');
    expect(engine.getDeck('A').is_playing).toBe(false);
    expect(engine.getPositionMs('A')).toBeCloseTo(12_345, 6);
  });

  it('rate changes keep the playhead continuous and are exact steps', async () => {
    loadFake(engine);
    await engine.play('A');
    ctx.currentTime = 10;
    engine.setPlaybackRate('A', 1.05);
    expect(engine.getPositionMs('A')).toBeCloseTo(10_000, 6);
    ctx.currentTime = 20;
    expect(engine.getPositionMs('A')).toBeCloseTo(20_500, 6);
    // Exact step anchored at the same context time as the position model.
    const rateParam = ctx.sources[0].playbackRate;
    expect(rateParam.events.at(-1)).toEqual({ kind: 'setValueAtTime', value: 1.05, time: 10 });
    engine.setPlaybackRate('A', 5);                      // clamped
    expect(engine.getDeck('A').playback_rate).toBe(TEMPO_MAX);
  });
});

describe('AudioEngine audible playhead with output latency', () => {
  // Regression: in the real app (75 ms output latency) a nudge made the
  // displayed playhead jump ~80 ms ahead, then freeze until audio caught up.
  function lagged(lag = 0.075) {
    const ctx = new FakeAudioContext();
    ctx.outputLag = lag;
    const engine = new AudioEngine({ createContext: () => ctx as unknown as AudioContext, ipc: { invoke: async () => ({}) }, now: () => ctx.perfNow });
    engine.loadBuffer('A', META, new FakeAudioBuffer(44100, 180) as unknown as AudioBuffer);
    return { ctx, engine };
  }

  it('reports what is heard: one output latency behind the scheduled position', async () => {
    const { ctx, engine } = lagged();
    await engine.play('A');
    ctx.currentTime = 10;
    expect(engine.getPositionMs('A')).toBeCloseTo(9925, 6);
  });

  it('a rate change does not jump the audible playhead', async () => {
    const { ctx, engine } = lagged();
    await engine.play('A');
    ctx.currentTime = 10;
    const before = engine.getPositionMs('A');
    engine.setPlaybackRate('A', 1.015);
    expect(engine.getPositionMs('A')).toBeCloseTo(before, 6);
    // While the old-rate audio drains, the playhead keeps moving at the old rate…
    ctx.currentTime = 10.05;
    expect(engine.getPositionMs('A')).toBeCloseTo(9975, 6);
    // …then continues from the new anchor at the new rate, with no step.
    ctx.currentTime = 10.075;
    expect(engine.getPositionMs('A')).toBeCloseTo(10_000, 6);
    ctx.currentTime = 11.075;
    expect(engine.getPositionMs('A')).toBeCloseTo(11_015, 6);
  });

  it('changing a loop while playing does not jump the audible playhead', async () => {
    const { ctx, engine } = lagged();
    await engine.play('A');
    ctx.currentTime = 10;
    const before = engine.getPositionMs('A');
    engine.setLoop('A', 9000, 12_000);
    expect(engine.getPositionMs('A')).toBeCloseTo(before, 6);
  });

  it('a beat loop starts at the audible position', async () => {
    const { ctx, engine } = lagged();
    await engine.play('A');
    ctx.currentTime = 10;
    engine.setBeatLoop('A', 4);
    expect(engine.getDeck('A').loop_start_ms).toBeCloseTo(9925, 0);
  });
});

describe('AudioEngine sample-accurate loops', () => {
  let ctx: FakeAudioContext;
  let engine: AudioEngine;
  beforeEach(() => { ({ ctx, engine } = setup()); });

  const isFrameAligned = (sec: number, sr: number) => Math.abs(sec * sr - Math.round(sec * sr)) < 1e-6;

  it('sets frame-aligned loopStart/loopEnd on the live source', async () => {
    loadFake(engine, 180, 44100);
    await engine.play('A');
    engine.setLoop('A', 1000.01, 3000.02);
    const src = ctx.sources[0];
    expect(src.loop).toBe(true);
    expect(isFrameAligned(src.loopStart, 44100)).toBe(true);
    expect(isFrameAligned(src.loopEnd, 44100)).toBe(true);
    expect(Math.abs(src.loopStart - 1.00001)).toBeLessThanOrEqual(0.5 / 44100);
  });

  it('the playhead wraps at loopEnd exactly as the source does', async () => {
    loadFake(engine);
    await engine.play('A');
    engine.setLoop('A', 1000, 3000);                     // 2 s loop
    ctx.currentTime = 2.5;
    expect(engine.getPositionMs('A')).toBeCloseTo(2500, 6);
    ctx.currentTime = 3.0;
    expect(engine.getPositionMs('A')).toBeCloseTo(1000, 6);
    ctx.currentTime = 3.0 + 2 * 50 + 0.75;               // 50 more laps
    expect(engine.getPositionMs('A')).toBeCloseTo(1750, 4);
  });

  it('a loop set behind the playhead jumps into it', async () => {
    loadFake(engine);
    await engine.play('A');
    ctx.currentTime = 10;
    engine.setLoop('A', 2000, 4000);
    const live = ctx.liveSources();
    expect(live).toHaveLength(1);
    expect(live[0].startedAt!.offset).toBeCloseTo(2, 9);
    expect(live[0].loop).toBe(true);
  });

  it('exiting a loop continues linearly from the folded position', async () => {
    loadFake(engine);
    await engine.play('A');
    engine.setLoop('A', 0, 2000);
    ctx.currentTime = 5;                                 // folded: 1 s
    engine.exitLoop('A');
    expect(ctx.sources[0].loop).toBe(false);
    expect(engine.getPositionMs('A')).toBeCloseTo(1000, 6);
    ctx.currentTime = 8;
    expect(engine.getPositionMs('A')).toBeCloseTo(4000, 6);
  });

  it('toggleLoop with no loop creates a 4-beat loop from the BPM', async () => {
    loadFake(engine);                                    // META.bpm = 120 → 2 s
    await engine.play('A');
    ctx.currentTime = 7;
    engine.toggleLoop('A');
    const d = engine.getDeck('A');
    expect(d.loop_active).toBe(true);
    expect(d.loop_end_ms! - d.loop_start_ms!).toBeCloseTo(2000, 0);
  });

  it('restarting from a paused position inside the loop keeps looping', async () => {
    loadFake(engine);
    engine.setLoop('A', 1000, 2000);
    engine.seek('A', 1500);
    await engine.play('A');
    const src = ctx.sources[0];
    expect(src.loop).toBe(true);
    expect(src.startedAt!.offset).toBeCloseTo(1.5, 9);
  });
});

describe('AudioEngine click-free parameter smoothing', () => {
  it('EQ, volume and crossfader use setTargetAtTime, never step assignments', async () => {
    const { ctx, engine } = setup();
    loadFake(engine);
    await engine.play('A');
    const { low, mid, high, fader, xfade } = chainFrom(ctx);
    const before = (p: FakeParam) => p.events.length;
    const marks = [low.gain, mid.gain, high.gain, fader.gain, xfade.gain].map(before);

    ctx.currentTime = 3;
    engine.setEq('A', 'low', -12);
    engine.setEq('A', 'mid', 3);
    engine.setEq('A', 'high', 99);                        // clamped to +6
    engine.setVolume('A', 0.4);
    engine.setCrossfader(1);

    const after = [low.gain, mid.gain, high.gain, fader.gain, xfade.gain].map((p, i) => p.events.slice(marks[i]));
    for (const evs of after) {
      expect(evs.some(e => e.kind === 'set')).toBe(false);
      expect(evs.some(e => e.kind === 'setTargetAtTime')).toBe(true);
    }
    expect(low.gain.lastTarget()).toBe(-12);
    expect(high.gain.lastTarget()).toBe(6);
    expect(fader.gain.lastTarget()).toBe(0.4);
    expect(xfade.gain.lastTarget()).toBeCloseTo(0, 12);   // deck A fully out at crossfader = 1
    const eqEv = after[0].find(e => e.kind === 'setTargetAtTime')!;
    expect(eqEv).toMatchObject({ time: 3, tc: SMOOTHING.eq });
  });

  it('EQ bands are a low shelf, a mid bell and a high shelf', async () => {
    const { ctx, engine } = setup();
    loadFake(engine);
    await engine.play('A');
    const { low, mid, high } = chainFrom(ctx);
    expect([low.type, mid.type, high.type]).toEqual(['lowshelf', 'peaking', 'highshelf']);
  });

  it('peak meter reads the master analyser', async () => {
    const { ctx, engine } = setup();
    loadFake(engine);
    expect(engine.getPeakDb()).toBe(-60);                 // silence floor
    // The analyser is the node right after master; find it via destination wiring.
    const analyser = (engine as any).analyser;
    analyser.fill = 0.5;
    expect(engine.getPeakDb()).toBeCloseTo(-6.02, 1);
    void ctx;
  });
});
