/**
 * End to end through FFmpeg + Rubber Band: two "songs" that sing all the way through, each with
 * an instrumental stem, stretched to one master tempo and rendered. In the transition, the
 * incoming voice must stay out until the swap and the outgoing one must be gone after it.
 * Skipped when this machine's FFmpeg can't render (no Rubber Band).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { renderMix, decodeRegion } from '../../src-electron/audio/render';
import { VocalMap } from '../../src-electron/audio/vocals';

const SR = 44100;
const ff = spawnSync(process.env.AIDJ_FFMPEG || 'ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
const canRender = ff.status === 0 && /rubberband/.test(ff.stdout ?? '');

function wav(file: string, x: Float32Array) {
    const n = x.length / 2, b = Buffer.alloc(44 + n * 4);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(SR, 24);
    b.writeUInt32LE(SR * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
    for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + 2 * i);
    fs.writeFileSync(file, b);
}

/** A song at `bpm`: kick on every beat, a bass note, and a held "voice" at `voiceHz`; also its instrumental. */
function song(dir: string, name: string, bpm: number, bars: number, voiceHz: number, bassHz: number) {
    const beat = 60 / bpm, n = Math.round(bars * 4 * beat * SR);
    const inst = new Float32Array(2 * n), full = new Float32Array(2 * n);
    for (let f = 0; f < n; f++) {
        const t = f / SR, tb = t % beat;
        const kick = 0.5 * Math.exp(-tb * 25) * Math.sin(2 * Math.PI * 50 * tb);
        const bass = 0.15 * Math.sin(2 * Math.PI * bassHz * t);
        const voice = 0.15 * Math.sin(2 * Math.PI * voiceHz * t);
        inst[2 * f] = inst[2 * f + 1] = kick + bass;
        full[2 * f] = full[2 * f + 1] = kick + bass + voice;
    }
    const file = path.join(dir, `${name}.wav`), instFile = path.join(dir, `${name}_instrumental.wav`);
    wav(file, full); wav(instFile, inst);
    const durationMs = (n / SR) * 1000;
    const frames = Math.ceil(durationMs / 100);
    const vocals: VocalMap = { frame_ms: 100, vmr_db: Array(frames).fill(-6), vocal_db: Array(frames).fill(-20) };
    return { file, instFile, durationMs, bpm, vocals };
}

/** Level of a tone in [fromMs, toMs) of interleaved stereo: Goertzel over 250 ms blocks (so a few
 * cents of stretcher pitch error can't null it), RMS over the blocks. */
function tone(x: Float32Array, hz: number, fromMs: number, toMs: number): number {
    const a = Math.round(fromMs / 1000 * SR), b = Math.round(toMs / 1000 * SR), blk = Math.round(0.25 * SR);
    const w = 2 * Math.PI * hz / SR;
    let p = 0, k = 0;
    for (let s = a; s + blk <= b; s += blk, k++) {
        let s1 = 0, s2 = 0;
        for (let f = s; f < s + blk; f++) { const s0 = x[2 * f] + 2 * Math.cos(w) * s1 - s2; s2 = s1; s1 = s0; }
        p += (s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2) / (blk * blk);
    }
    return k ? Math.sqrt(p / k) : 0;
}
const db = (x: number) => 20 * Math.log10(x);

describe.skipIf(!canRender)('vocal hand-over, rendered with FFmpeg', () => {
    it('stem swap: two singing tracks never sing together, through the time-stretch', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidj-vox-'));
        const A = song(dir, 'a', 120, 48, 1000, 55);
        const B = song(dir, 'b', 126, 48, 700, 62);
        const bar = (bpm: number) => 240_000 / bpm;
        const tracks = [A, B].map((s, i) => ({
            title: `S${i}`, artist: 'x', file_path: s.file, duration_ms: s.durationMs, bpm: s.bpm, first_downbeat_ms: 0,
            mix_in_ms: 0, mix_out_ms: 24 * bar(s.bpm), transition_ms: 16 * bar(s.bpm), grid_locked: true,
            vocals: s.vocals, instrumental_path: s.instFile,
        }));
        const out = path.join(dir, 'mix.wav');
        const report = await renderMix({ tracks, output_path: out, format: 'wav', quality: 'standard', lockGrids: false });
        const t = report.transitions[0];
        expect(t.vocal).toMatchObject({ technique: 'stem-swap', stemsUsed: 2 });
        expect(t.bars).toBe(16);
        const x = await decodeRegion(out, 0, report.durationMs, 1, SR);
        const barMs = t.lengthMs / t.bars;
        const at = t.atMs, swap = t.swapAtMs;
        const ref = tone(x, 1000, at - 4 * barMs, at);                         // A's voice alone, before the blend
        // Before the swap: B's voice ≥ 40 dB under A's; after it: A's voice ≥ 40 dB under B's.
        const bBefore = tone(x, 700, at + barMs, swap - barMs);
        const aBefore = tone(x, 1000, at + barMs, swap - barMs);
        const aAfter = tone(x, 1000, swap + barMs / 2, at + t.lengthMs);
        const bAfter = tone(x, 700, swap + barMs / 2, at + t.lengthMs);
        expect(db(aBefore / bBefore)).toBeGreaterThan(40);
        expect(db(bAfter / aAfter)).toBeGreaterThan(40);
        expect(db(aBefore / ref)).toBeGreaterThan(-3);                          // A sings on, unharmed
        // The instrumentals still blend: B's bass is in after the swap, A's kick/bass not cut early.
        expect(tone(x, 62, swap + barMs, at + t.lengthMs)).toBeGreaterThan(0.02);
        fs.rmSync(dir, { recursive: true, force: true });
    }, 120_000);

    it('without stems the vocal range is handed over by EQ', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidj-vox-'));
        const A = song(dir, 'a', 120, 48, 1000, 55);
        const B = song(dir, 'b', 126, 48, 700, 62);
        const bar = (bpm: number) => 240_000 / bpm;
        const tracks = [A, B].map((s, i) => ({
            title: `S${i}`, artist: 'x', file_path: s.file, duration_ms: s.durationMs, bpm: s.bpm, first_downbeat_ms: 0,
            mix_in_ms: 0, mix_out_ms: 24 * bar(s.bpm), transition_ms: 16 * bar(s.bpm), grid_locked: true, vocals: s.vocals,
        }));
        const out = path.join(dir, 'mix.wav');
        const report = await renderMix({ tracks, output_path: out, format: 'wav', quality: 'standard', lockGrids: false, vocalMode: 'swap' });
        const t = report.transitions[0];
        expect(t.vocal.technique).toBe('mid-swap');
        const x = await decodeRegion(out, 0, report.durationMs, 1, SR);
        // Both sing all the way through: the blend was shortened to the shortest phrase.
        expect(t.bars).toBe(4);
        expect(t.vocal.shortenedFromBars).toBe(16);
        const beatMs = t.lengthMs / t.bars / 4;
        const end = t.atMs + t.lengthMs;
        const bBefore = tone(x, 700, t.atMs + 2 * beatMs, t.swapAtMs - beatMs);
        const aBefore = tone(x, 1000, t.atMs + 2 * beatMs, t.swapAtMs - beatMs);
        const aAfter = tone(x, 1000, t.swapAtMs + beatMs, end - beatMs);
        const bAfter = tone(x, 700, t.swapAtMs + beatMs, end - beatMs);
        expect(db(aBefore / bBefore)).toBeGreaterThan(18);
        expect(db(bAfter / aAfter)).toBeGreaterThan(18);
        fs.rmSync(dir, { recursive: true, force: true });
    }, 120_000);
});
