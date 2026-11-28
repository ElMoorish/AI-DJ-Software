import * as crypto from 'crypto';

export type BatchKind = 'write-tags' | 'analyze';

export interface BatchItem { trackId: string; title: string }

export interface BatchIssue { trackId: string; title: string; message: string }

export interface BatchProgress {
  jobId: string;
  kind: BatchKind;
  status: 'running' | 'done' | 'cancelled';
  total: number;
  done: number;
  failed: number;
  current: BatchItem | null;
  errors: BatchIssue[];
  /** Non-fatal notes (e.g. cues not embedded for a non-MP3 file). */
  warnings: BatchIssue[];
}

/** Work for one track; may return a warning message. */
export type BatchWork = (item: BatchItem) => Promise<string | void>;

/**
 * Runs a batch over tracks one at a time, reporting progress after each.
 * Cancellation takes effect between tracks (the current one finishes cleanly,
 * so no file is left half-written). One failing track never stops the batch.
 */
export class BatchRunner {
  private readonly jobs = new Map<string, { cancel: boolean; progress: BatchProgress }>();
  onProgress: (p: BatchProgress) => void = () => { };

  start(kind: BatchKind, items: BatchItem[], work: BatchWork): BatchProgress {
    const jobId = crypto.randomUUID();
    const progress: BatchProgress = { jobId, kind, status: 'running', total: items.length, done: 0, failed: 0, current: null, errors: [], warnings: [] };
    const job = { cancel: false, progress };
    this.jobs.set(jobId, job);
    void (async () => {
      for (const item of items) {
        if (job.cancel) break;
        progress.current = item;
        this.emit(progress);
        try {
          const warning = await work(item);
          if (warning) progress.warnings.push({ ...item, message: warning });
        } catch (e: any) {
          progress.failed++;
          progress.errors.push({ ...item, message: String(e?.message ?? e).slice(0, 300) });
        }
        progress.done++;
      }
      progress.current = null;
      progress.status = job.cancel ? 'cancelled' : 'done';
      this.emit(progress);
      setTimeout(() => this.jobs.delete(jobId), 60_000);
    })();
    return { ...progress };
  }

  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.progress.status !== 'running') return false;
    job.cancel = true;
    return true;
  }

  private emit(p: BatchProgress) {
    this.onProgress({ ...p, errors: [...p.errors], warnings: [...p.warnings] });
  }
}
