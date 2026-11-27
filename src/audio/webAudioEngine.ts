/**
 * In-memory PCM Web Audio engine (renderer process).
 *
 * Graph per deck:
 *   AudioBufferSourceNode → declick Gain → EQ low (shelf) → EQ mid (peak)
 *     → EQ high (shelf) → channel fader Gain → crossfader Gain ─┐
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
 */
import { DeckState } from '../types';
import { PcmCache, PcmCacheStats, DEFAULT_PCM_CACHE_BYTES } from './pcmCache';
import {
  LoopWindow, TransportAnchor, beatsToSec, clampSeek, makeLoopWindow, positionAt, reanchor,
} from './transport';
import {
  CrossfadeCurve, DECLICK_SEC, EQ_BANDS, RATE_MAX, RATE_MIN, SMOOTHING, VOLUME_MAX,
  clamp, clampEqDb, crossfadeGains, gainToDb, smoothTo,
} from './params';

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
  playback_rate: number;
}

export interface EngineMasterState {
  crossfader: number;
  crossfader_curve: CrossfadeCurve;
  master_volume: number;
  context_state: AudioContextState | 'uninitialised';
  sample_rate: number;
  base_latency_ms: number;
  output_latency_ms: number;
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
  rate: number;
  eqDb: Record<EqBand, number>;
  volume: number;

  snapshot: EngineDeckState;
}

const DEFAULT_LOOP_BEATS = 4;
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
    this.stopSource(ch);
    ch.playing = false;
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
    Object.assign(ch, {
      meta: null, buffer: null, status: 'empty', error: null, playing: false,
      pausedSec: 0, cueSec: 0, loop: null, loopActive: false,
    });
    this.emitDeck(ch);
  }

  // ───────────────────────── transport ─────────────────────────

  async play(deck: DeckId): Promise<void> {
    const ch = this.channels()[deck];
    if (!ch.buffer || ch.playing) return;
    const ctx = this.context();
    if (ctx.state === 'suspended') await ctx.resume();
    if (ch.playing) return; // a concurrent play() won while we awaited
    let from = ch.pausedSec;
    if (from >= ch.buffer.duration - 1e-6) from = 0;
    this.startSource(ch, from);
    ch.playing = true;
    this.emitDeck(ch);
  }

  pause(deck: DeckId): void {
    const ch = this.channels()[deck];
    if (!ch.playing) return;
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

  /** Jumps to `ms` and keeps playing (hot-cue behaviour). Starts if paused. */
  async jumpTo(deck: DeckId, ms: number): Promise<void> {
    const ch = this.channels()[deck];
    if (!ch.buffer) return;
    this.seek(deck, ms);
    if (!ch.playing) await this.play(deck);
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

  /** Pitch nudge / tempo: rate in [0.9, 1.1]. The playhead stays continuous. */
  setPlaybackRate(deck: DeckId, rate: number): void {
    const ch = this.channels()[deck];
    const r = clamp(rate, RATE_MIN, RATE_MAX);
    const now = this.context().currentTime;
    if (ch.playing && ch.buffer) {
      ch.prev = { anchor: ch.anchor, loop: this.activeLoop(ch) };
      ch.anchor = reanchor(ch.anchor, now, r, this.activeLoop(ch), ch.buffer.duration);
      if (ch.source) smoothTo(ch.source.playbackRate, r, now, SMOOTHING.rate);
    }
    ch.rate = r;
    this.emitDeck(ch);
  }

  setCrossfader(value: number, curve: CrossfadeCurve = this.crossfaderCurve): void {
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
    this.applyCrossfader(false);
    this.masterSnapshot = this.buildMasterSnapshot();
    ctx.onstatechange = () => this.emitMaster();
    return ctx;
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
    const fader = ctx.createGain();
    const xfade = ctx.createGain();
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(fader);
    fader.connect(xfade);
    xfade.connect(master);

    const ch: DeckChannel = {
      id, meta: null, buffer: null, status: 'empty', error: null, loadToken: 0,
      source: null, sourceGain: null, eqLow, eqMid, eqHigh, fader, xfade,
      playing: false, anchor: { contextTime: 0, positionSec: 0, rate: 1 }, prev: null,
      pausedSec: 0, cueSec: 0, loop: null, loopActive: false, rate: 1,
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
    const t = this.audibleContextTime();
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

  private startSource(ch: DeckChannel, offsetSec: number): void {
    const ctx = this.context();
    const buffer = ch.buffer!;
    const loop = this.activeLoop(ch);
    let offset = clampSeek(offsetSec, buffer.duration);
    // Activating a loop behind the playhead re-enters it (also keeps the
    // engine's position model identical to the source node's behaviour).
    if (loop && offset >= loop.endSec) offset = loop.startSec;

    const when = ctx.currentTime;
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
    g.connect(ch.eqLow);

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

  /** Fades the live source out over DECLICK_SEC and releases it. */
  private stopSource(ch: DeckChannel): void {
    const src = ch.source;
    const g = ch.sourceGain;
    ch.source = null;
    ch.sourceGain = null;
    if (!src || !g || !this.ctx) return;
    const now = this.ctx.currentTime;
    g.gain.cancelScheduledValues(now);
    g.gain.setValueAtTime(g.gain.value, now);
    g.gain.linearRampToValueAtTime(0, now + DECLICK_SEC);
    try { src.stop(now + DECLICK_SEC + 0.001); } catch { /* not started */ }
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
      bpm: (ch.meta?.bpm ?? 0) * ch.rate,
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
