/**
 * ID3/Vorbis/APEv2 Tag Write-back (SOC2 Rule 2: local only, no network calls)
 * Writes computed AI analysis data back to audio file metadata tags.
 * Uses node-id3 for MP3, ffmpeg -metadata for FLAC/OGG/AAC/WAV.
 */
import { spawn } from 'child_process';
import * as path from 'path';
import { ffmpegPath } from '../audio/ffmpeg';
import {
    Id3Frame, commFrame, geobFrame, readComm, readGeob, readTxxx, textFrame, txxxFrame, upsertFrames,
} from './id3';
import { MARKERS2_DESCRIPTION, SeratoCue, encodeMarkers2 } from './serato';

export interface AnalysisTags {
    bpm?: number;
    key?: string;          // e.g. "8A" (Camelot)
    genre?: string;
    mood?: string;
    energy?: number;       // 0.0–1.0, written as comment
    /** Hot cues, written as a Serato Markers2 GEOB frame (MP3 only). */
    cues?: SeratoCue[];
}

export interface TagWriteResult {
    /** Hot cues embedded (0 for formats where Serato cues are not written). */
    cuesWritten: number;
    format: string;
}

/** Write tags using FFmpeg (works for all formats via -metadata) */
async function writeTagsViaFFmpeg(filePath: string, tags: AnalysisTags): Promise<void> {
    const ext = path.extname(filePath).toLowerCase().slice(1);
    const tmpPath = filePath.replace(/(\.\w+)$/, '__tagged$1');

    const metaArgs: string[] = [];
    if (tags.bpm != null) metaArgs.push('-metadata', `BPM=${Math.round(tags.bpm)}`);
    if (tags.key) metaArgs.push('-metadata', `INITIALKEY=${tags.key}`);
    if (tags.genre) metaArgs.push('-metadata', `GENRE=${tags.genre}`);
    if (tags.mood) metaArgs.push('-metadata', `MOOD=${tags.mood}`);
    if (tags.energy != null) metaArgs.push('-metadata', `COMMENT=Energy:${tags.energy.toFixed(2)}`);

    if (metaArgs.length === 0) return;

    await new Promise<void>((resolve, reject) => {
        const args = [
            '-y',
            '-i', filePath,
            ...metaArgs,
            '-codec', 'copy',
            tmpPath,
        ];

        const proc = spawn(ffmpegPath(), args, { stdio: 'ignore', windowsHide: true });
        proc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg tag write failed with code ${code}`));
        });
        proc.on('error', err => {
            if (err.message.includes('ENOENT')) {
                reject(new Error('FFmpeg not found — cannot write tags to non-MP3 files.'));
            } else {
                reject(err);
            }
        });
    });

    // Atomic replace: temp → original
    const fs = await import('fs/promises');
    await fs.rename(tmpPath, filePath);
}

/** Frames this app owns; everything else in the tag is preserved byte-for-byte. */
function isOurFrame(f: Id3Frame): boolean {
    if (['TBPM', 'TKEY', 'TCON'].includes(f.id)) return true;
    if (f.id === 'TXXX') return readTxxx(f.body).description === 'MOOD';
    if (f.id === 'COMM') return readComm(f.body).description === COMMENT_DESCRIPTION;
    if (f.id === 'GEOB') return readGeob(f.body).description === MARKERS2_DESCRIPTION;
    return false;
}

const COMMENT_DESCRIPTION = 'AI DJ';

/**
 * MP3: rewrites only our ID3 frames (TBPM, TKEY, TCON, TXXX:MOOD, COMM "AI DJ",
 * GEOB "Serato Markers2") and keeps all other frames and the audio unchanged.
 * Written to a temp file, then renamed over the original.
 */
async function writeTagsMP3(filePath: string, tags: AnalysisTags): Promise<TagWriteResult> {
    const fs = await import('fs/promises');
    const original = await fs.readFile(filePath);
    const frames: Id3Frame[] = [];
    if (tags.bpm != null && tags.bpm > 0) frames.push(textFrame('TBPM', String(Math.round(tags.bpm))));
    if (tags.key) frames.push(textFrame('TKEY', tags.key));
    if (tags.genre) frames.push(textFrame('TCON', tags.genre));
    if (tags.mood) frames.push(txxxFrame('MOOD', tags.mood));
    if (tags.energy != null) frames.push(commFrame(COMMENT_DESCRIPTION, `Energy:${tags.energy.toFixed(2)}`));
    const cues = tags.cues ?? [];
    if (cues.length) {
        frames.push(geobFrame(MARKERS2_DESCRIPTION, encodeMarkers2({ trackColor: '#FFFFFF', bpmLock: false, cues })));
    }
    // Only replace the kinds of frame we are writing now: a value we don't have
    // (e.g. no mood yet) never deletes what is already in the file.
    const writing = new Set(frames.map(f => f.id));
    const updated = upsertFrames(original, frames, f => isOurFrame(f) && writing.has(f.id));
    const tmp = `${filePath}.aidj-tmp`;
    await fs.writeFile(tmp, updated);
    try {
        await fs.rename(tmp, filePath);
    } catch (e) {
        await fs.rm(tmp, { force: true });
        throw e;
    }
    return { cuesWritten: cues.length, format: 'mp3' };
}

/**
 * Write AI analysis tags to any audio file.
 * Dispatches to node-id3 for MP3, ffmpeg for everything else.
 */
export async function writeTags(filePath: string, tags: AnalysisTags): Promise<TagWriteResult> {
    if (!filePath) throw new Error('No file path provided');

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.mp3') return writeTagsMP3(filePath, tags);
    // FLAC, OGG, AAC, AIFF, WAV, OPUS: text tags via ffmpeg; Serato cues are not embedded.
    await writeTagsViaFFmpeg(filePath, tags);
    return { cuesWritten: 0, format: ext.slice(1) };
}
