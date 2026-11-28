/**
 * SQL builders for the library: combined search + filters, and live facets.
 * Pure (no DB handle) so the generated SQL and parameters are unit-testable.
 */

export interface LibraryQuery {
  /** Free text; every whitespace-separated token must match title, artist, album, genre or key. */
  search?: string;
  /** Any of these genres ("Unknown" = no genre yet). */
  genres?: string[];
  /** Any of these Camelot keys. */
  keys?: string[];
  bpmMin?: number | null;
  bpmMax?: number | null;
  /** 0–1 */
  energyMin?: number | null;
  energyMax?: number | null;
  limit?: number;
}

export interface Facet { value: string; count: number }

export interface LibraryFacets {
  total: number;
  matched: number;
  genres: Facet[];
  keys: Facet[];
  /** Whole-library bounds, rounded outwards to whole BPM (null when nothing is analysed). */
  bpm: { min: number; max: number } | null;
  energy: { min: number; max: number } | null;
}

export const TRACK_COLUMNS = `t.*, f.bpm, f.bpm_confidence, f.key_camelot, f.energy, f.danceability, f.intro_end_ms, f.drop_start_ms,
  f.outro_start_ms, f.phrase_boundaries_json, f.vocal_segments_json, f.beatgrid_json, c.genre_primary, c.mood_primary`;

export const FROM = `FROM tracks t
  LEFT JOIN audio_features f ON t.track_id = f.track_id
  LEFT JOIN classifications c ON t.track_id = c.track_id`;

export const GENRE_EXPR = `COALESCE(NULLIF(TRIM(c.genre_primary), ''), 'Unknown')`;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, m => '\\' + m);

/** WHERE clause for `q`, optionally ignoring one facet (for that facet's own counts). */
export function buildWhere(q: LibraryQuery, ignore?: 'genres' | 'keys'): { where: string; params: unknown[] } {
  const cond: string[] = [];
  const params: unknown[] = [];
  for (const tok of (q.search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    const like = `%${escapeLike(tok)}%`;
    cond.push(`(t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\' OR t.album LIKE ? ESCAPE '\\' OR ${GENRE_EXPR} LIKE ? ESCAPE '\\' OR f.key_camelot = ? COLLATE NOCASE)`);
    params.push(like, like, like, like, tok);
  }
  if (ignore !== 'genres' && q.genres?.length) {
    cond.push(`${GENRE_EXPR} IN (${q.genres.map(() => '?').join(',')})`);
    params.push(...q.genres);
  }
  if (ignore !== 'keys' && q.keys?.length) {
    cond.push(`f.key_camelot IN (${q.keys.map(() => '?').join(',')})`);
    params.push(...q.keys);
  }
  if (q.bpmMin != null) { cond.push('f.bpm >= ?'); params.push(q.bpmMin); }
  if (q.bpmMax != null) { cond.push('f.bpm <= ?'); params.push(q.bpmMax); }
  if (q.energyMin != null) { cond.push('f.energy >= ?'); params.push(q.energyMin); }
  if (q.energyMax != null) { cond.push('f.energy <= ?'); params.push(q.energyMax); }
  return { where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', params };
}

export function buildTrackQuery(q: LibraryQuery): { sql: string; params: unknown[] } {
  const { where, params } = buildWhere(q);
  const limit = Math.max(1, Math.min(q.limit ?? 5000, 20000));
  return {
    sql: `SELECT ${TRACK_COLUMNS} ${FROM} ${where} ORDER BY t.artist COLLATE NOCASE, t.title COLLATE NOCASE LIMIT ?`,
    params: [...params, limit],
  };
}

/** Facet statements: each facet counts tracks matching every *other* active filter. */
export function buildFacetQueries(q: LibraryQuery) {
  const all = buildWhere(q);
  const g = buildWhere(q, 'genres');
  const k = buildWhere(q, 'keys');
  const keyWhere = k.where ? `${k.where} AND f.key_camelot IS NOT NULL AND f.key_camelot <> ''` : `WHERE f.key_camelot IS NOT NULL AND f.key_camelot <> ''`;
  return {
    total: { sql: 'SELECT COUNT(*) AS n FROM tracks', params: [] as unknown[] },
    matched: { sql: `SELECT COUNT(*) AS n ${FROM} ${all.where}`, params: all.params },
    genres: { sql: `SELECT ${GENRE_EXPR} AS value, COUNT(*) AS count ${FROM} ${g.where} GROUP BY value ORDER BY count DESC, value`, params: g.params },
    keys: { sql: `SELECT f.key_camelot AS value, COUNT(*) AS count ${FROM} ${keyWhere} GROUP BY value ORDER BY value`, params: k.params },
    bounds: { sql: 'SELECT MIN(bpm) AS bmin, MAX(bpm) AS bmax, MIN(energy) AS emin, MAX(energy) AS emax FROM audio_features WHERE bpm > 0', params: [] as unknown[] },
  };
}

/** Sorts Camelot keys musically (1A, 1B, 2A … 12B) instead of as text. */
export function sortCamelot(values: Facet[]): Facet[] {
  const n = (v: string) => { const m = /^(\d{1,2})([AB])$/i.exec(v); return m ? Number(m[1]) * 2 + (m[2].toUpperCase() === 'B' ? 1 : 0) : 999; };
  return [...values].sort((a, b) => n(a.value) - n(b.value) || a.value.localeCompare(b.value));
}
