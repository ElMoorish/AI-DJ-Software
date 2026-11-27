/**
 * Pure transport math for one deck, driven by the hardware audio clock.
 *
 * The playhead is never polled or integrated from timers. It is derived from
 * an anchor `(contextTime, positionSec)` taken when playback (re)started, the
 * current `AudioContext.currentTime`, the playback rate and the loop window.
 * Every function here is side-effect free so it can be unit-tested without a
 * real AudioContext.
 */

export interface LoopWindow {
  /** Loop start in seconds, already snapped to a sample frame. */
  startSec: number;
  /** Loop end in seconds, already snapped to a sample frame. */
  endSec: number;
}

export interface TransportAnchor {
  /** `AudioContext.currentTime` at which the source started at `positionSec`. */
  contextTime: number;
  /** Track position (seconds) at `contextTime`. */
  positionSec: number;
  /** Playback rate in effect since the anchor (1 = normal speed). */
  rate: number;
}

/** Minimum loop length: one 1/64 beat at 200 BPM is ~4.7 ms; keep >= 1 ms. */
export const MIN_LOOP_SEC = 0.001;

/** Rounds a time to the nearest sample frame boundary at `sampleRate`. */
export function snapToFrame(sec: number, sampleRate: number): number {
  if (!(sampleRate > 0)) throw new Error('snapToFrame: sampleRate must be > 0');
  return Math.round(sec * sampleRate) / sampleRate;
}

/** Converts seconds to an integer sample frame index. */
export function secToFrame(sec: number, sampleRate: number): number {
  return Math.round(sec * sampleRate);
}

/**
 * Builds a frame-aligned loop window clamped to `[0, durationSec]`.
 * Returns null when the requested window is empty or inverted.
 */
export function makeLoopWindow(
  startSec: number,
  endSec: number,
  sampleRate: number,
  durationSec: number,
): LoopWindow | null {
  const s = snapToFrame(Math.max(0, Math.min(startSec, durationSec)), sampleRate);
  const e = snapToFrame(Math.max(0, Math.min(endSec, durationSec)), sampleRate);
  if (e - s < MIN_LOOP_SEC) return null;
  return { startSec: s, endSec: e };
}

/**
 * Folds a linear (un-looped) position into the loop window the same way
 * `AudioBufferSourceNode` does: once the playhead reaches `endSec` it wraps to
 * `startSec`. Positions before the loop start are left untouched, matching the
 * Web Audio spec (a source started before loopStart plays into the loop).
 */
export function foldIntoLoop(linearSec: number, loop: LoopWindow | null): number {
  if (!loop || linearSec < loop.endSec) return linearSec;
  const len = loop.endSec - loop.startSec;
  return loop.startSec + ((linearSec - loop.startSec) % len);
}

/**
 * Current track position from the audio clock.
 * Clamped to `[0, durationSec]` when no loop is active.
 */
export function positionAt(
  anchor: TransportAnchor,
  contextTime: number,
  loop: LoopWindow | null,
  durationSec: number,
): number {
  const elapsed = Math.max(0, contextTime - anchor.contextTime) * anchor.rate;
  const linear = anchor.positionSec + elapsed;
  const folded = foldIntoLoop(linear, loop);
  return Math.max(0, Math.min(folded, durationSec));
}

/**
 * Re-anchors at `contextTime` (used when the rate changes mid-play) so the
 * position stays continuous: the new anchor carries the current position.
 */
export function reanchor(
  anchor: TransportAnchor,
  contextTime: number,
  newRate: number,
  loop: LoopWindow | null,
  durationSec: number,
): TransportAnchor {
  return {
    contextTime,
    positionSec: positionAt(anchor, contextTime, loop, durationSec),
    rate: newRate,
  };
}

/** Clamps a seek target into the playable range. */
export function clampSeek(sec: number, durationSec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.max(0, Math.min(sec, durationSec));
}

/** Loop length in seconds for `beats` beats at `bpm`. */
export function beatsToSec(beats: number, bpm: number): number {
  if (!(bpm > 0)) throw new Error('beatsToSec: bpm must be > 0');
  return (60 / bpm) * beats;
}
