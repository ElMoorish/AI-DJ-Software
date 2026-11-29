import { describe, it, expect } from 'vitest';
import { activeRms, audibleEndSec, autoGainDb, AUTO_GAIN_MAX_DB, AUTO_GAIN_TARGET_DB } from '../../src/audio/autoGain';

const SR = 8000;
const sine = (amp: number, sec: number, silentFrom = Infinity) =>
  Float32Array.from({ length: SR * sec }, (_, i) => (i / SR >= silentFrom ? 0 : amp * Math.sin(2 * Math.PI * 440 * i / SR)));

describe('auto gain', () => {
  it('measures the non-silent part only', () => {
    const loud = sine(0.5, 10), half = sine(0.5, 10, 5);         // second half silent
    expect(activeRms([loud], SR)).toBeCloseTo(0.5 / Math.SQRT2, 2);
    expect(activeRms([half], SR)).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('brings tracks to the target, within limits', () => {
    const rms = 10 ** (-18 / 20);
    expect(autoGainDb(rms)).toBeCloseTo(AUTO_GAIN_TARGET_DB + 18, 6);    // +6 dB
    expect(autoGainDb(1e-4)).toBe(AUTO_GAIN_MAX_DB);
    expect(autoGainDb(1)).toBe(-AUTO_GAIN_MAX_DB);
    expect(autoGainDb(0)).toBe(0);
  });

  it('audible end: before a fade-out or a silent tail', () => {
    // 60 s at full level, then an 8 s fade to silence, then 4 s of silence.
    const n = SR * 72, x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR, g = t < 60 ? 1 : t < 68 ? 10 ** ((-30 * (t - 60) / 8) / 20) : 0;
      x[i] = 0.5 * g * Math.sin(2 * Math.PI * 440 * t);
    }
    const end = audibleEndSec([x], SR);
    expect(end).toBeGreaterThan(60);
    expect(end).toBeLessThan(62.5);                          // -6 dB is reached 1.6 s into the fade
    expect(audibleEndSec([sine(0.5, 30)], SR)).toBeCloseTo(30, 6);   // no fade: the whole file
  });
});
