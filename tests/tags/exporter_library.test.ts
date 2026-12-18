import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { buildFacetQueries, buildTrackQuery, buildWhere, sortCamelot } from '../../src-electron/database/libraryQuery';
import {
  alignToHotCues, buildCueSheet, clampTransitionMs, exportRekordboxXml, rekordboxLocation, rekordboxTonality, renderTimeline,
} from '../../src-electron/playlist/exporter';

describe('library query builder', () => {
  it('no filters → no WHERE', () => {
    expect(buildWhere({}).where).toBe('');
  });

  it('every search token must match; LIKE wildcards in input are escaped', () => {
    const { where, params } = buildWhere({ search: '  bad  100%_mix ' });
    expect(where.match(/LIKE \? ESCAPE/g)!.length).toBe(8);               // 2 tokens × 4 text fields
    expect(params).toContain('%bad%');
    expect(params).toContain('%100\\%\\_mix%');
  });

  it('multi-genre and multi-key IN lists, ranges', () => {
    const { where, params } = buildWhere({ genres: ['House', 'Techno'], keys: ['8A'], bpmMin: 120, bpmMax: 130, energyMin: 0.4 });
    expect(where).toContain("IN (?,?)");
    expect(where).toContain('f.key_camelot IN (?)');
    expect(where).toContain('f.bpm >= ?');
    expect(params).toEqual(['House', 'Techno', '8A', 120, 130, 0.4]);
  });

  it('each facet ignores its own filter (counts show what selecting more would add)', () => {
    const f = buildFacetQueries({ genres: ['House'], keys: ['8A'] });
    expect(f.genres.params).toEqual(['8A']);
    expect(f.keys.params).toEqual(['House']);
    expect(f.matched.params).toEqual(['House', '8A']);
  });

  it('limit is bounded and Camelot keys sort musically', () => {
    expect(buildTrackQuery({ limit: 10 ** 9 }).params.at(-1)).toBe(20000);
    expect(sortCamelot([{ value: '12A', count: 1 }, { value: '2B', count: 1 }, { value: '2A', count: 1 }, { value: '10A', count: 1 }]).map(k => k.value))
      .toEqual(['2A', '2B', '10A', '12A']);
  });
});

describe('Rekordbox XML', () => {
  const xml = exportRekordboxXml({
    name: 'Set & "Night"', playlist_id: 'p', tracks: [{
      position: 1, file_path: 'E:\\DB AI DJ\\tracks\\house\\Café #1 [x].mp3', title: 'Café <Mix>', artist: 'A&B',
      duration_ms: 215_000, bpm: 124, key_camelot: '6A', genre: 'House', sample_rate: 44100, bitrate: 320000,
      first_downbeat_ms: 990,
      cues: [{ slot: 5, position_ms: 124_871, label: 'BREAK', color: '#A855F7' }, { slot: 0, position_ms: 990, label: 'INTRO', color: '#22D3EE' }],
    }],
  });

  it('Location is a percent-encoded file://localhost URL with the drive letter kept', () => {
    expect(rekordboxLocation('E:\\DB AI DJ\\a #1?.mp3')).toBe('file://localhost/E:/DB%20AI%20DJ/a%20%231%3F.mp3');
    expect(xml).toContain('Location="file://localhost/E:/DB%20AI%20DJ/tracks/house/Caf%C3%A9%20%231%20%5Bx%5D.mp3"');
  });

  it('hot cues as POSITION_MARK Type 0, sorted by pad, with RGB; TEMPO anchor', () => {
    expect(xml).toContain('<TEMPO Inizio="0.990" Bpm="124.00" Metro="4/4" Battito="1" />');
    const marks = [...xml.matchAll(/<POSITION_MARK Name="([^"]+)" Type="0" Start="([\d.]+)" Num="(\d)" Red="(\d+)" Green="(\d+)" Blue="(\d+)" \/>/g)];
    expect(marks.map(m => [m[1], m[2], m[3]])).toEqual([['INTRO', '0.990', '0'], ['BREAK', '124.871', '5']]);
    expect(marks[1].slice(4)).toEqual(['168', '85', '247']);
  });

  it('key as a Rekordbox key name, 1-based TrackIDs referenced by the playlist', () => {
    expect(xml).toContain('Tonality="Gm"');                       // 6A
    expect(xml).toContain('TrackID="1"');
    expect(xml).toContain('<TRACK Key="1" />');
    expect(rekordboxTonality('8b')).toBe('C');
    expect(rekordboxTonality('13A')).toBeUndefined();
  });

  it('escapes XML and keeps attributes Rekordbox expects', () => {
    expect(xml).toContain('Name="Café &lt;Mix&gt;"');
    expect(xml).toContain('Artist="A&amp;B"');
    expect(xml).toContain('Name="Set &amp; &quot;Night&quot;"');
    expect(xml).toContain('Kind="MP3 File"');
    expect(xml).toContain('BitRate="320"');
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>/);
  });
});

describe('render timeline, cue sheet and cue-aligned mix points', () => {
  const tracks = [
    { title: 'One', artist: 'A', cue_in_ms: 0, cue_out_ms: 100_000, transition_duration_ms: 16_000 },
    { title: 'Two', artist: 'B', cue_in_ms: 2_000, cue_out_ms: 90_000, transition_duration_ms: 500 },   // < 1 s → cut
    { title: 'Three', artist: 'C', cue_in_ms: 0, cue_out_ms: 60_000, transition_duration_ms: 16_000 },
  ];

  it('matches the renderer layout (solo + transition)', () => {
    expect(clampTransitionMs(500)).toBe(0);
    expect(clampTransitionMs(90_000)).toBe(45_000);
    const tl = renderTimeline(tracks);
    // One: solo 0–84 s, transition 84–100 s. Two enters at 84 s (mix point 92 s).
    expect(tl[1]).toEqual({ startMs: 84_000, mixPointMs: 92_000 });
    // Two: solo from 2 s + 16 s → 90 s (cut, no transition) = 72 s → ends at 172 s; Three starts there.
    expect(tl[2]).toEqual({ startMs: 172_000, mixPointMs: 172_000 });
  });

  it('cue sheet uses MM:SS:FF at the mix points', () => {
    const cue = buildCueSheet('My Set', 'AI DJ', path.join('mixes', 'set.mp3'), tracks);
    expect(cue).toContain('FILE "set.mp3" MP3');
    expect(cue).toContain('TRACK 02 AUDIO');
    expect(cue).toContain('INDEX 01 01:32:00');                        // 92 s
    expect(cue).toContain('INDEX 01 02:52:00');                        // 172 s
    expect(cue.split('\r\n').filter(l => l.includes('INDEX')).length).toBe(3);
  });

  it('mix points follow INTRO / OUTRO hot cues, with fallbacks', () => {
    const pt = { cue_in_ms: 0, cue_out_ms: 200_000, transition_duration_ms: 16_000 };
    expect(alignToHotCues(pt, [{ slot: 0, position_ms: 990 }, { slot: 7, position_ms: 184_870 }], 215_000))
      .toEqual({ cue_in_ms: 990, cue_out_ms: 200_870 });
    expect(alignToHotCues(pt, null, 215_000)).toEqual({ cue_in_ms: 0, cue_out_ms: 200_000 });
    // OUTRO too early to leave a solo part → sequencer value kept.
    expect(alignToHotCues(pt, [{ slot: 0, position_ms: 10_000 }, { slot: 7, position_ms: 12_000 }], 215_000).cue_out_ms).toBe(200_000);
  });
});
