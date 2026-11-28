import { describe, it, expect } from 'vitest';
import {
  MARKERS2_DESCRIPTION, decodeMarkers2, encodeMarkers2, encodeMarkers2Payload,
} from '../../src-electron/database/serato';
import {
  buildId3, commFrame, geobFrame, parseId3, readComm, readGeob, readText, readTxxx, textFrame, txxxFrame, upsertFrames,
} from '../../src-electron/database/id3';

const CUES = [
  { index: 0, positionMs: 990, color: '#22D3EE', name: 'INTRO' },
  { index: 5, positionMs: 124_871, color: '#A855F7', name: 'BREAK' },
  { index: 2, positionMs: 78_419, color: '#F97316', name: 'CORO 1' },
];

describe('Serato Markers2', () => {
  it('payload bytes follow the documented layout', () => {
    const p = encodeMarkers2Payload({ trackColor: '#FFFFFF', bpmLock: false, cues: [CUES[0]] });
    // 01 01 | "COLOR\0" 00000004 00 ff ff ff | "CUE\0" len 00 00 <pos> 00 <rgb> 00 00 "INTRO\0" | "BPMLOCK\0" 00000001 00 | 00
    expect(p.subarray(0, 2)).toEqual(Buffer.from([1, 1]));
    expect(p.subarray(2, 16).toString('hex')).toBe(Buffer.from('COLOR\0', 'latin1').toString('hex') + '00000004' + '00ffffff');
    const cue = p.indexOf(Buffer.from('CUE\0', 'latin1'));
    expect(p.readUInt32BE(cue + 4)).toBe(12 + 'INTRO'.length + 1);
    const d = p.subarray(cue + 8, cue + 8 + 18);
    expect(d[0]).toBe(0);
    expect(d[1]).toBe(0);                                    // index
    expect(d.readUInt32BE(2)).toBe(990);                     // position ms
    expect(d[6]).toBe(0);
    expect(d.subarray(7, 10).toString('hex')).toBe('22d3ee');
    expect(d.subarray(10, 12)).toEqual(Buffer.from([0, 0]));
    expect(d.toString('utf8', 12, 17)).toBe('INTRO');
    expect(d[17]).toBe(0);
    // "BPMLOCK\0" · length 1 · false · then the 00 terminator
    expect(p.subarray(-14).toString('hex')).toBe(Buffer.from('BPMLOCK\0', 'latin1').toString('hex') + '00000001' + '00' + '00');
  });

  it('GEOB data: 01 01, unpadded base64 in ≤72-char lines, NUL-padded to ≥470 bytes', () => {
    const g = encodeMarkers2({ trackColor: '#FFFFFF', bpmLock: false, cues: CUES });
    expect(g.subarray(0, 2)).toEqual(Buffer.from([1, 1]));
    expect(g.length).toBeGreaterThanOrEqual(470);
    const text = g.toString('latin1', 2, g.indexOf(0, 2));
    expect(text).not.toContain('=');
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(72);
  });

  it('round-trips cues, colour and BPM lock; cues come back sorted by slot', () => {
    const m = decodeMarkers2(encodeMarkers2({ trackColor: '#99FF99', bpmLock: true, cues: CUES }));
    expect(m.trackColor).toBe('#99FF99');
    expect(m.bpmLock).toBe(true);
    expect(m.cues.map(c => c.index)).toEqual([0, 2, 5]);
    expect(m.cues[2]).toEqual({ index: 5, positionMs: 124_871, color: '#A855F7', name: 'BREAK' });
  });

  it('decodes the reference example (COLOR + BPMLOCK) and Serato\'s 4n+1 base64 quirk', () => {
    // Verbatim from the reference: 01 01 | "COLOR" 00 00000004 00 ffffff | "BPMLOCK" 00 00000001 00 | 00
    const payload = Buffer.from('0101' + '434f4c4f5200' + '00000004' + '00ffffff' + '42504d4c4f434b00' + '00000001' + '00' + '00', 'hex');
    const b64 = payload.toString('base64').replace(/=+$/, '');
    const quirky = b64.length % 4 === 0 ? b64 + 'A' : b64;    // Serato may emit one extra char
    const m = decodeMarkers2(Buffer.concat([Buffer.from([1, 1]), Buffer.from(quirky, 'latin1'), Buffer.alloc(400)]));
    expect(m).toEqual({ trackColor: '#FFFFFF', bpmLock: false, cues: [] });
  });

  it('UTF-8 cue names', () => {
    const m = decodeMarkers2(encodeMarkers2({ trackColor: '#FFFFFF', bpmLock: false, cues: [{ index: 1, positionMs: 5, color: '#22C55E', name: 'Café drop' }] }));
    expect(m.cues[0].name).toBe('Café drop');
  });
});

describe('ID3v2 frame editor', () => {
  const audio = Buffer.from('fake mpeg audio frames \xff\xfb', 'latin1');
  const serAnalysis = geobFrame('Serato Analysis', Buffer.from([2, 1]));

  function fileWith(major: 3 | 4) {
    return Buffer.concat([buildId3(major, [textFrame('TIT2', 'Brain Dance'), serAnalysis], 64), audio]);
  }

  for (const major of [3, 4] as const) {
    it(`ID3v2.${major}: replaces only our frames, keeps others byte-for-byte, keeps the audio`, () => {
      const markers = encodeMarkers2({ trackColor: '#FFFFFF', bpmLock: false, cues: CUES });
      const ours = (f: { id: string; body: Buffer }) =>
        ['TBPM', 'TKEY'].includes(f.id) || (f.id === 'GEOB' && readGeob(f.body).description === MARKERS2_DESCRIPTION);
      let file = upsertFrames(fileWith(major), [textFrame('TBPM', '124'), textFrame('TKEY', '6A'), geobFrame(MARKERS2_DESCRIPTION, markers)], ours);
      // Second write must replace, not duplicate.
      file = upsertFrames(file, [textFrame('TBPM', '125'), geobFrame(MARKERS2_DESCRIPTION, markers)], ours);
      const tag = parseId3(file)!;
      expect(tag.major).toBe(major);
      expect(tag.frames.filter(f => f.id === 'TBPM')).toHaveLength(1);
      expect(readText(tag.frames.find(f => f.id === 'TBPM')!.body)).toBe('125');
      expect(tag.frames.find(f => f.id === 'TKEY')).toBeUndefined();   // replaced set did not include TKEY the 2nd time
      expect(readText(tag.frames.find(f => f.id === 'TIT2')!.body)).toBe('Brain Dance');
      const keptAnalysis = tag.frames.find(f => f.id === 'GEOB' && readGeob(f.body).description === 'Serato Analysis')!;
      expect(keptAnalysis.body).toEqual(serAnalysis.body);
      const m2 = tag.frames.filter(f => f.id === 'GEOB' && readGeob(f.body).description === MARKERS2_DESCRIPTION);
      expect(m2).toHaveLength(1);
      const g = readGeob(m2[0].body);
      expect(g.mime).toBe('application/octet-stream');
      expect(decodeMarkers2(g.data).cues).toHaveLength(3);
      expect(file.subarray(tag.audioOffset)).toEqual(audio);
    });
  }

  it('creates an ID3v2.3 tag on an untagged file', () => {
    const file = upsertFrames(audio, [textFrame('TBPM', '128')], () => false);
    const tag = parseId3(file)!;
    expect(tag.major).toBe(3);
    expect(readText(tag.frames[0].body)).toBe('128');
    expect(file.subarray(tag.audioOffset)).toEqual(audio);
  });

  it('text, TXXX and COMM frames round-trip, including non-Latin text (UTF-16)', () => {
    expect(readText(textFrame('TCON', 'Afro House').body)).toBe('Afro House');
    expect(readText(textFrame('TCON', 'Chaâbi ⵣ').body)).toBe('Chaâbi ⵣ');
    expect(readTxxx(txxxFrame('MOOD', 'Euphoric').body)).toEqual({ description: 'MOOD', text: 'Euphoric' });
    expect(readComm(commFrame('AI DJ', 'Energy:0.82').body)).toEqual({ description: 'AI DJ', text: 'Energy:0.82' });
  });

  it('refuses unsynchronised tags instead of corrupting them', () => {
    const f = fileWith(3);
    f[5] |= 0x80;
    expect(() => parseId3(f)).toThrow(/Unsynchronised/);
  });
});
