/**
 * Genre from the library's folder layout, used when the genre classifier gives
 * nothing (its ONNX/PT models are not shipped, so it currently never does).
 * A track in ".../house/x.mp3" or ".../Drum & Bass/x.mp3" gets that genre; folders
 * that are not genre names (tracks, music, downloads...) give nothing.
 */
import * as path from 'path';

/** Normalised folder name → genre slug (the slugs the sequencer's aliases use). */
const GENRE_FOLDERS: Record<string, string> = {
  house: 'house', deep_house: 'deep_house', tech_house: 'tech_house', techhouse: 'tech_house',
  afro_house: 'afro_house', progressive_house: 'progressive_house', melodic_house: 'melodic_house',
  techno: 'techno', melodic_techno: 'melodic_techno', hard_techno: 'hard_techno', minimal: 'minimal_techno',
  trance: 'trance', psytrance: 'psytrance',
  drum_and_bass: 'drum_and_bass', drum_n_bass: 'drum_and_bass', drumandbass: 'drum_and_bass', dnb: 'drum_and_bass', jungle: 'jungle',
  dubstep: 'dubstep', bass: 'bass', bass_ukg: 'bass_ukg', ukg: 'uk_garage', uk_garage: 'uk_garage', garage: 'uk_garage',
  afrobeats: 'afrobeats', afrobeat: 'afrobeats', afro: 'afrobeats', amapiano: 'amapiano',
  hip_hop: 'hip_hop', hiphop: 'hip_hop', rap: 'rap', trap: 'trap', drill: 'drill',
  rnb: 'rnb', r_and_b: 'rnb', randb: 'rnb', soul: 'soul',
  phonk: 'phonk', brazilian_phonk: 'brazilian_phonk',
  brazilian_funk: 'brazilian_funk', funk_brasileiro: 'brazilian_funk', baile_funk: 'brazilian_funk', funk_carioca: 'brazilian_funk',
  reggaeton: 'reggaeton', dancehall: 'dancehall', reggae: 'reggae', latin: 'latin',
  disco: 'disco', nu_disco: 'nu_disco', funk: 'funk', pop: 'pop', edm: 'edm', electro: 'electro', breaks: 'breaks',
};

export function normaliseFolderName(name: string): string {
  return name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** Genre slug from the nearest of the file's three parent folders that is a genre name. */
export function folderGenre(filePath: string): string | null {
  const p = filePath.includes('\\') ? path.win32 : path.posix;
  let dir = p.dirname(filePath);
  for (let i = 0; i < 3; i++) {
    const g = GENRE_FOLDERS[normaliseFolderName(p.basename(dir))];
    if (g) return g;
    const up = p.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** Classifier result, else the folder's genre, else 'Unknown'. */
export function resolveGenre(classifierGenre: string | null | undefined, filePath: string): string {
  if (classifierGenre && classifierGenre !== 'Unknown') return classifierGenre;
  return folderGenre(filePath) ?? 'Unknown';
}

interface Db {
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<unknown>;
}

/** Fill in folder genres for tracks the classifier left 'Unknown'. Returns how many changed. */
export async function backfillFolderGenres(db: Db): Promise<number> {
  const rows = await db.all<{ track_id: string; file_path: string; genre_primary: string | null; has_row: number }>(`
    SELECT t.track_id, t.file_path, c.genre_primary, (c.track_id IS NOT NULL) AS has_row
    FROM tracks t LEFT JOIN classifications c ON c.track_id = t.track_id
    WHERE c.track_id IS NULL OR c.genre_primary IS NULL OR c.genre_primary = 'Unknown'`);
  let n = 0;
  for (const r of rows) {
    const g = folderGenre(r.file_path);
    if (!g) continue;
    if (r.has_row) await db.run('UPDATE classifications SET genre_primary = ? WHERE track_id = ?', [g, r.track_id]);
    else await db.run(`INSERT INTO classifications (track_id, genre_primary, mood_primary, genre_confidence, mood_confidence)
                       VALUES (?, ?, 'Unknown', 0, 0)`, [r.track_id, g]);
    n++;
  }
  return n;
}
