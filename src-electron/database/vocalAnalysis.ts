import axios from 'axios';
import * as fs from 'fs';
import { DatabaseManager } from './index';
import { hmacSign } from '../security';
import { ffmpegPath } from '../audio/ffmpeg';
import { VocalMap } from '../audio/vocals';

const POLL_MS = 500;
/** Demucs on the CPU takes a while on a long track. */
const TIMEOUT_MS = 15 * 60 * 1000;

export interface TrackVocals {
    map: VocalMap;
    /** Instrumental stem; null when the file has gone (the map is still used for placement). */
    instrumentalPath: string | null;
}

interface SidecarJob {
    status: 'queued' | 'running' | 'done' | 'error';
    stage: string;
    percent: number;
    result: (VocalMap & { instrumental_path: string; model: string; device: string }) | null;
    error: string | null;
}

/**
 * Vocal map + instrumental stem per track (ml-sidecar/vocals.py, Demucs), cached in
 * `track_vocals` so each track is separated once. Used by the mix renderer to keep two lead
 * vocals apart in every transition (audio/vocals.ts).
 */
export class VocalAnalyzer {
    private readonly sidecarUrl = 'http://127.0.0.1:7433';
    private readonly running = new Map<string, Promise<TrackVocals | null>>();
    /** Last reason the sidecar could not separate (e.g. demucs missing): don't retry every track. */
    private unavailable: { reason: string; at: number } | null = null;

    constructor(private db: DatabaseManager, private apiKey: string, private stemDir: string) { }

    async get(trackId: string): Promise<TrackVocals | null> {
        const row = await this.db.get<{ map_json: string; instrumental_path: string | null }>(
            'SELECT map_json, instrumental_path FROM track_vocals WHERE track_id = ?', [trackId]);
        if (!row) return null;
        try {
            const map = JSON.parse(row.map_json) as VocalMap;
            const inst = row.instrumental_path && fs.existsSync(row.instrumental_path) ? row.instrumental_path : null;
            return { map, instrumentalPath: inst };
        } catch { return null; }
    }

    /** Why separation can't run right now (null = it can, as far as we know). */
    unavailableReason(): string | null {
        if (this.unavailable && Date.now() - this.unavailable.at < 10 * 60 * 1000) return this.unavailable.reason;
        return null;
    }

    /** Cached map, or a new separation (joins one already running). Null on failure. */
    async ensure(trackId: string, onProgress?: (percent: number, stage: string) => void): Promise<TrackVocals | null> {
        const have = await this.get(trackId);
        if (have && have.instrumentalPath) return have;
        if (this.unavailableReason()) return have;
        const existing = this.running.get(trackId);
        if (existing) return existing;
        const job = this.run(trackId, onProgress).finally(() => this.running.delete(trackId));
        this.running.set(trackId, job);
        return (await job) ?? have;
    }

    private async run(trackId: string, onProgress?: (percent: number, stage: string) => void): Promise<TrackVocals | null> {
        const track = await this.db.get<{ file_path: string }>('SELECT file_path FROM tracks WHERE track_id = ?', [trackId]);
        if (!track) return null;
        try {
            const body = { file_path: track.file_path, output_dir: this.stemDir, ffmpeg_path: ffmpegPath() };
            const headers = { 'X-API-Key': this.apiKey, 'X-Signature': hmacSign(this.apiKey, JSON.stringify(body)) };
            const start = await axios.post(`${this.sidecarUrl}/vocals`, body, { headers, timeout: 15000 });
            const jobId: string = start.data.job_id;
            const t0 = Date.now();
            let job: SidecarJob;
            for (; ;) {
                await new Promise(r => setTimeout(r, POLL_MS));
                job = (await axios.get(`${this.sidecarUrl}/vocals/${jobId}`, { headers, timeout: 15000 })).data;
                if (job.status === 'done' || job.status === 'error') break;
                onProgress?.(job.percent, job.stage);
                if (Date.now() - t0 > TIMEOUT_MS) throw new Error('Vocal separation timed out');
            }
            if (job.status === 'error' || !job.result) throw new Error(job.error ?? 'Vocal separation failed');
            const r = job.result;
            const map: VocalMap = { frame_ms: r.frame_ms, vmr_db: r.vmr_db, vocal_db: r.vocal_db };
            await this.db.run(
                `INSERT OR REPLACE INTO track_vocals (track_id, map_json, instrumental_path, model, analyzed_at)
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [trackId, JSON.stringify(map), r.instrumental_path, `${r.model}/${r.device}`]);
            await this.db.audit('VOCAL_ANALYSIS', trackId, 'SUCCESS', `${r.model}/${r.device}`);
            return { map, instrumentalPath: r.instrumental_path };
        } catch (e: any) {
            const msg = String(e?.response?.data?.detail ?? e?.message ?? e);
            // Sidecar down or Demucs missing: every other track would fail the same way.
            if (e?.code === 'ECONNREFUSED' || /not installed|No module named/i.test(msg)) this.unavailable = { reason: msg, at: Date.now() };
            await this.db.audit('VOCAL_ANALYSIS', trackId, 'FAILURE', msg).catch(() => { });
            console.warn('[Vocals]', trackId, msg);
            return null;
        }
    }
}
