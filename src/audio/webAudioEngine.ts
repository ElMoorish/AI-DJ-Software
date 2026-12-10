/**
 * In-memory PCM Web Audio engine (renderer process).
 *
 * Graph per deck:
 *   AudioBufferSourceNode → declick Gain → key lock (pitch shifter ∥ equal-latency delay)
 *     → EQ low (shelf) → EQ mid (peak)
 *     → EQ high (shelf) → auto bass (shelf, for bass swaps) → channel fader Gain
 *     → crossfader Gain ─┐
 *                                                              ├→ master Gain → Analyser → destination
 *   (deck B identical) ────────────────────────────────────────┘
 *
 * Timing: the playhead is derived from the hardware audio clock
 * (`AudioContext.currentTime`, and `getOutputTimestamp()` for what is audible
 * right now). No IPC polling or JS timers take part in transport timing.
 *
 * Seeking while playing splices a fresh `AudioBufferSourceNode` onto the
 * already-decoded buffer with a 4 ms crossfade, so it costs a few node
 * allocations (well under 5 ms) and never touches disk or the decoder.
 *
 * Loops use the source node's native `loop` / `loopStart` / `loopEnd`, which
 * the audio thread applies sample-accurately; boundaries are snapped to whole
 * sample frames before they are set.
 *
 * Seamless mixing (see `sync.ts`): hot-cue jumps are scheduled on the next
 * beat (next bar when synced); SYNC matches tempo and phase-locks the beat
 * grids; auto-mix schedules the incoming deck's start on a downbeat of the
 * outgoing one plus an equal-power crossfader sweep and a bass swap, all on
 * the audio clock, so nothing depends on JS timer accuracy.
 *
 * Tempo is `tempo × nudge × phase-lock`, applied as an exact rate step at an
 * anchored context time (no glide), so the position model stays exact under
 * continuous sync corrections. A rate step changes pitch, never the waveform
 * continuity, so it cannot click.
 */
import { DeckState } from '../types';
import { activeRms, audibleEndSec, autoGainDb } from './autoGain';
import { PcmCache, PcmCacheStats, DEFAULT_PCM_CACHE_BYTES } from './pcmCache';
import {
  LoopWindow, TransportAnchor, beatsToSec, clampSeek, makeLoopWindow, positionAt, reanchor,
} from './transport';
import {
  CrossfadeCurve, DECLICK_SEC, EQ_BANDS, SMOOTHING, VOLUME_MAX,
  clamp, clampEqDb, crossfadeGains, gainToDb, smoothTo,
} from './params';
import {
  BeatGrid, TEMPO_MAX, TEMPO_MIN, TransitionPlan, barIndexAt, beatIndexAt, beatInBar, ctxAtPos,
  PllState, isUsableGrid, matchTempo, msAtBarIndex, msAtBeatIndex, planTransition, blendGains, pllStep, regularizeGrid, wrapPhase,
} from './sync';
import { WaveformBins, computeWaveform } from './waveformData';
import {
  PitchShifter, PitchShifterFactory, createSignalsmithShifter, keyLockEngaged, semitonesForRate,
} from './keyLock';

export type DeckId = 'A' | 'B';
export type EqBand = 'low' | 'mid' | 'high';
export type DeckLoadStatus = 'empty' | 'loading' | 'ready' | 'error';

/** Track metadata the engine needs (a subset of `Track`). */
export interface EngineTrackMeta {
  track_id: string;
  title: string;
  artist: string;
  duration_ms?: number;
  bpm?: number;
  key_camelot?: string;
}

/**
 * Deck snapshot for React. It intentionally excludes the moving playhead:
 * read that per frame with `getPositionMs()` so ticks never re-render the tree.
 */
export interface EngineDeckState extends Omit<DeckState, 'position_ms'> {
  deck: DeckId;
  load_status: DeckLoadStatus;
  load_error: string | null;
  sample_rate: number;
  /** Effective rate (tempo × nudge × phase-lock). */
  playback_rate: number;
  /** Base tempo multiplier set by SYNC or the tempo control. */
  tempo: number;
  sync: boolean;
  has_grid: boolean;
  /** Key lock enabled for this deck (keeps the key when the tempo changes). */
  key_lock: boolean;
  /** The pitch-corrected path is currently audible (rate ≠ 1 and key lock on). */
  key_lock_engaged: boolean;
  /** Auto gain applied to this track (dB). */
  auto_gain_db: number;
}

export type JumpQuantize = 'auto' | 'beat' | 'bar' | 'off';

export interface AutoMixState {
  from: DeckId;
  to: DeckId;
  startCtx: number;
  swapCtx: number;
  endCtx: number;
  bars: number;
  reason: TransitionPlan['startReason'];
  /** Crossfader position at the start and end of the sweep. */
  xfFrom: number;
  xfTo: number;
}

export interface EngineMasterState {
  crossfader: number;
  crossfader_curve: CrossfadeCurve;
  master_volume: number;
  context_state: AudioContextState | 'uninitialised';
  sample_rate: number;
  base_latency_ms: number;
  output_latency_ms: number;
  auto_mix: AutoMixState | null;
  /** Key lock could be initialised (WASM + AudioWorklet available). */
  key_lock_available: boolean;
  /** Constant delay added to every deck by the key-lock stage (ms). */
  pipeline_latency_ms: number;
}

/** IPC surface used by the engine (injected for tests). */
export interface EngineIpc {
  invoke(channel: string, ...args: unknown[]): Promise<any>;
}

export interface AudioEngineOptions {
  /** Factory so tests can supply a fake context. */
  createContext?: () => AudioContext;
  ipc?: EngineIpc;
  cacheBytes?: number;
  /** High-resolution clock for latency measurement. */
  now?: () => number;
  /** Pitch shifter for key lock; null disables key lock. Defaults to Signalsmith Stretch in browsers. */
  createPitchShifter?: PitchShifterFactory | null;
}

interface DeckChannel {
  id: DeckId;
  meta: EngineTrackMeta | null;
  buffer: AudioBuffer | null;
  status: DeckLoadStatus;
  error: string | null;
  loadToken: number;

  source: AudioBufferSourceNode | null;
  sourceGain: GainNode | null;
  eqLow: BiquadFilterNode;
  eqMid: BiquadFilterNode;
  eqHigh: BiquadFilterNode;
  /** Low shelf driven only by auto-mix bass swaps (user EQ stays untouched). */
  autoLow: BiquadFilterNode;
  autoMid: BiquadFilterNode;
  /** Key-lock stage: input, equal-latency dry path, shifted (wet) path. */
  klIn: GainNode;
  dryDelay: DelayNode;
  dryGain: GainNode;
  wetGain: GainNode;
  shifter: PitchShifter | null;
  keyLock: boolean;
  klEngaged: boolean;
  /** Auto gain: brings every track to the same loudness (see autoGain.ts). */
  trim: GainNode;
  autoGainDb: number;
  /** End of the audio for mixing (before the file's own fade-out), ms. */
  audibleEndMs: number;
  fader: GainNode;
  xfade: GainNode;

  playing: boolean;
  anchor: TransportAnchor;
  /**
   * The segment in force before the last rate/loop change. Audio scheduled
   * before `anchor.contextTime` is still reaching the speakers for one output
   * latency, so the audible playhead keeps following this until it catches up.
   */
  prev: { anchor: TransportAnchor; loop: LoopWindow | null } | null;
  /** Position (sec) while paused / stopped. */
  pausedSec: number;
  cueSec: number;
  loop: LoopWindow | null;
  loopActive: boolean;
  /** Effective playback rate = tempo × nudge × pll. */
  rate: number;
  tempo: number;
  nudge: number;
  pll: number;
  /** Beats-per-beat ratio against the master when synced (1, or 2 / 0.5 for half/double time). */
  tempoRatio: 1 | 2 | 0.5;
  sync: boolean;
  grid: BeatGrid | null;
  pllState: PllState;
  /** INTRO / OUTRO cue positions (ms) used by auto-mix when none are passed. */
  introMs: number | null;
  outroMs: number | null;
  /** BEAT cue: where the full beat comes in (auto-mix lands it as the blend ends). */
  beatMs: number | null;
  /** Context time of the last phase-lock step (for its dt). */
  pllLastCtx: number;
  eqDb: Record<EqBand, number>;
  volume: number;

  snapshot: EngineDeckState;
}

const DEFAULT_LOOP_BEATS = 4;
/** Scheduling lead for quantised actions (s): past the current render block. */
const SCHEDULE_LEAD = 0.02;
/** Phase-lock loop period (ms). Only control decisions run on this timer. */
const PLL_TICK_MS = 100;
/** Bass-kill depth for swaps (dB on a 200 Hz low shelf). */
const BASS_KILL_DB = -40;
const AUTO_LOW_HZ = 200;
/**
 * Vocal hand-over for auto-mix (as the renderer's mid swap): a broad dip on the vocal range.
 * The incoming deck's voice is held back until the swap bar line, the outgoing one's after it,
 * so two lead vocals don't run on top of each other through the blend.
 */
const AUTO_MID_HZ = 1100;
const AUTO_MID_Q = 0.6;
export const VOCAL_DIP_DB = -12;
/** Points in scheduled crossfade curves. */
const CURVE_POINTS = 128;
/**
 * Beat-aligned starts begin this much earlier in the track (and in time), so
 * the attack of the transient on the beat is never cut: beat trackers place a
 * beat a few ms after the onset (≈4 ms measured on click tracks).
 */
const PREROLL_SEC = 0.015;
/** Crossfade between the dry and pitch-corrected paths (s). */
const KEYLOCK_XFADE_SEC = 0.03;
/** Give up waiting for the key-lock worklet after this long (s). */
const KEYLOCK_INIT_TIMEOUT_MS = 4000;
/** Fallback loop length when the track has no BPM yet. */
const DEFAULT_LOOP_SEC = 2;
/** Refuse absurd payloads before they reach the decoder. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

function emptySnapshot(deck: DeckId): EngineDeckState {
  return {
    deck, track_id: null, title: '', artist: '', duration_ms: 0, bpm: 0, key_camelot: '',
    is_playing: false, volume: 1, eq_low: 0, eq_mid: 0, eq_high: 0, cue_point_ms: 0,
    loop_start_ms: null, loop_end_ms: null, loop_active: false,
    load_status: 'empty', load_error: null, sample_rate: 0, playback_rate: 1,
    tempo: 1, sync: false, has_grid: false, key_lock: true, key_lock_engaged: false, auto_gain_db: 0,
  };
}
const EMPTY_DECK_SNAPSHOT: Record<DeckId, EngineDeckState> = { A: emptySnapshot('A'), B: emptySnapshot('B') };

function defaultIpc(): EngineIpc {
  const ipc = (globalThis as any).window?.electron;
  if (!ipc?.invoke) throw new Error('AudioEngine: Electron IPC bridge is not available');
  return ipc;
}

function toArrayBuffer(data: unknown): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    // Copy: decodeAudioData detaches its input and IPC views may share a pool.
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  throw new Error('AudioEngine: audio bytes have an unexpected type');
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuf: Float32Array | null = null;
  private decks: Record<DeckId, DeckChannel> | null = null;

  private crossfader = 0.5;
  private crossfaderCurve: CrossfadeCurve = 'equal_power';
  private masterVolume = 1;
  private masterSnapshot: EngineMasterState;
  private autoMix: AutoMixState | null = null;
  private autoMixTimer: ReturnType<typeof setTimeout> | null = null;
  private pllTimer: ReturnType<typeof setInterval> | null = null;
  private readonly shifterFactory: PitchShifterFactory | null;
  /** 16k-bin waveform summaries per track id (small: ~200 KB each). */
  private readonly waveforms = new Map<string, WaveformBins>();
  private keyLockReady: Promise<void> = Promise.resolve();
  private keyLockAvailable = false;
  /** Constant key-lock stage delay applied to every deck (s). */
  private pipelineLatency = 0;

  private readonly listeners = new Set<() => void>();
  private readonly createContext: () => AudioContext;
  private readonly ipcOverride?: EngineIpc;
  private readonly clock: () => number;
  readonly cache: PcmCache<AudioBuffer>;

  /** Wall-clock duration of the most recent seek call, for diagnostics. */
  lastSeekLatencyMs = 0;

  constructor(opts: AudioEngineOptions = {}) {
    this.createContext = opts.createContext ?? (() => new AudioContext({ latencyHint: 'playback' }));
    this.ipcOverride = opts.ipc;
    this.clock = opts.now ?? (() => performance.now());
    this.shifterFactory = opts.createPitchShifter !== undefined
      ? opts.createPitchShifter
      : (typeof AudioWorkletNode !== 'undefined' ? createSignalsmithShifter : null);
    this.cache = new PcmCache<AudioBuffer>(
      (id) => this.readTrackBytes(id),
      (bytes) => this.context().decodeAudioData(bytes),
      opts.cacheBytes ?? DEFAULT_PCM_CACHE_BYTES,
    );
    this.masterSnapshot = this.buildMasterSnapshot();
  }

  // ───────────────────────── subscription ─────────────────────────

  /** Subscribe to state changes (not playhead ticks). Returns an unsubscribe fn. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Never creates the AudioContext: safe to call during React render. */
  getDeck(deck: DeckId): EngineDeckState {
    return this.decks ? this.decks[deck].snapshot : EMPTY_DECK_SNAPSHOT[deck];
  }

  getMaster(): EngineMasterState {
    return this.masterSnapshot;
  }

  getCacheStats(): PcmCacheStats {
    return this.cache.stats();
  }

  // ───────────────────────── loading ─────────────────────────

  /**
   * Loads a library track onto a deck: fetches metadata and file bytes over
   * IPC, decodes once into the PCM cache, and parks the playhead at 0.
   * A newer load on the same deck supersedes an older one still in flight.
   */
  async loadTrack(deck: DeckId, trackId: string): Promise<void> {
    const ch = this.channels()[deck];
    const token = ++ch.loadToken;
    if (this.autoMix && (this.autoMix.from === deck || this.autoMix.to === deck)) this.cancelAutoMix();
    this.stopSource(ch);
    ch.playing = false;
    // A different track invalidates the grid; reloading the same track keeps it
    // (its track id does not change, so nothing would send the grid again).
    if (ch.meta?.track_id !== trackId) {
      ch.grid = null;
      ch.introMs = null;
      ch.outroMs = null;
      ch.beatMs = null;
      ch.sync = false;
    }
    ch.status = 'loading';
    ch.error = null;
    this.emitDeck(ch);

    try {
      const res = await this.ipc().invoke('mixer:load-track', { deck, trackId });
      const meta: EngineTrackMeta = res?.track ?? { track_id: trackId, title: trackId, artist: '' };
      if (token !== ch.loadToken) return;
      ch.meta = meta;
      this.emitDeck(ch);

      const buffer = await this.cache.get(trackId);
      if (token !== ch.loadToken) return;
      this.attachBuffer(ch, meta, buffer);
    } catch (err) {
      if (token !== ch.loadToken) return;
      ch.status = 'error';
      ch.error = err instanceof Error ? err.message : String(err);
      ch.buffer = null;
      this.emitDeck(ch);
    }
  }

  /** Loads an already-decoded buffer (used by tests and future stem decks). */
  loadBuffer(deck: DeckId, meta: EngineTrackMeta, buffer: AudioBuffer): void {
    const ch = this.channels()[deck];
    ch.loadToken++;
    this.stopSource(ch);
    ch.playing = false;
    this.attachBuffer(ch, meta, buffer);
  }

  /** Decodes a track into the cache ahead of time (e.g. next in playlist). */
  prefetch(trackId: string): void {
    this.cache.prefetch(trackId);
  }

  eject(deck: DeckId): void {
    const ch = this.channels()[deck];
    ch.loadToken++;
    this.stopSource(ch);
    if (this.autoMix && (this.autoMix.from === deck || this.autoMix.to === deck)) this.cancelAutoMix();
    Object.assign(ch, {
      meta: null, buffer: null, status: 'empty', error: null, playing: false,
      pausedSec: 0, cueSec: 0, loop: null, loopActive: false, grid: null, sync: false,
    });
    this.emitDeck(ch);
  }

  // ───────────────────────── transport ─────────────────────────

  async play(deck: DeckId): Promise<void> {
    const ch = this.channels()[deck];
    if (!ch.buffer || ch.playing) return;
    const ctx = this.context();
    if (ctx.state === 'suspended') await ctx.resume();
    // The key-lock stage adds a fixed delay to every deck: make sure it is in
    // place before anything starts, so timing never shifts mid-play.
    await this.keyLockReady;
    if (ch.playing) return; // a concurrent play() won while we awaited
    let from = ch.pausedSec;
    if (from >= ch.buffer.duration - 1e-6) from = 0;
    const inPhase = ch.sync ? this.inPhaseEntry(ch, from * 1000) : null;
    if (inPhase) {
      const at = this.withPreroll(ch, inPhase.offsetMs / 1000, inPhase.ctx);
      this.startSource(ch, at.offsetSec, at.when);
    }
    else this.startSource(ch, from);
    ch.playing = true;
    this.ensurePll();
    this.emitDeck(ch);
  }

  pause(deck: DeckId): void {
    const ch = this.channels()[deck];
    if (!ch.playing) return;
    if (this.autoMix && (this.autoMix.from === deck || this.autoMix.to === deck)) this.cancelAutoMix();
    ch.pausedSec = this.audibleSec(ch);
    this.stopSource(ch);
    ch.playing = false;
    this.emitDeck(ch);
  }

  togglePlay(deck: DeckId): Promise<void> | void {
    return this.channels()[deck].playing ? this.pause(deck) : this.play(deck);
  }

  /**
   * Moves the playhead. While playing, the new source starts on the next
   * render quantum from the in-memory buffer. Returns the call's wall time.
   */
  seek(deck: DeckId, ms: number): number {
    const t0 = this.clock();
    const ch = this.channels()[deck];
    if (!ch.buffer) return 0;
    let sec = clampSeek(ms / 1000, ch.buffer.duration);
    if (ch.playing) {
      this.stopSource(ch);
      this.startSource(ch, sec);
    } else {
      if (ch.loopActive && ch.loop && sec >= ch.loop.endSec) sec = ch.loop.startSec;
      ch.pausedSec = sec;
    }
    this.lastSeekLatencyMs = this.clock() - t0;
    return this.lastSeekLatencyMs;
  }

  /**
   * CDJ-style CUE: while playing, jump back to the cue point and stop;
   * while paused, store the current position as the cue point.
   */
  cue(deck: DeckId): void {
    const ch = this.channels()[deck];
    if (!ch.buffer) return;
    if (ch.playing) {
      this.stopSource(ch);
      ch.playing = false;
      ch.pausedSec = ch.cueSec;
    } else {
      ch.cueSec = ch.pausedSec;
    }
    this.emitDeck(ch);
  }

  setCuePoint(deck: DeckId, ms: number): void {
    const ch = this.channels()[deck];
    ch.cueSec = clampSeek(ms / 1000, ch.buffer?.duration ?? 0);
    this.emitDeck(ch);
  }

  /**
   * Hot-cue jump. While playing with a beat grid, the jump is scheduled on the
   * next beat (next bar when synced, so bar lines stay aligned with the other
   * deck), so the groove never stumbles. `quantize: 'off'` jumps immediately.
   * Starts playback if paused. Returns the context time the jump takes effect.
   */
  async jumpTo(deck: DeckId, ms: number, opts: { quantize?: JumpQuantize } = {}): Promise<number> {
    const ch = this.channels()[deck];
    if (!ch.buffer) return 0;
    const ctx = this.context();
    const target = clampSeek(ms / 1000, ch.buffer.duration);
    const mode = opts.quantize ?? 'auto';
    if (!ch.playing || mode === 'off' || ch.loopActive || !isUsableGrid(ch.grid)) {
      this.seek(deck, target * 1000);
      if (!ch.playing) await this.play(deck);
      return ctx.currentTime;
    }
    const unit = mode === 'auto' ? (ch.sync ? 'bar' : 'beat') : mode;
    const t0 = Math.max(ctx.currentTime + SCHEDULE_LEAD, ch.anchor.contextTime);
    const p0 = positionAt(ch.anchor, t0, null, ch.buffer.duration) * 1000;
    const nextMs = unit === 'bar'
      ? msAtBarIndex(ch.grid, Math.ceil(barIndexAt(ch.grid, p0) - 1e-9))
      : msAtBeatIndex(ch.grid, Math.ceil(beatIndexAt(ch.grid, p0) - 1e-9));
    const when = ctxAtPos(ch.anchor, nextMs / 1000);
    this.spliceAt(ch, target, when, true);
    this.emitDeck(ch);
    return when;
  }

  // ───────────────────────── beat grid / sync ─────────────────────────

  /** Beat grid of the loaded track (from structure analysis); enables quantise and SYNC. */
  setBeatGrid(deck: DeckId, grid: BeatGrid | null): void {
    const ch = this.channels()[deck];
    // Steady tracks get a constant-tempo grid: tracker errors in sparse intros
    // would otherwise misplace entries and make the phase lock chase them.
    ch.grid = isUsableGrid(grid)
      ? regularizeGrid({ bpm: grid.bpm, beats_ms: [...grid.beats_ms], downbeats_ms: [...grid.downbeats_ms] },
        ch.buffer ? ch.buffer.duration * 1000 : undefined).grid
      : null;
    if (!ch.grid) ch.sync = false;
    if (!ch.grid) { ch.introMs = null; ch.outroMs = null; ch.beatMs = null; }
    this.emitDeck(ch);
  }

  /** Key lock on/off for a deck (on by default). Toggling is a 30 ms crossfade, no timing change. */
  setKeyLock(deck: DeckId, on: boolean): void {
    const ch = this.channels()[deck];
    ch.keyLock = on;
    this.updateKeyLock(ch, this.context().currentTime, true);
    this.emitDeck(ch);
  }

  /** INTRO / OUTRO points of the loaded track (from its hot cues), used by auto-mix. */
  setTransitionPoints(deck: DeckId, pts: { introMs: number | null; outroMs: number | null; beatMs?: number | null }): void {
    const ch = this.channels()[deck];
    ch.introMs = pts.introMs;
    ch.outroMs = pts.outroMs;
    ch.beatMs = pts.beatMs ?? null;
  }

  /** The deck's beat grid as used for quantise/SYNC (constant-tempo when the track is steady). */
  getBeatGrid(deck: DeckId): BeatGrid | null {
    return this.decks?.[deck].grid ?? null;
  }

  /**
   * 16,000-bin waveform (peak, RMS, brightness) of the track loaded on `deck`,
   * computed from its decoded PCM on first request and cached per track.
   */
  getWaveform(deck: DeckId): WaveformBins | null {
    const ch = this.decks?.[deck];
    const id = ch?.meta?.track_id;
    if (!ch || !ch.buffer || !id) return null;
    let w = this.waveforms.get(id);
    if (!w) {
      const chans = Array.from({ length: ch.buffer.numberOfChannels }, (_, i) => ch.buffer!.getChannelData(i));
      w = computeWaveform(chans, ch.buffer.sampleRate);
      this.waveforms.set(id, w);
      if (this.waveforms.size > 16) this.waveforms.delete(this.waveforms.keys().next().value as string);
    }
    return w;
  }

  /** The audio clock (s), for UI progress displays. */
  currentTime(): number {
    return this.ctx?.currentTime ?? 0;
  }

  /**
   * SYNC: match this deck's tempo to the other deck and lock its beat phase
   * (bar phase too, when the tempos are 1:1). While playing, the phase snap is
   * a jump scheduled on the other deck's next beat; afterwards a slow
   * phase-lock loop keeps the grids together. Returns false if impossible.
   */
  setSync(deck: DeckId, on: boolean): boolean {
    const ch = this.channels()[deck];
    const m = this.other(deck);
    if (!on) {
      ch.sync = false;
      ch.pll = 1;
      this.applyRate(ch);
      this.emitDeck(ch);
      return true;
    }
    if (!isUsableGrid(ch.grid) || !isUsableGrid(m.grid)) return false;
    const match = matchTempo(m.grid.bpm * m.tempo * m.nudge, ch.grid.bpm);
    if (!match) return false;
    ch.sync = true;
    ch.tempo = match.rate;
    ch.tempoRatio = match.ratio;
    ch.pll = 1;
    ch.pllState = { integral: 0 };
    ch.pllLastCtx = 0;
    this.applyRate(ch);
    if (ch.playing && m.playing && ch.buffer) {
      const entry = this.inPhaseEntry(ch, this.audibleSec(ch) * 1000);
      if (entry) this.spliceAt(ch, entry.offsetMs / 1000, entry.ctx, true);
    }
    this.ensurePll();
    this.emitDeck(ch);
    return true;
  }

  /**
   * One phase-lock step (runs every 100 ms while a synced deck plays): follows
   * the master's tempo and nudges the slave's rate by up to ±2 % to remove
   * beat-phase drift. Public for tests.
   */
  phaseLockTick(): void {
    if (!this.decks || !this.ctx) return;
    for (const ch of Object.values(this.decks)) {
      const m = this.other(ch.id);
      if (!ch.sync || !ch.playing || !ch.buffer || !isUsableGrid(ch.grid)) continue;
      if (!m.playing || !m.buffer || !isUsableGrid(m.grid)) continue;
      const match = matchTempo(m.grid.bpm * m.tempo * m.nudge, ch.grid.bpm);
      if (match) { ch.tempo = match.rate; ch.tempoRatio = match.ratio; }
      const t = this.ctx.currentTime + SCHEDULE_LEAD;
      // A scheduled start or jump is still pending: measure after it lands.
      if (t < ch.anchor.contextTime || t < m.anchor.contextTime) continue;
      const err = this.phaseErrorAt(ch, m, t);
      const dt = ch.pllLastCtx > 0 ? t - ch.pllLastCtx : 0;
      ch.pllLastCtx = t;
      const pll = pllStep(ch.pllState, err, 60 / (m.grid.bpm * m.tempo * m.nudge), dt);
      if (Math.abs(pll - ch.pll) > 1e-6 || Math.abs(ch.tempo * ch.nudge * pll - ch.rate) > 1e-9) {
        ch.pll = pll;
        this.applyRate(ch);
        this.emitDeck(ch);
      }
    }
    if (this.pllTimer && !Object.values(this.decks).some(c => c.sync)) {
      clearInterval(this.pllTimer);
      this.pllTimer = null;
    }
  }

  /** Beat-phase difference (other deck − this deck, in beats), or null when not measurable. */
  phaseErrorBeats(deck: DeckId): number | null {
    if (!this.decks || !this.ctx) return null;
    const ch = this.decks[deck];
    const m = this.other(deck);
    if (!ch.playing || !m.playing || !ch.buffer || !m.buffer || !isUsableGrid(ch.grid) || !isUsableGrid(m.grid)) return null;
    const t = this.ctx.currentTime + SCHEDULE_LEAD;
    if (t < ch.anchor.contextTime || t < m.anchor.contextTime) return null;
    return this.phaseErrorAt(ch, m, t);
  }

  // ───────────────────────── auto mix ─────────────────────────

  /**
   * Seamless transition from `from` to `to`: the incoming track enters on its
   * INTRO downbeat exactly on the outgoing track's OUTRO downbeat (or the next
   * 8-bar phrase if OUTRO has passed), tempo-matched; the crossfader sweeps
   * with an equal-power curve over the blend; the bass swaps on the mid-blend
   * downbeat; the outgoing deck stops when the blend ends. All of it is
   * scheduled on the audio clock up front.
   */
  startAutoMix(from: DeckId, to: DeckId, opts: { bars?: number; outroMs?: number | null; introMs?: number | null; beatMs?: number | null; vocalSwap?: boolean } = {}):
    { ok: true; plan: TransitionPlan } | { ok: false; reason: string } {
    const ctx = this.context();
    const f = this.channels()[from];
    const t = this.channels()[to];
    if (from === to) return { ok: false, reason: 'Pick two different decks' };
    if (!f.playing || !f.buffer) return { ok: false, reason: `Deck ${from} is not playing` };
    if (!t.buffer) return { ok: false, reason: `Load a track on deck ${to}` };
    if (!isUsableGrid(f.grid) || !isUsableGrid(t.grid)) return { ok: false, reason: 'Both tracks need beat analysis (AI button)' };
    if (f.loopActive) return { ok: false, reason: `Exit the loop on deck ${from} first` };
    this.cancelAutoMix();

    const plan = planTransition({
      earliestCtx: Math.max(ctx.currentTime + 0.1, f.anchor.contextTime),
      // The outgoing track's usable end: the blend must be over before its own fade-out.
      from: { anchor: f.anchor, grid: f.grid, durationMs: Math.min(f.buffer.duration * 1000, f.audibleEndMs || Infinity), outroMs: opts.outroMs !== undefined ? opts.outroMs : f.outroMs },
      to: { grid: t.grid, durationMs: t.buffer.duration * 1000, introMs: opts.introMs !== undefined ? opts.introMs : t.introMs,
        beatMs: opts.beatMs !== undefined ? opts.beatMs : t.beatMs },
      bars: opts.bars ?? 16,
    });
    if (!plan) return { ok: false, reason: 'Tempos too far apart, or too little track left to blend' };

    // Incoming deck: tempo-matched, bass killed, starts on the planned downbeat.
    this.stopSource(t);
    t.loopActive = false;
    t.tempo = plan.toRate;
    t.tempoRatio = plan.tempoRatio;
    t.nudge = 1;
    t.pll = 1;
    t.pllState = { integral: 0 };
    t.pllLastCtx = 0;
    t.rate = t.tempo;
    t.sync = true;
    this.updateKeyLock(t, ctx.currentTime, true);
    const now = ctx.currentTime;
    // Bass hand-over, once: over the last beat before the drop when drop-aligned (so two kicks
    // and two bass lines never play together), else a short swap on the mid-blend downbeat.
    const swapFrom = plan.dropAligned ? plan.swapCtx : plan.swapCtx - plan.beatSec / 8;
    const swapTo = plan.dropAligned ? plan.endCtx : plan.swapCtx + plan.beatSec / 8;
    t.autoLow.gain.cancelScheduledValues(now);
    t.autoLow.gain.setValueAtTime(BASS_KILL_DB, now);
    t.autoLow.gain.setValueAtTime(BASS_KILL_DB, swapFrom);
    t.autoLow.gain.linearRampToValueAtTime(0, swapTo);
    f.autoLow.gain.cancelScheduledValues(now);
    f.autoLow.gain.setValueAtTime(0, now);
    f.autoLow.gain.setValueAtTime(0, swapFrom);
    f.autoLow.gain.linearRampToValueAtTime(BASS_KILL_DB, swapTo);
    // Vocal hand-over on the same bar line (the drop when drop-aligned), over the half beat before it.
    const vocalSwap = opts.vocalSwap ?? true;
    const vLine = plan.dropAligned ? plan.endCtx : plan.swapCtx;
    const vFrom = vLine - plan.beatSec / 2;
    t.autoMid.gain.cancelScheduledValues(now);
    t.autoMid.gain.setValueAtTime(vocalSwap ? VOCAL_DIP_DB : 0, now);
    t.autoMid.gain.setValueAtTime(vocalSwap ? VOCAL_DIP_DB : 0, vFrom);
    t.autoMid.gain.linearRampToValueAtTime(0, vLine);
    f.autoMid.gain.cancelScheduledValues(now);
    f.autoMid.gain.setValueAtTime(0, now);
    f.autoMid.gain.setValueAtTime(0, vFrom);
    f.autoMid.gain.linearRampToValueAtTime(vocalSwap ? VOCAL_DIP_DB : 0, vLine);
    const entry = this.withPreroll(t, plan.toOffsetMs / 1000, plan.startCtx);
    this.startSource(t, entry.offsetSec, entry.when);
    t.playing = true;

    // Levels, the renderer's shape: the incoming track rises over the first 3/4 of the blend;
    // the outgoing one stays whole until 1/4 in (or its last bar when drop-aligned), then fades.
    // The crossfader (UI) follows linearly from where it is to the incoming side.
    const xfFrom = this.crossfader;
    const xfTo = to === 'B' ? 1 : 0;
    const [a0, b0] = crossfadeGains(xfFrom, this.crossfaderCurve);
    const [a1, b1] = crossfadeGains(xfTo, this.crossfaderCurve);
    const blendSec = plan.endCtx - plan.startCtx;
    const aFadeStart = plan.dropAligned ? Math.max(0.25, 1 - (4 * plan.beatSec) / blendSec) : 0.25;
    const curveA = new Float32Array(CURVE_POINTS);
    const curveB = new Float32Array(CURVE_POINTS);
    for (let i = 0; i < CURVE_POINTS; i++) {
      const g = blendGains(i / (CURVE_POINTS - 1), aFadeStart);
      const [gOut, gIn] = [g.out, g.in];
      const fromIsA = from === 'A';
      curveA[i] = fromIsA ? a1 + (a0 - a1) * gOut : a0 + (a1 - a0) * gIn;
      curveB[i] = fromIsA ? b0 + (b1 - b0) * gIn : b1 + (b0 - b1) * gOut;
    }
    const decks = this.decks!;
    for (const [ch, curve] of [[decks.A, curveA], [decks.B, curveB]] as const) {
      ch.xfade.gain.cancelScheduledValues(now);
      ch.xfade.gain.setValueAtTime(curve[0], now);
      ch.xfade.gain.setValueCurveAtTime(curve, plan.startCtx, plan.endCtx - plan.startCtx);
    }

    // Outgoing deck stops once it is fully out. Keep the source attached so a
    // nudge still reaches it, and so a cancel can splice in a live one.
    const fSrc = f.source;
    const fGain = f.sourceGain;
    this.stopSource(f, plan.endCtx);
    f.source = fSrc;
    f.sourceGain = fGain;
    this.autoMix = {
      from, to, startCtx: plan.startCtx, swapCtx: plan.swapCtx, endCtx: plan.endCtx, bars: plan.bars,
      reason: plan.startReason, xfFrom, xfTo,
    };
    if (this.autoMixTimer) clearTimeout(this.autoMixTimer);
    this.autoMixTimer = setTimeout(() => this.finishAutoMix(), Math.max(0, (plan.endCtx - ctx.currentTime) * 1000) + 30);
    this.ensurePll();
    this.emitDeck(t);
    this.emitMaster();
    return { ok: true, plan };
  }

  /** Stops a pending or running auto-mix, leaving both decks where they are. */
  cancelAutoMix(): void {
    const am = this.autoMix;
    if (!am || !this.decks || !this.ctx) return;
    if (this.autoMixTimer) { clearTimeout(this.autoMixTimer); this.autoMixTimer = null; }
    const now = this.ctx.currentTime;
    const f = this.decks[am.from];
    const t = this.decks[am.to];
    this.autoMix = null;
    if (now < am.startCtx) {
      // Not audible yet: drop the incoming start entirely.
      this.stopSource(t);
      t.playing = false;
      t.sync = false;
      t.pausedSec = t.grid ? 0 : t.pausedSec;
    }
    // The outgoing source has a scheduled stop: splice in a live one.
    if (f.playing && f.buffer && f.source) {
      const at = Math.max(now + SCHEDULE_LEAD, f.anchor.contextTime);
      this.spliceAt(f, positionAt(f.anchor, at, null, f.buffer.duration), at);
    }
    this.crossfader = this.crossfaderAt(am, now);
    for (const ch of [f, t]) {
      for (const p of [ch.autoLow.gain, ch.autoMid.gain]) {
        p.cancelScheduledValues(now);
        p.setValueAtTime(p.value, now);
        p.setTargetAtTime(0, now, SMOOTHING.eq);
      }
    }
    for (const ch of [this.decks.A, this.decks.B]) {
      ch.xfade.gain.cancelScheduledValues(now);
      ch.xfade.gain.setValueAtTime(ch.xfade.gain.value, now);
    }
    this.applyCrossfader(true);
    this.emitDeck(f);
    this.emitDeck(t);
    this.emitMaster();
  }

  /** Crossfader position right now, following a running auto-mix sweep. */
  crossfaderNow(): number {
    if (!this.autoMix || !this.ctx) return this.crossfader;
    return this.crossfaderAt(this.autoMix, this.ctx.currentTime);
  }

  private crossfaderAt(am: AutoMixState, t: number): number {
    const u = Math.max(0, Math.min(1, (t - am.startCtx) / (am.endCtx - am.startCtx)));
    return am.xfFrom + (am.xfTo - am.xfFrom) * u;
  }

  private finishAutoMix(): void {
    const am = this.autoMix;
    this.autoMixTimer = null;
    if (!am || !this.decks || !this.ctx) return;
    const f = this.decks[am.from];
    const t = this.decks[am.to];
    f.playing = false;
    f.pausedSec = f.buffer ? positionAt(f.anchor, am.endCtx, null, f.buffer.duration) : 0;
    f.sync = false;
    const now = this.ctx.currentTime;
    f.autoLow.gain.cancelScheduledValues(now);
    f.autoLow.gain.setValueAtTime(0, now + DECLICK_SEC * 2);   // silent by now: reset safely
    f.autoMid.gain.cancelScheduledValues(now);
    f.autoMid.gain.setValueAtTime(0, now + DECLICK_SEC * 2);
    t.sync = false;                                             // the incoming deck is the master now
    t.pll = 1;
    this.applyRate(t);
    this.crossfader = am.xfTo;
    this.autoMix = null;
    this.emitDeck(f);
    this.emitDeck(t);
    this.emitMaster();
  }


  // ───────────────────────── loops ─────────────────────────

  /** Sets and activates a loop. Boundaries are snapped to sample frames. */
  setLoop(deck: DeckId, startMs: number, endMs: number): void {
    const ch = this.channels()[deck];
    if (!ch.buffer) return;
    const win = makeLoopWindow(startMs / 1000, endMs / 1000, ch.buffer.sampleRate, ch.buffer.duration);
    if (!win) return;
    this.applyLoop(ch, win, true);
  }

  /** Beat loop from the current position (falls back to 2 s without BPM). */
  setBeatLoop(deck: DeckId, beats: number = DEFAULT_LOOP_BEATS): void {
    const ch = this.channels()[deck];
    if (!ch.buffer) return;
    const bpm = ch.meta?.bpm ?? 0;
    const len = bpm > 0 ? beatsToSec(beats, bpm) / ch.rate : DEFAULT_LOOP_SEC;
    // Start where the DJ hears the playhead, not one output latency ahead of it.
    const start = this.audibleSec(ch);
    this.setLoop(deck, start * 1000, (start + len) * 1000);
  }

  /** Toggles the existing loop, or creates a beat loop if none is set. */
  toggleLoop(deck: DeckId): void {
    const ch = this.channels()[deck];
    if (!ch.buffer) return;
    if (!ch.loop) { this.setBeatLoop(deck); return; }
    this.applyLoop(ch, ch.loop, !ch.loopActive);
  }

  exitLoop(deck: DeckId): void {
    const ch = this.channels()[deck];
    if (ch.loop) this.applyLoop(ch, ch.loop, false);
  }

  // ───────────────────────── mixer parameters ─────────────────────────

  setEq(deck: DeckId, band: EqBand, db: number): void {
    const ch = this.channels()[deck];
    const v = clampEqDb(db);
    ch.eqDb = { ...ch.eqDb, [band]: v };
    const node = band === 'low' ? ch.eqLow : band === 'mid' ? ch.eqMid : ch.eqHigh;
    smoothTo(node.gain, v, this.context().currentTime, SMOOTHING.eq);
    this.emitDeck(ch);
  }

  setVolume(deck: DeckId, volume: number): void {
    const ch = this.channels()[deck];
    ch.volume = clamp(volume, 0, VOLUME_MAX);
    smoothTo(ch.fader.gain, ch.volume, this.context().currentTime, SMOOTHING.volume);
    this.emitDeck(ch);
  }

  /** Base tempo multiplier in [0.84, 1.16]. Turns SYNC off (a manual tempo overrides it). */
  setTempo(deck: DeckId, tempo: number): void {
    const ch = this.channels()[deck];
    ch.tempo = clamp(tempo, TEMPO_MIN, TEMPO_MAX);
    ch.sync = false;
    ch.pll = 1;
    this.applyRate(ch);
    this.emitDeck(ch);
  }

  /** Alias kept for callers of the stage-1 API: sets the base tempo. */
  setPlaybackRate(deck: DeckId, rate: number): void {
    this.setTempo(deck, rate);
  }

  /** Temporary pitch bend (held nudge buttons): `factor` multiplies the tempo; 1 releases. */
  nudge(deck: DeckId, factor: number): void {
    const ch = this.channels()[deck];
    ch.nudge = clamp(factor, 0.9, 1.1);
    this.applyRate(ch);
    this.emitDeck(ch);
  }

  setCrossfader(value: number, curve: CrossfadeCurve = this.crossfaderCurve): void {
    if (this.autoMix) this.cancelAutoMix();
    this.crossfader = clamp(value, 0, 1);
    this.crossfaderCurve = curve;
    this.applyCrossfader(true);
    this.emitMaster();
  }

  setMasterVolume(value: number): void {
    this.masterVolume = clamp(value, 0, 2);
    if (this.master) smoothTo(this.master.gain, this.masterVolume, this.context().currentTime, SMOOTHING.master);
    this.emitMaster();
  }

  // ───────────────────────── clock reads (per frame) ─────────────────────────

  /** Audible playhead in ms, interpolated from the hardware output clock. */
  getPositionMs(deck: DeckId): number {
    if (!this.decks) return 0;
    return this.audibleSec(this.decks[deck]) * 1000;
  }

  /** Master peak level in dBFS from the analyser (-60 floor). */
  getPeakDb(): number {
    if (!this.analyser || !this.analyserBuf) return -60;
    this.analyser.getFloatTimeDomainData(this.analyserBuf);
    let peak = 0;
    for (let i = 0; i < this.analyserBuf.length; i++) {
      const a = Math.abs(this.analyserBuf[i]);
      if (a > peak) peak = a;
    }
    return Math.max(-60, gainToDb(peak));
  }

  async dispose(): Promise<void> {
    if (this.decks) for (const ch of Object.values(this.decks)) ch.shifter?.dispose();
    if (this.pllTimer) { clearInterval(this.pllTimer); this.pllTimer = null; }
    if (this.autoMixTimer) { clearTimeout(this.autoMixTimer); this.autoMixTimer = null; }
    this.autoMix = null;
    if (this.decks) for (const ch of Object.values(this.decks)) this.stopSource(ch);
    this.cache.clear();
    await this.ctx?.close();
    this.ctx = null;
    this.decks = null;
  }

  // ───────────────────────── internals ─────────────────────────

  private ipc(): EngineIpc {
    return this.ipcOverride ?? defaultIpc();
  }

  private async readTrackBytes(trackId: string): Promise<ArrayBuffer> {
    const data = await this.ipc().invoke('audio:read-track', trackId);
    const bytes = toArrayBuffer(data);
    if (bytes.byteLength === 0) throw new Error('Audio file is empty');
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error('Audio file is too large to load into memory');
    return bytes;
  }

  /** Lazily builds the context and graph (browsers require a user gesture to start audio). */
  private context(): AudioContext {
    if (this.ctx) return this.ctx;
    const ctx = this.createContext();
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = this.masterVolume;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    master.connect(analyser);
    analyser.connect(ctx.destination);
    this.master = master;
    this.analyser = analyser;
    this.analyserBuf = new Float32Array(analyser.fftSize);

    this.decks = { A: this.buildChannel('A', ctx, master), B: this.buildChannel('B', ctx, master) };
    this.keyLockReady = this.initKeyLock(ctx);
    this.applyCrossfader(false);
    this.masterSnapshot = this.buildMasterSnapshot();
    ctx.onstatechange = () => this.emitMaster();
    return ctx;
  }

  /**
   * Creates one pitch shifter per deck and sets every dry path to the same
   * latency. On failure (no WASM/AudioWorklet) key lock is simply unavailable.
   */
  private async initKeyLock(ctx: AudioContext): Promise<void> {
    if (!this.shifterFactory || !this.decks) return;
    const decks = this.decks;
    try {
      const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('key lock init timed out')), KEYLOCK_INIT_TIMEOUT_MS));
      const shifters = await Promise.race([Promise.all([this.shifterFactory(ctx), this.shifterFactory(ctx)]), timeout]);
      if (this.ctx !== ctx) { shifters.forEach(s => s.dispose()); return; }
      const latency = Math.max(...shifters.map(s => s.latencySec));
      if (!(latency >= 0 && latency < 1)) throw new Error(`unexpected key lock latency ${latency}`);
      (['A', 'B'] as const).forEach((id, i) => {
        const ch = decks[id];
        ch.shifter = shifters[i];
        ch.klIn.connect(ch.shifter.input);
        ch.shifter.output.connect(ch.wetGain);
        // Pad the faster shifter too, so both decks have exactly the same delay.
        ch.dryDelay.delayTime.value = latency;
        ch.shifter.setSemitones(semitonesForRate(ch.rate), ctx.currentTime);
      });
      this.pipelineLatency = latency;
      this.keyLockAvailable = true;
      for (const ch of Object.values(decks)) this.updateKeyLock(ch, ctx.currentTime, true);
    } catch (e) {
      console.warn('[AudioEngine] Key lock unavailable:', e);
      this.keyLockAvailable = false;
    }
    for (const ch of Object.values(decks)) ch.snapshot = this.buildDeckSnapshot(ch);
    this.emitMaster();
  }

  /**
   * Keeps the pitch correction in step with the deck's rate, for audio that
   * leaves the shifter from `atCtx` + latency, and crossfades between the dry
   * and shifted paths when key lock engages or releases.
   */
  private updateKeyLock(ch: DeckChannel, atCtx: number, immediate = false): void {
    if (!ch.shifter || !this.ctx) return;
    const L = this.pipelineLatency;
    const now = this.ctx.currentTime;
    const when = Math.max(now, atCtx) + L;
    ch.shifter.setSemitones(semitonesForRate(ch.rate), when);
    const engaged = keyLockEngaged(ch.keyLock, ch.rate, ch.klEngaged);
    if (engaged === ch.klEngaged && !immediate) return;
    const changed = engaged !== ch.klEngaged;
    ch.klEngaged = engaged;
    if (!changed) return;
    const t0 = immediate ? now : Math.max(now, when - KEYLOCK_XFADE_SEC / 2);
    for (const [g, target] of [[ch.wetGain, engaged ? 1 : 0], [ch.dryGain, engaged ? 0 : 1]] as const) {
      g.gain.cancelScheduledValues(t0);
      g.gain.setValueAtTime(g.gain.value, t0);
      g.gain.linearRampToValueAtTime(target, t0 + KEYLOCK_XFADE_SEC);
    }
  }

  private channels(): Record<DeckId, DeckChannel> {
    this.context();
    return this.decks!;
  }

  private buildChannel(id: DeckId, ctx: AudioContext, master: GainNode): DeckChannel {
    const mk = (band: EqBand) => {
      const spec = EQ_BANDS[band];
      const f = ctx.createBiquadFilter();
      f.type = spec.type;
      f.frequency.value = spec.frequency;
      if ('q' in spec) f.Q.value = spec.q;
      f.gain.value = 0;
      return f;
    };
    const eqLow = mk('low');
    const eqMid = mk('mid');
    const eqHigh = mk('high');
    // Key-lock stage: dry path delayed by the shifter latency (set once the shifter exists).
    const klIn = ctx.createGain();
    const dryDelay = ctx.createDelay(1);
    dryDelay.delayTime.value = 0;
    const dryGain = ctx.createGain();
    const wetGain = ctx.createGain();
    wetGain.gain.value = 0;
    klIn.connect(dryDelay);
    dryDelay.connect(dryGain);
    const autoLow = ctx.createBiquadFilter();
    autoLow.type = 'lowshelf';
    autoLow.frequency.value = AUTO_LOW_HZ;
    autoLow.gain.value = 0;
    const autoMid = ctx.createBiquadFilter();
    autoMid.type = 'peaking';
    autoMid.frequency.value = AUTO_MID_HZ;
    autoMid.Q.value = AUTO_MID_Q;
    autoMid.gain.value = 0;
    const trim = ctx.createGain();
    const fader = ctx.createGain();
    const xfade = ctx.createGain();
    dryGain.connect(eqLow);
    wetGain.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(autoLow);
    autoLow.connect(autoMid);
    autoMid.connect(trim);
    trim.connect(fader);
    fader.connect(xfade);
    xfade.connect(master);

    const ch: DeckChannel = {
      id, meta: null, buffer: null, status: 'empty', error: null, loadToken: 0,
      source: null, sourceGain: null, eqLow, eqMid, eqHigh, autoLow, autoMid, trim, autoGainDb: 0, audibleEndMs: 0, fader, xfade,
      klIn, dryDelay, dryGain, wetGain, shifter: null, keyLock: true, klEngaged: false,
      playing: false, anchor: { contextTime: 0, positionSec: 0, rate: 1 }, prev: null,
      pausedSec: 0, cueSec: 0, loop: null, loopActive: false, rate: 1,
      tempo: 1, nudge: 1, pll: 1, tempoRatio: 1, sync: false, grid: null,
      pllState: { integral: 0 }, pllLastCtx: 0, introMs: null, outroMs: null, beatMs: null,
      eqDb: { low: 0, mid: 0, high: 0 }, volume: 1,
      snapshot: undefined as unknown as EngineDeckState,
    };
    ch.snapshot = this.buildDeckSnapshot(ch);
    return ch;
  }

  private attachBuffer(ch: DeckChannel, meta: EngineTrackMeta, buffer: AudioBuffer): void {
    ch.meta = meta;
    ch.buffer = buffer;
    ch.status = 'ready';
    // Auto gain (same loudness target as the offline renderer).
    const chans = typeof (buffer as any).getChannelData === 'function'
      ? Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)) : [];
    ch.autoGainDb = chans.length ? autoGainDb(activeRms(chans, buffer.sampleRate)) : 0;
    ch.audibleEndMs = chans.length ? audibleEndSec(chans, buffer.sampleRate) * 1000 : buffer.duration * 1000;
    const now = this.ctx ? this.ctx.currentTime : 0;
    ch.trim.gain.cancelScheduledValues(now);
    ch.trim.gain.setTargetAtTime(10 ** (ch.autoGainDb / 20), now, 0.02);
    ch.error = null;
    ch.pausedSec = 0;
    ch.cueSec = 0;
    ch.loop = null;
    ch.loopActive = false;
    this.emitDeck(ch);
  }

  private activeLoop(ch: DeckChannel): LoopWindow | null {
    return ch.loopActive ? ch.loop : null;
  }

  /** Position the listener hears now (output-latency compensated). */
  private audibleSec(ch: DeckChannel): number {
    if (!ch.buffer) return 0;
    if (!ch.playing) return ch.pausedSec;
    // What reaches the speakers left the source one key-lock latency earlier.
    const t = this.audibleContextTime() - this.pipelineLatency;
    if (ch.prev) {
      if (t < ch.anchor.contextTime) return positionAt(ch.prev.anchor, t, ch.prev.loop, ch.buffer.duration);
      ch.prev = null;
    }
    return positionAt(ch.anchor, t, this.activeLoop(ch), ch.buffer.duration);
  }

  /**
   * Context time currently reaching the speakers. `currentTime` advances in
   * whole callback blocks; `getOutputTimestamp()` pairs a context time with a
   * `performance.now()` reading so we can interpolate smoothly between blocks.
   */
  private audibleContextTime(): number {
    const ctx = this.context();
    const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    if (ts && ts.contextTime && ts.performanceTime) {
      const t = ts.contextTime + (this.clock() - ts.performanceTime) / 1000;
      return Math.min(t, ctx.currentTime);
    }
    return ctx.currentTime;
  }

  private startSource(ch: DeckChannel, offsetSec: number, at?: number): void {
    const ctx = this.context();
    const buffer = ch.buffer!;
    const loop = this.activeLoop(ch);
    let offset = clampSeek(offsetSec, buffer.duration);
    // Activating a loop behind the playhead re-enters it (also keeps the
    // engine's position model identical to the source node's behaviour).
    if (loop && offset >= loop.endSec) offset = loop.startSec;

    const when = Math.max(at ?? ctx.currentTime, ctx.currentTime);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = ch.rate;
    if (loop) {
      src.loop = true;
      src.loopStart = loop.startSec;
      src.loopEnd = loop.endSec;
    }
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(1, when + DECLICK_SEC);
    src.connect(g);
    g.connect(ch.klIn);

    src.onended = () => {
      try { src.disconnect(); g.disconnect(); } catch { /* already gone */ }
      // Natural end of track: only if this is still the live source.
      if (ch.source === src) {
        ch.source = null;
        ch.sourceGain = null;
        ch.playing = false;
        ch.pausedSec = buffer.duration;
        this.emitDeck(ch);
      }
    };
    src.start(when, offset);

    ch.source = src;
    ch.sourceGain = g;
    ch.anchor = { contextTime: when, positionSec: offset, rate: ch.rate };
    // A fresh start (play/seek) shows its target immediately.
    ch.prev = null;
  }

  /** Fades the live source out over DECLICK_SEC (from `at`, default now) and releases it. */
  private stopSource(ch: DeckChannel, at?: number): void {
    const src = ch.source;
    const g = ch.sourceGain;
    ch.source = null;
    ch.sourceGain = null;
    if (!src || !g || !this.ctx) return;
    const now = this.ctx.currentTime;
    const when = Math.max(at ?? now, now);
    g.gain.cancelScheduledValues(when);
    g.gain.setValueAtTime(when > now ? 1 : g.gain.value, when);
    g.gain.linearRampToValueAtTime(0, when + DECLICK_SEC);
    try { src.stop(when + DECLICK_SEC + 0.001); } catch { /* not started */ }
  }

  /**
   * Replaces the playing source with one starting at `offsetSec`, both
   * switching at context time `when` (4 ms crossfade). Until then the audible
   * playhead keeps following the old source.
   */
  private spliceAt(ch: DeckChannel, offsetSec: number, when: number, aligned = false): void {
    const prevSeg = { anchor: ch.anchor, loop: this.activeLoop(ch) };
    const at = aligned ? this.withPreroll(ch, offsetSec, when) : { offsetSec, when };
    this.stopSource(ch, at.when);
    this.startSource(ch, at.offsetSec, at.when);
    if (at.when > this.context().currentTime) ch.prev = prevSeg;
  }

  /**
   * Shifts a beat-aligned start PREROLL_SEC earlier in the track and in time
   * (alignment unchanged) so the onset before the grid beat is played. Limited
   * by the start of the track and by how far ahead the start is scheduled.
   */
  private withPreroll(ch: DeckChannel, offsetSec: number, when: number): { offsetSec: number; when: number } {
    const headroom = (when - (this.context().currentTime + 0.005)) * ch.rate;
    const pre = Math.max(0, Math.min(PREROLL_SEC, offsetSec, headroom));
    return { offsetSec: offsetSec - pre, when: when - pre / ch.rate };
  }

  /** Applies tempo × nudge × pll as an exact rate step anchored now. */
  private applyRate(ch: DeckChannel): void {
    const r = clamp(ch.tempo * ch.nudge * ch.pll, 0.5, 2);
    if (Math.abs(r - ch.rate) < 1e-12) return;
    const ctx = this.context();
    const now = ctx.currentTime;
    if (ch.playing && ch.buffer && ch.source && now >= ch.anchor.contextTime) {
      ch.prev = { anchor: ch.anchor, loop: this.activeLoop(ch) };
      ch.anchor = reanchor(ch.anchor, now, r, this.activeLoop(ch), ch.buffer.duration);
      ch.source.playbackRate.cancelScheduledValues(now);
      ch.source.playbackRate.setValueAtTime(r, now);
    } else if (ch.source) {
      // Scheduled (not yet started) source: it starts at the new rate.
      ch.source.playbackRate.cancelScheduledValues(0);
      ch.source.playbackRate.setValueAtTime(r, 0);
      ch.anchor = { ...ch.anchor, rate: r };
    }
    ch.rate = r;
    this.updateKeyLock(ch, now);
  }

  private other(deck: DeckId): DeckChannel {
    return this.channels()[deck === 'A' ? 'B' : 'A'];
  }

  /** Beat-phase error (master − slave, in master beats) at context time `t`. */
  private phaseErrorAt(ch: DeckChannel, m: DeckChannel, t: number): number {
    const pm = positionAt(m.anchor, t, this.activeLoop(m), m.buffer!.duration) * 1000;
    const ps = positionAt(ch.anchor, t, this.activeLoop(ch), ch.buffer!.duration) * 1000;
    return wrapPhase(beatIndexAt(m.grid!, pm) - beatIndexAt(ch.grid!, ps) / ch.tempoRatio);
  }

  /**
   * Where and when this deck should (re)start to be in phase with the other
   * deck: on the master's next beat, at the slave beat nearest `nearMs` with
   * the same position in the bar (1:1 tempo), else simply the nearest beat.
   */
  private inPhaseEntry(ch: DeckChannel, nearMs: number): { offsetMs: number; ctx: number } | null {
    const m = this.other(ch.id);
    if (!m.playing || !m.buffer || !isUsableGrid(m.grid) || !isUsableGrid(ch.grid) || m.loopActive) return null;
    const ctx = this.context();
    const t0 = Math.max(ctx.currentTime + SCHEDULE_LEAD, m.anchor.contextTime);
    const pm = positionAt(m.anchor, t0, null, m.buffer.duration) * 1000;
    const mBeatMs = msAtBeatIndex(m.grid, Math.ceil(beatIndexAt(m.grid, pm) - 1e-9));
    const when = ctxAtPos(m.anchor, mBeatMs / 1000);
    // Never before the start of the track: a clamped offset would not be on a beat.
    const firstBeat = Math.ceil(beatIndexAt(ch.grid, 0) - 1e-9);
    let k = Math.max(firstBeat, Math.round(beatIndexAt(ch.grid, nearMs)));
    if (ch.tempoRatio === 1) {
      const want = Math.round(beatInBar(m.grid, mBeatMs)) % 4;
      const posOf = (i: number) => ((Math.round(beatInBar(ch.grid!, msAtBeatIndex(ch.grid!, i))) % 4) + 4) % 4;
      let best = -1;
      let bestD = Infinity;
      for (let d = -3; d <= 3; d++) {
        const cand = k + d;
        if (cand < firstBeat || posOf(cand) !== want) continue;
        if (Math.abs(d) < bestD) { best = cand; bestD = Math.abs(d); }
      }
      if (bestD < Infinity) k = best;
    }
    return { offsetMs: msAtBeatIndex(ch.grid, k), ctx: when };
  }

  private ensurePll(): void {
    if (this.pllTimer || !this.decks || !Object.values(this.decks).some(c => c.sync)) return;
    this.pllTimer = setInterval(() => this.phaseLockTick(), PLL_TICK_MS);
  }


  private applyLoop(ch: DeckChannel, win: LoopWindow, active: boolean): void {
    const buffer = ch.buffer;
    if (!buffer) return;
    if (ch.playing && ch.source) {
      const now = this.context().currentTime;
      // Re-anchor under the old loop so the position stays continuous.
      ch.prev = { anchor: ch.anchor, loop: this.activeLoop(ch) };
      ch.anchor = reanchor(ch.anchor, now, ch.rate, this.activeLoop(ch), buffer.duration);
      ch.loop = win;
      ch.loopActive = active;
      if (active && ch.anchor.positionSec >= win.endSec) {
        // Loop set behind the playhead: jump into it.
        this.stopSource(ch);
        this.startSource(ch, win.startSec);
      } else {
        const src = ch.source!;
        src.loopStart = win.startSec;
        src.loopEnd = win.endSec;
        src.loop = active;
      }
    } else {
      ch.loop = win;
      ch.loopActive = active;
      if (active && ch.pausedSec >= win.endSec) ch.pausedSec = win.startSec;
    }
    this.emitDeck(ch);
  }

  private applyCrossfader(smooth: boolean): void {
    if (!this.decks || !this.ctx) return;
    const [ga, gb] = crossfadeGains(this.crossfader, this.crossfaderCurve);
    const now = this.ctx.currentTime;
    if (smooth) {
      smoothTo(this.decks.A.xfade.gain, ga, now, SMOOTHING.crossfader);
      smoothTo(this.decks.B.xfade.gain, gb, now, SMOOTHING.crossfader);
    } else {
      this.decks.A.xfade.gain.value = ga;
      this.decks.B.xfade.gain.value = gb;
    }
  }

  private buildDeckSnapshot(ch: DeckChannel): EngineDeckState {
    const durMs = ch.buffer ? ch.buffer.duration * 1000 : (ch.meta?.duration_ms ?? 0);
    return {
      deck: ch.id,
      track_id: ch.meta?.track_id ?? null,
      title: ch.meta?.title ?? '',
      artist: ch.meta?.artist ?? '',
      duration_ms: durMs,
      bpm: (ch.grid?.bpm || ch.meta?.bpm || 0) * ch.rate,
      key_camelot: ch.meta?.key_camelot ?? '',
      is_playing: ch.playing,
      volume: ch.volume,
      eq_low: ch.eqDb.low,
      eq_mid: ch.eqDb.mid,
      eq_high: ch.eqDb.high,
      cue_point_ms: ch.cueSec * 1000,
      loop_start_ms: ch.loop ? ch.loop.startSec * 1000 : null,
      loop_end_ms: ch.loop ? ch.loop.endSec * 1000 : null,
      loop_active: ch.loopActive,
      load_status: ch.status,
      load_error: ch.error,
      sample_rate: ch.buffer?.sampleRate ?? 0,
      playback_rate: ch.rate,
      tempo: ch.tempo,
      sync: ch.sync,
      has_grid: !!ch.grid,
      key_lock: ch.keyLock,
      key_lock_engaged: ch.klEngaged,
      auto_gain_db: Math.round(ch.autoGainDb * 10) / 10,
    };
  }

  private buildMasterSnapshot(): EngineMasterState {
    const ctx = this.ctx;
    return {
      crossfader: this.crossfader,
      crossfader_curve: this.crossfaderCurve,
      master_volume: this.masterVolume,
      context_state: ctx ? ctx.state : 'uninitialised',
      sample_rate: ctx?.sampleRate ?? 0,
      base_latency_ms: (ctx?.baseLatency ?? 0) * 1000,
      output_latency_ms: ((ctx as any)?.outputLatency ?? 0) * 1000,
      auto_mix: this.autoMix,
      key_lock_available: this.keyLockAvailable,
      pipeline_latency_ms: this.pipelineLatency * 1000,
    };
  }

  private emitDeck(ch: DeckChannel): void {
    ch.snapshot = this.buildDeckSnapshot(ch);
    this.notify();
  }

  private emitMaster(): void {
    this.masterSnapshot = this.buildMasterSnapshot();
    this.notify();
  }

  private notify(): void {
    for (const l of Array.from(this.listeners)) l();
  }
}

let singleton: AudioEngine | null = null;

/** The app-wide engine. Created on first use, never at import time. */
export function getAudioEngine(): AudioEngine {
  if (!singleton) {
    singleton = new AudioEngine();
    // Dev builds: `__aidjAudio.lastSeekLatencyMs`, `.getCacheStats()` in DevTools.
    if ((import.meta as any).env?.DEV) (globalThis as any).__aidjAudio = singleton;
  }
  return singleton;
}
