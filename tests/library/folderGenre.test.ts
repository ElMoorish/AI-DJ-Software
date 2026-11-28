import { describe, it, expect } from 'vitest';
import { folderGenre, normaliseFolderName, resolveGenre, backfillFolderGenres } from '../../src-electron/database/folderGenre';

describe('genre from folder names', () => {
  it('maps genre folders (Windows and POSIX paths), ignores others', () => {
    expect(folderGenre(String.raw`E:\DB AI DJ\tracks\house\a.mp3`)).toBe('house');
    expect(folderGenre('/music/Drum & Bass/2024/x.flac')).toBe('drum_and_bass');
    expect(folderGenre(String.raw`E:\DB AI DJ\tracks\brazilian_funk\b.mp3`)).toBe('brazilian_funk');
    expect(folderGenre(String.raw`C:\Users\me\Downloads\song.mp3`)).toBeNull();
    expect(normaliseFolderName('R&B')).toBe('r_and_b');
    expect(folderGenre('/m/R&B/x.mp3')).toBe('rnb');
  });

  it('the classifier wins when it has an answer', () => {
    expect(resolveGenre('tech_house', '/m/techno/x.mp3')).toBe('tech_house');
    expect(resolveGenre('Unknown', '/m/techno/x.mp3')).toBe('techno');
    expect(resolveGenre(null, '/m/x/y.mp3')).toBe('Unknown');
  });

  it('backfill updates Unknown rows and adds missing ones', async () => {
    const runs: [string, unknown[]][] = [];
    const db = {
      all: async () => [
        { track_id: 'a', file_path: '/m/house/a.mp3', genre_primary: 'Unknown', has_row: 1 },
        { track_id: 'b', file_path: '/m/techno/b.mp3', genre_primary: null, has_row: 0 },
        { track_id: 'c', file_path: '/m/misc/c.mp3', genre_primary: 'Unknown', has_row: 1 },
      ] as any,
      run: async (sql: string, p?: unknown[]) => { runs.push([sql, p ?? []]); },
    };
    expect(await backfillFolderGenres(db)).toBe(2);
    expect(runs[0][0]).toContain('UPDATE');
    expect(runs[0][1]).toEqual(['house', 'a']);
    expect(runs[1][0]).toContain('INSERT');
  });
});
