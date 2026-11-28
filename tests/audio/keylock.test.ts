import { describe, it, expect } from 'vitest';
import { AudioEngine } from '../../src/audio/webAudioEngine';
import { KEYLOCK_ENGAGE, KEYLOCK_RELEASE, keyLockEngaged, semitonesForRate } from '../../src/audio/keyLock';
import { BeatGrid } from '../../src/audio/sync';
import { FakeAudioBuffer, FakeAudioContext, FakeShifter } from './fakeAudio';

const L = 0.05;

function grid(bpm: number, bars: number, first = 0): BeatGrid {
  const beat = 60000 / bpm;
  const beats = Array.from({ length: bars * 4 }, (_, i) => first + i * beat);
  return { bpm, beats_ms: beats, downbeats_ms: beats.filter((_, i) => i % 4 === 0) };
}

async function setup(factory?: () => Promise<FakeShifter>) {
  const ctx = new FakeAudioContext();
  const shifters: FakeShifter[] = [];
  const engine = new AudioEngine({
    createContext: () => ctx as unknown as AudioContext,
    ipc: { invoke: async () => ({}) },
    now: () => 0,
    createPitchShifter: (factory ?? (async () => { const s = new FakeShifter(L); shifters.push(s); return s; })) as any,
  });
  for (const d of ['A', 'B'] as const) {
    engine.loadBuffer(d, { track_id: d, title: d, artist: '', bpm: 124 }, new FakeAudioBuffer(44100, 215) as unknown as AudioBuffer);
  }
  await (engine as any).keyLockReady;
  return { ctx, engine, shifters, deck: (d: 'A' | 'B') => (engine as any).decks[d] };
}

describe('key lock maths', () => {
  it('semitones cancel the pitch change of the rate', () => {
    expect(semitonesForRate(1)).toBe(-0);
    expect(semitonesForRate(2)).toBeCloseTo(-12, 12);
    expect(semitonesForRate(124 / 115)).toBeCloseTo(-1.3046, 3);     // Disco con Tutti synced to 124
  });
  it('engages above 0.3 % and releases below 0.1 % (hysteresis)', () => {
    expect(keyLockEngaged(true, 1 + KEYLOCK_ENGAGE * 0.9, false)).toBe(false);
    expect(keyLockEngaged(true, 1 + KEYLOCK_ENGAGE * 1.1, false)).toBe(true);
    expect(keyLockEngaged(true, 1.002, true)).toBe(true);
    expect(keyLockEngaged(true, 1 + KEYLOCK_RELEASE * 0.5, true)).toBe(false);
    expect(keyLockEngaged(false, 1.05, true)).toBe(false);
  });
});

describe('key lock in the engine', () => {
  it('both decks get the same latency: shifter on one path, an equal delay on the other', async () => {
    const { engine, shifters, deck } = await setup();
    expect(shifters).toHaveLength(2);
    for (const d of ['A', 'B'] as const) {
      expect(deck(d).dryDelay.delayTime.value).toBe(L);
      expect(deck(d).klIn.outputs).toContain(deck(d).shifter.input);
    }
    expect(engine.getMaster()).toMatchObject({ key_lock_available: true, pipeline_latency_ms: L * 1000 });
  });

  it('at the original tempo the dry path is used (no processing colour)', async () => {
    const { engine, deck } = await setup();
    expect(engine.getDeck('A')).toMatchObject({ key_lock: true, key_lock_engaged: false });
    expect(deck('A').wetGain.gain.value).toBe(0);
    expect(deck('A').dryGain.gain.value).toBe(1);
  });

  it('a tempo change schedules the inverse pitch shift for when that audio leaves the shifter, and engages', async () => {
    const { ctx, engine, shifters, deck } = await setup();
    await engine.play('A');
    ctx.currentTime = 3;
    engine.setTempo('A', 1.06);
    const last = shifters[0].semitones.at(-1)!;
    expect(last.st).toBeCloseTo(-12 * Math.log2(1.06), 9);
    expect(last.at).toBeCloseTo(3 + L, 9);
    expect(engine.getDeck('A').key_lock_engaged).toBe(true);
    expect(deck('A').wetGain.gain.value).toBe(1);               // ramp target
    expect(deck('A').dryGain.gain.value).toBe(0);
  });

  it('turning key lock off crossfades back to the dry (vinyl) path; the shift keeps tracking', async () => {
    const { ctx, engine, shifters, deck } = await setup();
    await engine.play('A');
    engine.setTempo('A', 1.06);
    ctx.currentTime = 5;
    engine.setKeyLock('A', false);
    expect(engine.getDeck('A')).toMatchObject({ key_lock: false, key_lock_engaged: false });
    expect(deck('A').wetGain.gain.value).toBe(0);
    expect(deck('A').dryGain.gain.value).toBe(1);
    engine.setTempo('A', 0.95);
    expect(shifters[0].semitones.at(-1)!.st).toBeCloseTo(-12 * Math.log2(0.95), 9);
  });

  it('SYNC and phase-lock corrections keep the pitch correction in step', async () => {
    const { ctx, engine, shifters } = await setup();
    engine.setBeatGrid('A', grid(124, 100));
    engine.setBeatGrid('B', grid(115, 100));
    await engine.play('A');
    ctx.currentTime = 2;
    engine.setSync('B', true);
    expect(shifters[1].semitones.at(-1)!.st).toBeCloseTo(semitonesForRate(124 / 115), 9);
    expect(engine.getDeck('B').key_lock_engaged).toBe(true);
    await engine.dispose();
  });

  it('the displayed playhead is what is heard: the key-lock delay is subtracted', async () => {
    const { ctx, engine } = await setup();
    await engine.play('A');
    ctx.currentTime = 10;
    expect(engine.getPositionMs('A')).toBeCloseTo((10 - L) * 1000, 6);
  });

  it('without a shifter (no WASM/AudioWorklet) everything still plays, with no added delay', async () => {
    const { ctx, engine, deck } = await setup(async () => { throw new Error('no AudioWorklet'); });
    expect(engine.getMaster()).toMatchObject({ key_lock_available: false, pipeline_latency_ms: 0 });
    expect(deck('A').dryDelay.delayTime.value).toBe(0);
    await engine.play('A');
    ctx.currentTime = 4;
    expect(engine.getPositionMs('A')).toBeCloseTo(4000, 6);
    engine.setTempo('A', 1.05);                                    // no shifter: no crash
    expect(engine.getDeck('A').key_lock_engaged).toBe(false);
  });
});
