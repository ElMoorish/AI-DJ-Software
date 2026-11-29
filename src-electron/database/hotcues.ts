import { DatabaseManager } from './index';
import {
  HOT_CUE_SLOTS, HotCue, HotCueSet, StructureAnalysis, emptyCueSet, makeUserCue,
} from '../../src/audio/cues';

interface CueRow {
  slot: number;
  position_ms: number;
  label: string;
  color: string;
  source: 'ai' | 'user';
  basis: HotCue['basis'];
}

interface StructureRow {
  bpm: number | null;
  duration_ms: number | null;
  beats_json: string;
  downbeats_json: string;
  sections_json: string;
  backend_json: string | null;
  analyzed_at: string;
}

export interface StoredStructure extends StructureAnalysis {
  analyzed_at: string;
}

const parse = <T>(json: string | null | undefined, fallback: T): T => {
  try { return json ? JSON.parse(json) as T : fallback; } catch { return fallback; }
};

const validSlot = (slot: number) => Number.isInteger(slot) && slot >= 0 && slot < HOT_CUE_SLOTS;

/** Hot cues and beat/section analysis per track. */
export class HotCueRepository {
  constructor(private db: DatabaseManager) { }

  async getCues(trackId: string): Promise<HotCueSet> {
    const rows = await this.db.all<CueRow>(
      'SELECT slot, position_ms, label, color, source, basis FROM hot_cues WHERE track_id = ? ORDER BY slot', [trackId]);
    const set = emptyCueSet();
    for (const r of rows) if (validSlot(r.slot)) set[r.slot] = { ...r };
    return set;
  }

  /**
   * Stores AI cues. User cues are never overwritten, and AI cues for slots the
   * new analysis left empty are removed.
   */
  async saveAiCues(trackId: string, cues: HotCueSet): Promise<void> {
    for (let slot = 0; slot < HOT_CUE_SLOTS; slot++) {
      const c = cues[slot];
      if (c) {
        await this.db.run(`
          INSERT INTO hot_cues (track_id, slot, position_ms, label, color, source, basis, updated_at)
          VALUES (?, ?, ?, ?, ?, 'ai', ?, CURRENT_TIMESTAMP)
          ON CONFLICT(track_id, slot) DO UPDATE SET
            position_ms = excluded.position_ms, label = excluded.label, color = excluded.color,
            basis = excluded.basis, updated_at = CURRENT_TIMESTAMP
          WHERE hot_cues.source = 'ai'`,
          [trackId, slot, c.position_ms, c.label, c.color, c.basis]);
      } else {
        await this.db.run(`DELETE FROM hot_cues WHERE track_id = ? AND slot = ? AND source = 'ai'`, [trackId, slot]);
      }
    }
  }

  /** Creates or moves a cue; it becomes a user cue (protected from AI regeneration). */
  async setCue(trackId: string, slot: number, positionMs: number, label?: string): Promise<HotCueSet> {
    if (!validSlot(slot)) throw new Error(`Invalid hot cue slot: ${slot}`);
    if (!Number.isFinite(positionMs) || positionMs < 0) throw new Error('Invalid hot cue position');
    const existing = (await this.getCues(trackId))[slot];
    const cue = makeUserCue(slot, positionMs, label ?? existing?.label);
    await this.db.run(`
      INSERT INTO hot_cues (track_id, slot, position_ms, label, color, source, basis, updated_at)
      VALUES (?, ?, ?, ?, ?, 'user', 'manual', CURRENT_TIMESTAMP)
      ON CONFLICT(track_id, slot) DO UPDATE SET
        position_ms = excluded.position_ms, label = excluded.label, color = excluded.color,
        source = 'user', basis = 'manual', updated_at = CURRENT_TIMESTAMP`,
      [trackId, slot, cue.position_ms, cue.label, existing?.color ?? cue.color]);
    return this.getCues(trackId);
  }

  async deleteCue(trackId: string, slot: number): Promise<HotCueSet> {
    if (!validSlot(slot)) throw new Error(`Invalid hot cue slot: ${slot}`);
    await this.db.run('DELETE FROM hot_cues WHERE track_id = ? AND slot = ?', [trackId, slot]);
    return this.getCues(trackId);
  }

  /** Drops user overrides so the next generation fills every slot from AI. */
  async resetToAi(trackId: string): Promise<void> {
    await this.db.run(`DELETE FROM hot_cues WHERE track_id = ?`, [trackId]);
  }

  async getStructure(trackId: string): Promise<StoredStructure | null> {
    const r = await this.db.get<StructureRow>('SELECT * FROM track_structure WHERE track_id = ?', [trackId]);
    if (!r) return null;
    return {
      bpm: r.bpm ?? 0,
      duration_ms: r.duration_ms ?? 0,
      beats_ms: parse(r.beats_json, []),
      downbeats_ms: parse(r.downbeats_json, []),
      sections: parse(r.sections_json, []),
      backend: parse(r.backend_json, undefined),
      analyzed_at: r.analyzed_at,
    };
  }

  async saveStructure(trackId: string, a: StructureAnalysis): Promise<void> {
    await this.db.run(`
      INSERT INTO track_structure (track_id, bpm, duration_ms, beats_json, downbeats_json, sections_json, backend_json, analyzed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(track_id) DO UPDATE SET
        bpm = excluded.bpm, duration_ms = excluded.duration_ms, beats_json = excluded.beats_json,
        downbeats_json = excluded.downbeats_json, sections_json = excluded.sections_json,
        backend_json = excluded.backend_json, analyzed_at = CURRENT_TIMESTAMP`,
      [trackId, a.bpm, a.duration_ms, JSON.stringify(a.beats_ms), JSON.stringify(a.downbeats_ms),
        JSON.stringify(a.sections), a.backend ? JSON.stringify(a.backend) : null]);
    // One tempo everywhere (library table, filters, playlists): the beat grid's.
    if (a.bpm > 0) await this.db.run('UPDATE audio_features SET bpm = ? WHERE track_id = ?', [a.bpm, trackId]);
  }

  /** Make every view's tempo the beat grid's (the feature step's estimate was less accurate). */
  async syncGridTempos(): Promise<void> {
    await this.db.run(`
      UPDATE audio_features SET bpm = (SELECT s.bpm FROM track_structure s WHERE s.track_id = audio_features.track_id)
      WHERE EXISTS (SELECT 1 FROM track_structure s WHERE s.track_id = audio_features.track_id AND s.bpm > 0
                    AND ABS(s.bpm - COALESCE(audio_features.bpm, 0)) > 0.001)`);
  }

  /** Analysed tracks that have no beat/section analysis yet. */
  async tracksMissingStructure(limit = 20): Promise<string[]> {
    const rows = await this.db.all<{ track_id: string }>(`
      SELECT t.track_id FROM tracks t
      LEFT JOIN track_structure s ON s.track_id = t.track_id
      WHERE s.track_id IS NULL AND t.is_analyzed = 1
      LIMIT ?`, [limit]);
    return rows.map(r => r.track_id);
  }
}
