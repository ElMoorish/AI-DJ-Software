/**
 * Minimal in-process fake of the Web Audio API surface AudioEngine uses.
 * Records parameter automation and source start/stop calls so tests can
 * assert on scheduling without a real audio device.
 */

export type ParamEvent =
  | { kind: 'set'; value: number }
  | { kind: 'setValueAtTime'; value: number; time: number }
  | { kind: 'setTargetAtTime'; target: number; time: number; tc: number }
  | { kind: 'linearRamp'; value: number; time: number }
  | { kind: 'cancel'; time: number }
  | { kind: 'curve'; values: number[]; time: number; duration: number };

export class FakeParam {
  events: ParamEvent[] = [];
  private _v: number;
  constructor(v = 0) { this._v = v; }
  get value() { return this._v; }
  set value(v: number) { this._v = v; this.events.push({ kind: 'set', value: v }); }
  cancelScheduledValues(time: number) { this.events.push({ kind: 'cancel', time }); return this; }
  setValueAtTime(value: number, time: number) { this.events.push({ kind: 'setValueAtTime', value, time }); return this; }
  setTargetAtTime(target: number, time: number, tc: number) {
    this.events.push({ kind: 'setTargetAtTime', target, time, tc });
    this._v = target; // tests read the eventual value
    return this;
  }
  linearRampToValueAtTime(value: number, time: number) {
    this.events.push({ kind: 'linearRamp', value, time });
    this._v = value;
    return this;
  }
  setValueCurveAtTime(values: Float32Array, time: number, duration: number) {
    this.events.push({ kind: 'curve', values: Array.from(values), time, duration });
    this._v = values[values.length - 1];
    return this;
  }
  lastTarget(): number | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.kind === 'setTargetAtTime') return e.target;
    }
    return undefined;
  }
}

class FakeNode {
  outputs: FakeNode[] = [];
  connect(n: FakeNode) { this.outputs.push(n); return n; }
  disconnect() { this.outputs = []; }
}

export class FakeGain extends FakeNode { gain = new FakeParam(1); }

export class FakeDelay extends FakeNode { delayTime = new FakeParam(0); }

/** Stand-in for the Signalsmith key-lock shifter: records scheduled semitone shifts. */
export class FakeShifter {
  input = new FakeGain();
  output = this.input;
  semitones: { st: number; at: number }[] = [];
  disposed = false;
  constructor(readonly latencySec = 0.05) { }
  setSemitones(st: number, at: number) { this.semitones.push({ st, at }); }
  dispose() { this.disposed = true; }
}

export class FakeBiquad extends FakeNode {
  type = 'peaking';
  frequency = new FakeParam(350);
  Q = new FakeParam(1);
  gain = new FakeParam(0);
}

export class FakeAnalyser extends FakeNode {
  fftSize = 2048;
  fill = 0;
  getFloatTimeDomainData(arr: Float32Array) { arr.fill(this.fill); }
}

export class FakeBufferSource extends FakeNode {
  buffer: FakeAudioBuffer | null = null;
  playbackRate = new FakeParam(1);
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  onended: (() => void) | null = null;
  startedAt: { when: number; offset: number } | null = null;
  stoppedAt: number | null = null;
  start(when: number, offset: number) { this.startedAt = { when, offset }; }
  stop(when: number) { this.stoppedAt = when; }
  /** Simulates the audio thread finishing the buffer. */
  end() { this.onended?.(); }
}

export class FakeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly duration: number;
  constructor(readonly sampleRate: number, durationSec: number, channels = 2) {
    this.numberOfChannels = channels;
    this.length = Math.round(durationSec * sampleRate);
    this.duration = this.length / sampleRate;
  }
}

export class FakeAudioContext {
  currentTime = 0;
  sampleRate = 48000;
  baseLatency = 0.01;
  outputLatency = 0.02;
  state: 'suspended' | 'running' | 'closed' = 'running';
  destination = new FakeNode();
  onstatechange: (() => void) | null = null;
  sources: FakeBufferSource[] = [];
  decodeCalls = 0;
  /** Duration given to decoded buffers. */
  decodeDurationSec = 180;

  createGain() { return new FakeGain(); }
  createDelay(_max?: number) { return new FakeDelay(); }
  createBiquadFilter() { return new FakeBiquad(); }
  createAnalyser() { return new FakeAnalyser(); }
  createBufferSource() { const s = new FakeBufferSource(); this.sources.push(s); return s; }
  async resume() { this.state = 'running'; }
  async close() { this.state = 'closed'; }
  async decodeAudioData(_bytes: ArrayBuffer) {
    this.decodeCalls++;
    return new FakeAudioBuffer(44100, this.decodeDurationSec);
  }
  /** Simulated output latency (s). 0 → no timestamp, engine uses currentTime. */
  outputLag = 0;
  /** Fixed performance.now() paired with the timestamp (engine `now` should return it). */
  perfNow = 1000;
  getOutputTimestamp() {
    if (!this.outputLag) return { contextTime: 0, performanceTime: 0 };
    return { contextTime: Math.max(0, this.currentTime - this.outputLag), performanceTime: this.perfNow };
  }

  liveSources() { return this.sources.filter(s => s.startedAt && s.stoppedAt === null); }
}
