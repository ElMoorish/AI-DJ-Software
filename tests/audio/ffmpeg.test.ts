import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { describeProblems, ffmpegCandidates, parseCapabilities } from '../../src-electron/audio/ffmpeg';

const FILTERS = ` ... rubberband        A->A       Apply time-stretching and pitch-shifting.
 ... volume            A->A       Change input volume.`;
const ENCODERS = ` A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
 A....D flac                 FLAC (Free Lossless Audio Codec)`;

describe('FFmpeg capabilities', () => {
  it('finds Rubber Band and LAME in -filters / -encoders output', () => {
    const c = parseCapabilities('ffmpeg version 9.1-full_build Copyright', FILTERS, ENCODERS);
    expect(c).toEqual({ found: true, version: '9.1-full_build', rubberband: true, mp3: true, flac: true });
    expect(describeProblems(c, 'ffmpeg')).toEqual([]);
  });

  it('a build without them is reported, not silently used', () => {
    const c = parseCapabilities('ffmpeg version 6.0', ' ... volume  A->A  Change input volume.', ' A....D flac  FLAC');
    expect(c.rubberband).toBe(false);
    expect(c.mp3).toBe(false);
    const p = describeProblems(c, 'ffmpeg');
    expect(p.join(' ')).toMatch(/Rubber Band/);
    expect(p.join(' ')).toMatch(/MP3 encoder/);
  });

  it('missing binary', () => {
    const c = parseCapabilities(null, null, null);
    expect(c.found).toBe(false);
    expect(describeProblems(c, 'C:/nope/ffmpeg.exe')[0]).toMatch(/not found/);
  });

  it('candidates: AIDJ_FFMPEG, then the bundled copy, then vendor/ in the repo', () => {
    const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const c = ffmpegCandidates({ AIDJ_FFMPEG: '/x/ffmpeg' } as any, '/app/resources', '/repo');
    expect(c).toEqual(['/x/ffmpeg', path.join('/app/resources', 'ffmpeg', exe), path.join('/repo', 'vendor', 'ffmpeg', `${process.platform}-${process.arch}`, exe)]);
    expect(ffmpegCandidates({} as any, undefined, '/repo')).toHaveLength(1);
  });
});
