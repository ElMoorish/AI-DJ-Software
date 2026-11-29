/**
 * Auto gain: every loaded track is brought to the same loudness (RMS of its non-silent
 * part), the target the offline renderer uses, so a live blend neither jumps nor sags.
 */
export const AUTO_GAIN_TARGET_DB = -12;
export const AUTO_GAIN_MAX_DB = 9;
/** A fade-out has started once the level is this far under the body. */
export const AUDIBLE_END_DROP_DB = 6;

/** RMS of the non-silent part (0.1 s blocks under −60 dBFS ignored), sampling every `stride`-th frame. */
export function activeRms(channels: Float32Array[], sampleRate: number, stride = 4): number {
  if (!channels.length) return 0;
  const n = channels[0].length;
  const block = Math.max(stride, Math.round(sampleRate * 0.1));
  let sum = 0, count = 0;
  for (let i = 0; i < n; i += block) {
    let s = 0, c = 0;
    const end = Math.min(n, i + block);
    for (let j = i; j < end; j += stride) for (const ch of channels) { s += ch[j] * ch[j]; c++; }
    if (c && s / c > 1e-6) { sum += s; count += c; }
  }
  return count ? Math.sqrt(sum / count) : 0;
}

/**
 * Where the track's audio ends for mixing purposes (seconds): the end of the last 0.5 s block
 * within AUDIBLE_END_DROP_DB of the body's loudness. A file's own fade-out (or silent tail) comes after it,
 * and a transition must be over before it, or the blend sags into the fade.
 */
export function audibleEndSec(channels: Float32Array[], sampleRate: number, stride = 4): number {
  if (!channels.length) return 0;
  const n = channels[0].length;
  const block = Math.round(sampleRate * 0.5);
  const db: number[] = [];
  for (let i = 0; i < n; i += block) {
    let s = 0, c = 0;
    const end = Math.min(n, i + block);
    for (let j = i; j < end; j += stride) for (const ch of channels) { s += ch[j] * ch[j]; c++; }
    db.push(10 * Math.log10(s / Math.max(1, c) + 1e-12));
  }
  const body = [...db].sort((a, b) => a - b)[Math.floor(db.length * 0.6)] ?? -120;
  let last = db.length - 1;
  while (last > 0 && db[last] < body - AUDIBLE_END_DROP_DB) last--;
  return Math.min(n / sampleRate, (last + 1) * 0.5);
}

/** Gain in dB that brings `rms` to the target, limited to ±AUTO_GAIN_MAX_DB (0 for silence). */
export function autoGainDb(rms: number): number {
  if (!(rms > 0)) return 0;
  const db = AUTO_GAIN_TARGET_DB - 20 * Math.log10(rms);
  return Math.max(-AUTO_GAIN_MAX_DB, Math.min(AUTO_GAIN_MAX_DB, db));
}
