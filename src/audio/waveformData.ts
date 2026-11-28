/**
 * High-resolution waveform summary computed from real decoded PCM.
 *
 * 16,000 bins per track regardless of length (≈13 ms per bin for a 3:30 track).
 * Each bin stores the peak (outer transient envelope), the RMS (inner energy
 * core) and a brightness value from the zero-crossing rate, used to colour the
 * waveform (bass-heavy bins warm, bright/hi-hat bins cool).
 */

export const WAVEFORM_BINS = 16_000;

export interface WaveformBins {
  bins: number;
  durationMs: number;
  /** Max |sample| per bin, 0–1. */
  peak: Float32Array;
  /** RMS per bin, 0–1. */
  rms: Float32Array;
  /** Zero-crossing rate per bin, normalised 0–1 over the track. */
  brightness: Float32Array;
}

/**
 * Summarises PCM channels (as from `AudioBuffer.getChannelData`) into `bins`
 * bins. One pass, no allocation per sample: ≈ 10 M samples in tens of ms.
 */
export function computeWaveform(channels: Float32Array[], sampleRate: number, bins = WAVEFORM_BINS): WaveformBins {
  const n = channels[0]?.length ?? 0;
  const peak = new Float32Array(bins);
  const rms = new Float32Array(bins);
  const zcr = new Float32Array(bins);
  const brightness = new Float32Array(bins);
  if (n === 0 || channels.length === 0) return { bins, durationMs: 0, peak, rms, brightness };
  const nc = channels.length;
  const inv = 1 / nc;
  for (let b = 0; b < bins; b++) {
    const a = Math.floor((b * n) / bins);
    const e = Math.max(a + 1, Math.floor(((b + 1) * n) / bins));
    let pk = 0, ss = 0, zc = 0, prev = 0;
    for (let i = a; i < e && i < n; i++) {
      let v = 0;
      for (let c = 0; c < nc; c++) v += channels[c][i];
      v *= inv;
      const av = v < 0 ? -v : v;
      if (av > pk) pk = av;
      ss += v * v;
      if ((v >= 0) !== (prev >= 0)) zc++;
      prev = v;
    }
    const len = Math.min(e, n) - a;
    peak[b] = Math.min(1, pk);
    rms[b] = Math.min(1, Math.sqrt(ss / Math.max(1, len)));
    zcr[b] = zc / Math.max(1, len);
  }
  // Brightness: zero-crossing rate scaled to the track's own 5th–95th percentile.
  const sorted = Float32Array.from(zcr).sort();
  const lo = sorted[Math.floor(bins * 0.05)];
  const hi = sorted[Math.floor(bins * 0.95)];
  const span = hi - lo > 1e-9 ? hi - lo : 1;
  for (let b = 0; b < bins; b++) brightness[b] = Math.max(0, Math.min(1, (zcr[b] - lo) / span));
  return { bins, durationMs: (n / sampleRate) * 1000, peak, rms, brightness };
}
