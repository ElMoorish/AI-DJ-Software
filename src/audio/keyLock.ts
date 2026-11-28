/**
 * Key lock: keeps a track's musical key while its tempo changes.
 *
 * The deck's AudioBufferSourceNode still does the (sample-accurate) tempo
 * change, which also shifts pitch by the rate ratio, like vinyl. Key lock then
 * pitch-shifts that audio back by −12·log2(rate) semitones with Signalsmith
 * Stretch (MIT, WASM in an AudioWorklet), so transport, loops and scheduling
 * are untouched.
 *
 * The shifter has a fixed latency. Every deck always passes through either
 * the shifter or a plain delay of exactly that latency, so decks stay aligned
 * whether key lock is engaged or not, and toggling it is a crossfade between
 * two time-aligned paths.
 */

/** A real-time pitch shifter inserted into a deck's signal path. */
export interface PitchShifter {
  readonly input: AudioNode;
  readonly output: AudioNode;
  /** Input → output delay in seconds (constant). */
  readonly latencySec: number;
  /** Shift by `semitones` for audio leaving the shifter from context time `atCtx`. */
  setSemitones(semitones: number, atCtx: number): void;
  dispose(): void;
}

export type PitchShifterFactory = (ctx: AudioContext) => Promise<PitchShifter>;

/** Semitone shift that cancels the pitch change of playing at `rate`. */
export function semitonesForRate(rate: number): number {
  return rate > 0 ? -12 * Math.log2(rate) : 0;
}

/**
 * Stretcher block length (ms); its input→output latency equals this.
 * Measured on real music (log-spectrum alignment, method checked against a
 * known +8 % shift): 60 ms leaves bass 20–40 cents off; 90 ms keeps bass
 * within ~7 cents and mids within 0.5 cents; 120 ms is no better (5–10 c).
 */
export const KEYLOCK_BLOCK_MS = 90;

/** Engage the shifter above this rate deviation, release it below the lower one (hysteresis). */
export const KEYLOCK_ENGAGE = 0.003;
export const KEYLOCK_RELEASE = 0.001;

/** Whether the shifted path should be audible, given the current state. */
export function keyLockEngaged(enabled: boolean, rate: number, wasEngaged: boolean): boolean {
  if (!enabled) return false;
  const dev = Math.abs(rate - 1);
  return wasEngaged ? dev > KEYLOCK_RELEASE : dev > KEYLOCK_ENGAGE;
}

/** Signalsmith Stretch in live-input mode. */
export const createSignalsmithShifter: PitchShifterFactory = async (ctx) => {
  const mod: any = await import('signalsmith-stretch');
  const create = mod.default ?? mod;
  const node: any = await create(ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  // Latency equals the block length (see KEYLOCK_BLOCK_MS for the measured trade-off).
  await node.configure({ blockMs: KEYLOCK_BLOCK_MS });
  const latencySec: number = await node.latency();
  await node.schedule({ active: true, semitones: 0, output: ctx.currentTime });
  return {
    input: node,
    output: node,
    latencySec,
    setSemitones: (semitones, atCtx) => { void node.schedule({ semitones, output: atCtx }); },
    dispose: () => { try { node.disconnect(); } catch { /* already */ } },
  };
};
