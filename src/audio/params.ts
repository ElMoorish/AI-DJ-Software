/**
 * Parameter mapping and click-free smoothing for the Web Audio graph.
 *
 * All continuous controls (EQ, channel volume, crossfader, master, rate) are
 * moved with `AudioParam.setTargetAtTime`, an exponential approach whose time
 * constant is short enough to feel instant but long enough that no step
 * discontinuity (click / zipper noise) reaches the output.
 */

/** Time constants in seconds. ~63% of the way after one constant, ~99% after five. */
export const SMOOTHING = {
  /** EQ band gain changes (dB). */
  eq: 0.012,
  /** Channel fader. */
  volume: 0.008,
  /** Crossfader position. */
  crossfader: 0.006,
  /** Master output. */
  master: 0.01,
  /** Pitch / nudge playbackRate. */
  rate: 0.02,
} as const;

/** Length of the micro-fade used to splice sources on seek / play / stop. */
export const DECLICK_SEC = 0.004;

/** EQ band layout (Hz). Low/high are shelves, mid is a peaking bell. */
export const EQ_BANDS = {
  low: { type: 'lowshelf' as BiquadFilterType, frequency: 250 },
  mid: { type: 'peaking' as BiquadFilterType, frequency: 1000, q: 0.7 },
  high: { type: 'highshelf' as BiquadFilterType, frequency: 4000 },
};

export const EQ_MIN_DB = -12;
export const EQ_MAX_DB = 6;
export const VOLUME_MAX = 1.5;
export const RATE_MIN = 0.9;
export const RATE_MAX = 1.1;

export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

export function clampEqDb(db: number): number { return clamp(db, EQ_MIN_DB, EQ_MAX_DB); }

/** Converts decibels to linear amplitude. */
export function dbToGain(db: number): number { return Math.pow(10, db / 20); }

/** Converts linear amplitude to decibels (-Infinity for silence). */
export function gainToDb(gain: number): number {
  return gain > 0 ? 20 * Math.log10(gain) : -Infinity;
}

export type CrossfadeCurve = 'equal_power' | 'linear' | 's_curve' | 'instant_cut';

/**
 * Deck A / Deck B gains for crossfader position `t` in [0, 1].
 * Equal-power keeps perceived loudness constant through the middle.
 */
export function crossfadeGains(t: number, curve: CrossfadeCurve = 'equal_power'): [number, number] {
  const x = clamp(t, 0, 1);
  switch (curve) {
    case 'linear':
      return [1 - x, x];
    case 's_curve': {
      const s = x * x * (3 - 2 * x);
      return [1 - s, s];
    }
    case 'instant_cut':
      return [x < 0.5 ? 1 : 0, x >= 0.5 ? 1 : 0];
    case 'equal_power':
    default:
      return [Math.cos((x * Math.PI) / 2), Math.sin((x * Math.PI) / 2)];
  }
}

/** Minimal AudioParam surface we touch, so tests can pass a fake. */
export interface SmoothableParam {
  value: number;
  cancelScheduledValues(startTime: number): unknown;
  setValueAtTime(value: number, startTime: number): unknown;
  setTargetAtTime(target: number, startTime: number, timeConstant: number): unknown;
}

/**
 * Glides `param` to `target` from `now` with an exponential approach.
 * Pending automation is cancelled first and the current value is pinned so the
 * curve always starts from where the parameter actually is.
 */
export function smoothTo(param: SmoothableParam, target: number, now: number, timeConstant: number): void {
  const current = param.value;
  param.cancelScheduledValues(now);
  param.setValueAtTime(current, now);
  param.setTargetAtTime(target, now, timeConstant);
}
