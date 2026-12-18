import axios from 'axios';
import { assessMixability, saveMixability } from '../audio/mixability';
import { DatabaseManager } from './index';
import { HotCueRepository } from './hotcues';
import { StructureAnalysis, generateHotCues } from '../../src/audio/cues';
import { hmacSign } from '../security';

export type StructureStage = 'queued' | 'loading' | 'beats' | 'structure' | 'saving' | 'done' | 'error';

export interface StructureProgress {
  trackId: string;
  status: 'running' | 'done' | 'error';
  stage: StructureStage;
  percent: number;
  error?: string;
}

interface SidecarJob {
  status: 'queued' | 'running' | 'done' | 'error';
  stage: StructureStage;
  percent: number;
  result: StructureAnalysis | null;
  error: string | null;
}

const POLL_MS = 400;
const TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Runs beat/downbeat + section analysis in the ML sidecar and turns it into
 * hot cues. One job per track at a time; progress is reported via `onProgress`.
 */
export class StructureAnalyzer {
  private readonly sidecarUrl = 'http://127.0.0.1:7433';
  private readonly running = new Map<string, Promise<StructureAnalysis | null>>();
  private readonly lastProgress = new Map<string, StructureProgress>();
  onProgress: (p: StructureProgress) => void = () => { };

  constructor(
    private db: DatabaseManager,
    private cues: HotCueRepository,
    private apiKey: string,
  ) { }

  isRunning(trackId: string): boolean { return this.running.has(trackId); }
  progressOf(trackId: string): StructureProgress | null { return this.lastProgress.get(trackId) ?? null; }

  /** Starts (or joins) the analysis of one track. Resolves null on failure. */
  analyze(trackId: string): Promise<StructureAnalysis | null> {
    const existing = this.running.get(trackId);
    if (existing) return existing;
    const job = this.run(trackId).finally(() => this.running.delete(trackId));
    this.running.set(trackId, job);
    return job;
  }

  async modelStatus(): Promise<unknown> {
    try {
      const res = await axios.get(`${this.sidecarUrl}/models/status`, {
        headers: { 'X-API-Key': this.apiKey }, timeout: 5000,
      });
      return { online: true, ...res.data };
    } catch (e: any) {
      return { online: false, error: e?.code === 'ECONNREFUSED' ? 'ML sidecar is not running' : (e?.message ?? String(e)) };
    }
  }

  /** Analyses every analysed track that has no structure yet (startup catch-up). */
  async runQueue(): Promise<void> {
    // Files that cannot be analysed (too long, too short, unreadable) stay "missing". Remember them
    // for this run so a batch made only of those does not end the queue before the rest is reached.
    const failed = new Set<string>();
    for (; ;) {
      const ids = (await this.cues.tracksMissingStructure(10 + failed.size)).filter(id => !failed.has(id));
      if (ids.length === 0) return;
      for (const id of ids) if (!(await this.analyze(id))) failed.add(id);
    }
  }

  private emit(p: StructureProgress) {
    this.lastProgress.set(p.trackId, p);
    this.onProgress(p);
  }

  private async run(trackId: string): Promise<StructureAnalysis | null> {
    const track = await this.db.get<{ file_path: string }>('SELECT file_path FROM tracks WHERE track_id = ?', [trackId]);
    if (!track) {
      this.emit({ trackId, status: 'error', stage: 'error', percent: 0, error: 'Track not found' });
      return null;
    }
    this.emit({ trackId, status: 'running', stage: 'queued', percent: 0 });
    try {
      const body = { file_path: track.file_path };
      const headers = { 'X-API-Key': this.apiKey, 'X-Signature': hmacSign(this.apiKey, JSON.stringify(body)) };
      const start = await axios.post(`${this.sidecarUrl}/structure`, body, { headers, timeout: 15000 });
      const jobId: string = start.data.job_id;

      const t0 = Date.now();
      let job: SidecarJob;
      for (; ;) {
        await new Promise(r => setTimeout(r, POLL_MS));
        job = (await axios.get(`${this.sidecarUrl}/structure/${jobId}`, { headers, timeout: 15000 })).data;
        if (job.status === 'done' || job.status === 'error') break;
        this.emit({ trackId, status: 'running', stage: job.stage, percent: job.percent });
        if (Date.now() - t0 > TIMEOUT_MS) throw new Error('Structure analysis timed out');
      }
      if (job.status === 'error' || !job.result) throw new Error(job.error ?? 'Structure analysis failed');

      this.emit({ trackId, status: 'running', stage: 'saving', percent: 96 });
      const result = job.result;
      await this.cues.saveStructure(trackId, result);
      // Mixability first: it measures where the kick and bass come in, which places the BEAT cue.
      let bassInMs: number | undefined;
      try {
        const m = await assessMixability(track.file_path, result.duration_ms, result.downbeats_ms);
        await saveMixability(this.db as any, trackId, { ...m, bassInMs: m.bassInMs ?? -1 });
        bassInMs = m.bassInMs;
      } catch (e) { console.warn('[Structure] mixability not measured:', (e as Error).message); }
      await this.cues.saveAiCues(trackId, generateHotCues(result, { bassInMs }));
      // Beat This! tempo is more precise than the spectral estimate.
      if (result.bpm > 0 && result.backend?.beats === 'beat_this') {
        await this.db.run('UPDATE audio_features SET bpm = ?, bpm_confidence = ? WHERE track_id = ?', [result.bpm, 0.95, trackId]);
      }
      await this.db.audit('STRUCTURE_ANALYSIS', trackId, 'SUCCESS',
        `bpm=${result.bpm} sections=${result.sections.length} beats=${result.backend?.beats}/${result.backend?.beats_device} structure=${result.backend?.structure}`);
      this.emit({ trackId, status: 'done', stage: 'done', percent: 100 });
      return result;
    } catch (e: any) {
      const msg = e?.response?.data?.detail ?? e?.message ?? String(e);
      await this.db.audit('STRUCTURE_ANALYSIS', trackId, 'FAILURE', String(msg)).catch(() => { });
      this.emit({ trackId, status: 'error', stage: 'error', percent: 0, error: String(msg) });
      return null;
    }
  }
}
