/**
 * Which FFmpeg the app runs, and what it can do.
 *
 * Order: AIDJ_FFMPEG (an explicit binary), the copy bundled with the app
 * (resources/ffmpeg/, from vendor/ffmpeg/<platform>/ at build time), a copy in
 * vendor/ffmpeg/<platform>/ when running from the repo, then `ffmpeg` on PATH.
 *
 * Rendering needs the rubberband filter (tempo change with the key kept) and,
 * for MP3, the libmp3lame encoder: many FFmpeg builds lack one or both.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const PLATFORM_DIR = `${process.platform}-${process.arch}`;

export function ffmpegCandidates(env = process.env, resourcesPath = (process as any).resourcesPath as string | undefined, repoRoot = path.resolve(__dirname, '..', '..', '..')): string[] {
    const out: string[] = [];
    if (env.AIDJ_FFMPEG) out.push(env.AIDJ_FFMPEG);
    if (resourcesPath) out.push(path.join(resourcesPath, 'ffmpeg', EXE));
    out.push(path.join(repoRoot, 'vendor', 'ffmpeg', PLATFORM_DIR, EXE));
    return out;
}

let resolved: string | null = null;

/** The FFmpeg binary to spawn: the first candidate file that exists, else `ffmpeg` (PATH). */
export function ffmpegPath(): string {
    if (resolved) return resolved;
    const env = process.env.AIDJ_FFMPEG;
    // An explicit AIDJ_FFMPEG is used even if missing, so a wrong setting shows up as "not found".
    resolved = env ? env : (ffmpegCandidates().find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) ?? 'ffmpeg');
    return resolved;
}

export interface FfmpegStatus {
    found: boolean;
    path: string;
    /** 'bundled' (shipped with the app or vendor/), 'env' (AIDJ_FFMPEG), 'system' (PATH). */
    source: 'bundled' | 'env' | 'system';
    version?: string;
    rubberband: boolean;
    mp3: boolean;
    flac: boolean;
    /** Everything the renderer needs. */
    canRender: boolean;
    /** What is missing, in words for the UI; empty when everything is there. */
    problems: string[];
}

function run(bin: string, args: string[]): Promise<string | null> {
    return new Promise(resolve => {
        let out = '';
        let p;
        try { p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return resolve(null); }
        p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
        p.on('error', () => resolve(null));
        p.on('close', code => resolve(code === 0 ? out : null));
    });
}

/** Parses `ffmpeg -version`, `-filters` and `-encoders` output. */
export function parseCapabilities(version: string | null, filters: string | null, encoders: string | null) {
    return {
        found: version != null,
        version: version?.match(/ffmpeg version (\S+)/)?.[1],
        rubberband: !!filters && /^\s*\S*\s+rubberband\s/m.test(filters),
        mp3: !!encoders && /^\s*A\S*\s+libmp3lame\s/m.test(encoders),
        flac: !!encoders && /^\s*A\S*\s+flac\s/m.test(encoders),
    };
}

export function describeProblems(c: ReturnType<typeof parseCapabilities>, bin: string): string[] {
    if (!c.found) return [`FFmpeg was not found (${bin}). Rendering, mixability checks and tags for non-MP3 files need it.`];
    const p: string[] = [];
    if (!c.rubberband) p.push('This FFmpeg has no Rubber Band (rubberband filter): mixes cannot be time-stretched with the key kept.');
    if (!c.mp3) p.push('This FFmpeg has no MP3 encoder (libmp3lame): render to WAV or FLAC instead.');
    return p;
}

let cached: Promise<FfmpegStatus> | null = null;

/** Probes the resolved FFmpeg once per run (pass `refresh` to probe again). */
export function ffmpegStatus(refresh = false): Promise<FfmpegStatus> {
    if (cached && !refresh) return cached;
    cached = (async () => {
        const bin = ffmpegPath();
        const [v, f, e] = await Promise.all([
            run(bin, ['-hide_banner', '-version']), run(bin, ['-hide_banner', '-filters']), run(bin, ['-hide_banner', '-encoders']),
        ]);
        const c = parseCapabilities(v, f, e);
        const source: FfmpegStatus['source'] = process.env.AIDJ_FFMPEG ? 'env' : bin === 'ffmpeg' ? 'system' : 'bundled';
        const problems = describeProblems(c, bin);
        return { ...c, path: bin, source, canRender: c.found && c.rubberband, problems };
    })();
    return cached;
}
