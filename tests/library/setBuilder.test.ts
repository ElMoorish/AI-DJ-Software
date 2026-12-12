import { describe, it, expect } from 'vitest';
import { bodyBars, buildSet, chooseTempo, gridTier, keyScore, orderSet, orderScore, sameSong, SetCandidate, genreShortfallMessage } from '../../src-electron/playlist/setBuilder';

const locked = { lock: 'kick' as const, regular: true, sharpness: 2.6 };
let n = 0;
const cand = (o: Partial<SetCandidate>): SetCandidate => ({
  id: `t${n++}`, title: 'T', bpm: 125, key: '8A', energy: 0.5, durationMs: 240_000,
  mixInMs: 10_000, mixOutMs: 200_000, grid: locked, ...o,
});

describe('set builder', () => {
  it('keys: same > neighbour/relative > energy boost > clash', () => {
    expect(keyScore('8A', '8A')).toBe(1);
    expect(keyScore('8A', '9A')).toBeCloseTo(0.85);
    expect(keyScore('8A', '8B')).toBeCloseTo(0.85);
    expect(keyScore('12A', '1A')).toBeCloseTo(0.85);
    expect(keyScore('8A', '10A')).toBeCloseTo(0.35);
    expect(keyScore('8A', '3B')).toBe(0);
    expect(keyScore(null, '3B')).toBe(0.5);
  });

  it('grid tiers: kick-locked > regular / unrated > tracker beats', () => {
    expect(gridTier(locked)).toBe(2);
    expect(gridTier({ lock: 'tracker-phase', regular: true, sharpness: 2 })).toBe(1);      // phase from the tracker
    expect(gridTier({ lock: 'kick', regular: true, sharpness: 1.7, agreement: 0.7 })).toBe(1);  // uncertain kick lock
    expect(gridTier({ lock: null, regular: true, sharpness: null })).toBe(1);
    expect(gridTier(null)).toBe(1);
    expect(gridTier({ lock: null, regular: false, sharpness: null })).toBe(0);
  });

  it('picks the tempo most tracks share (half/double time counts), centred on its median', () => {
    const pool = [100, 102, 104, 103, 52, 130, 131, 75].map(bpm => cand({ bpm }));
    const t = chooseTempo(pool, { durationMs: 1 });
    expect(t.tempo).toBeGreaterThanOrEqual(102);
    expect(t.tempo).toBeLessThanOrEqual(104);
    // an explicit BPM range wider than ±5 % is narrowed around its centre
    const r = chooseTempo(pool, { durationMs: 1, bpmMin: 110, bpmMax: 140 });
    expect(r.window[1] / r.window[0]).toBeLessThanOrEqual(1.05 * 1.05 + 1e-9);
    expect(r.note).toMatch(/narrowed/);
  });

  it('only tempo-compatible, long enough, non-excluded tracks; fills the duration; locked grids first', () => {
    const good = Array.from({ length: 12 }, (_, i) => cand({ bpm: 126 + (i % 3) - 1, key: `${(i % 12) + 1}A` }));
    const unlocked = Array.from({ length: 5 }, () => cand({ bpm: 126, grid: { lock: null, regular: false, sharpness: null } }));
    const far = cand({ bpm: 90 });
    const short = cand({ bpm: 126, durationMs: 60_000 });
    const r = buildSet([...good, ...unlocked, far, short], { durationMs: 30 * 60_000, excludeIds: [good[0].id] });
    const ids = new Set(r.tracks.map(t => t.id));
    expect(ids.has(far.id)).toBe(false);
    expect(ids.has(short.id)).toBe(false);
    expect(ids.has(good[0].id)).toBe(false);
    expect(r.tracks.every(t => t.grid?.lock)).toBe(true);           // 11 locked tracks are enough for 30 min
    expect(r.tracks.reduce((s, t) => s + (t.mixOutMs - t.mixInMs), 0)).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it('orders for compatible keys (exact search beats a bad input order)', () => {
    const keys = ['10B', '8A', '11A', '9B', '10A', '9A'];        // a fully compatible chain exists: 8A 9A 9B 10B 10A 11A
    const ts = keys.map(key => cand({ key }));
    const o = orderSet(ts, 125, { durationMs: 1 });
    expect(orderScore(o, 125, null)).toBeGreaterThan(orderScore(ts, 125, null));
    for (let i = 0; i + 1 < o.length; i++) expect(keyScore(o[i].key, o[i + 1].key)).toBeGreaterThan(0);
  });

  it('follows a rising energy arc, and keeps the seed first', () => {
    const ts = [0.9, 0.3, 0.7, 0.5, 0.4, 0.8, 0.6].map(energy => cand({ energy, key: '8A' }));
    const o = orderSet(ts, 125, { durationMs: 1, energyTarget: f => f });
    const es = o.map(t => t.energy!);
    expect(es).toEqual([...es].sort((a, b) => a - b));
    const seeded = orderSet(ts, 125, { durationMs: 1, energyTarget: f => f, seedIds: [ts[0].id] });
    expect(seeded[0].id).toBe(ts[0].id);
  });

  it('large sets use local search and still improve on the input order', () => {
    const keys = Array.from({ length: 16 }, (_, i) => `${((i * 5) % 12) + 1}${i % 2 ? 'A' : 'B'}`);
    const ts = keys.map((key, i) => cand({ key, energy: (i % 7) / 7 }));
    const o = orderSet(ts, 125, { durationMs: 1, energyTarget: f => f });
    expect(o).toHaveLength(16);
    expect(new Set(o.map(t => t.id)).size).toBe(16);
    expect(orderScore(o, 125, null)).toBeGreaterThan(orderScore(ts, 125, null));
  });

  it('chooses tracks that chain in key, and fills the length its length function reports', () => {
    // 6 tracks on a compatible chain, 6 that clash with everything around them.
    const chain = ['5A', '6A', '6B', '7B', '7A', '8A'].map(key => cand({ key }));
    const odd = ['11B', '2A', '12B', '3B', '1A', '10B'].map(key => cand({ key, grid: { ...locked, sharpness: 3.3 } }));
    const minutes = (ts: SetCandidate[]) => ts.length * 4 * 60_000;   // every track adds exactly 4 min
    const r = buildSet([...odd, ...chain], { durationMs: 20 * 60_000, lengthOf: minutes });
    expect(minutes(r.tracks)).toBeGreaterThanOrEqual(20 * 60_000);
    expect(r.tracks.length).toBe(5);
    for (let i = 0; i + 1 < r.tracks.length; i++) expect(keyScore(r.tracks[i].key, r.tracks[i + 1].key)).toBeGreaterThan(0);
    expect(r.notes.join(' ')).not.toMatch(/incompatible/);
  });

  it('leaves out files that are not mixable music, and never uses one song twice', () => {
    const good = Array.from({ length: 8 }, (_, i) => cand({ title: ['Ember Sky', 'Cold Shoulder', 'Dawn Pillar', 'Night Drive', 'Blue Hour', 'Iron Aurora', 'Dreamers', 'Senta Riddim'][i], mix: { gaps: 0, silenceRatio: 0, quietRatio: 0, bassRatio: 0.8 } }));
    const acapella = cand({ title: 'Vocals pack acapella', mix: { gaps: 16, silenceRatio: 0.14, quietRatio: 0.04, bassRatio: 0.1 }, grid: { ...locked, sharpness: 5 } });
    const dupA = cand({ title: 'DJ X - Justin Bieber Faz Seu Retwist Em Sao Paulo Funk 2023', grid: { ...locked, sharpness: 5 } });
    const dupB = cand({ title: '9. (BONUS) Justin Bieber Faz Seu Retwist Em São Paulo?? Funk 2023', grid: { ...locked, sharpness: 5 } });
    expect(sameSong(dupA, dupB)).toBe(true);
    expect(sameSong(good[0], good[1])).toBe(false);
    const r = buildSet([acapella, dupA, dupB, ...good], { durationMs: 25 * 60_000, lengthOf: ts => ts.length * 4 * 60_000 });
    const ids = r.tracks.map(t => t.id);
    expect(ids).not.toContain(acapella.id);
    expect(ids.includes(dupA.id) && ids.includes(dupB.id)).toBe(false);
    expect(r.notes.join(' ')).toMatch(/1 file\(s\) left out/);
  });

  it('tracker-only grids join only when the better ones cannot fill the mix', () => {
    const locked8 = Array.from({ length: 8 }, (_, i) => cand({ title: `Song ${'abcdefgh'[i]}${'abcdefgh'[i]}${'abcdefgh'[i]}` }));
    const loose = Array.from({ length: 4 }, (_, i) => cand({ title: `Loose ${'wxyz'[i]}${'wxyz'[i]}${'wxyz'[i]}`, grid: { lock: null, regular: false, sharpness: null } }));
    const per4 = (ts: SetCandidate[]) => ts.length * 4 * 60_000;
    const enough = buildSet([...loose, ...locked8], { durationMs: 24 * 60_000, lengthOf: per4 });
    expect(enough.tracks.every(t => t.grid?.lock)).toBe(true);
    const short = buildSet([...loose, ...locked8], { durationMs: 40 * 60_000, lengthOf: per4 });
    expect(short.tracks.length).toBe(10);
    expect(short.notes.join(' ')).toMatch(/no steady grid/);
  });

  it('tracks with a short main part (BEAT → OUTRO under 48 bars) join only when needed', () => {
    const bar = 240_000 / 125;
    const full = Array.from({ length: 8 }, (_, i) => cand({ title: `Full ${'abcdefgh'[i]}${'abcdefgh'[i]}${'abcdefgh'[i]}` }));
    const brief = Array.from({ length: 4 }, (_, i) => cand({ title: `Brief ${'wxyz'[i]}${'wxyz'[i]}${'wxyz'[i]}`, beatMs: 200_000 - 30 * bar }));
    expect(bodyBars(brief[0])).toBeCloseTo(30, 6);
    expect(bodyBars(full[0])).toBeGreaterThan(48);
    const per4 = (ts: SetCandidate[]) => ts.length * 4 * 60_000;
    expect(buildSet([...brief, ...full], { durationMs: 20 * 60_000, lengthOf: per4 }).tracks.every(t => t.title.startsWith('Full'))).toBe(true);
    expect(buildSet([...brief, ...full], { durationMs: 40 * 60_000, lengthOf: per4 }).tracks.length).toBe(10);
  });

  it('explains what it could not do', () => {
    expect(() => buildSet([cand({}), cand({ bpm: 0 })], { durationMs: 60_000 })).toThrow(/Only 1 tracks/);
    const few = buildSet([cand({}), cand({}), cand({})], { durationMs: 60 * 60_000 });
    expect(few.notes.join(' ')).toMatch(/Only 3 tracks fit/);
  });
});

describe('genre shortfall message', () => {
  it('tells a library without genres to leave Genre empty', () => {
    const m = genreShortfallMessage(0, ['test'], false);
    expect(m).toContain('Only 0 analysed tracks match the genre "test"');
    expect(m).toContain('This library has no genres');
    expect(m).toContain('Leave Genre empty');
  });

  it('points to another genre when the library has some', () => {
    const m = genreShortfallMessage(1, ['techno', 'house'], true);
    expect(m).toContain('Only 1 analysed track match the genre "techno", "house"');
    expect(m).toContain('Any genre');
    expect(m).not.toContain('has no genres');
  });
});
