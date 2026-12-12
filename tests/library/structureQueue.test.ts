import { describe, it, expect } from 'vitest';
import { StructureAnalyzer } from '../../src-electron/database/structureAnalysis';

/**
 * A library where `bad` tracks can never be analysed (too long, too short, unreadable) and stay
 * "missing structure", listed ahead of the `good` ones, as an unordered SQL query may return them.
 */
function library(bad: string[], good: string[]) {
  const done = new Set<string>();
  const attempts: string[] = [];
  const cues = {
    tracksMissingStructure: async (limit: number) => [...bad, ...good].filter(id => !done.has(id)).slice(0, limit),
  };
  const analyzer = new StructureAnalyzer({} as any, cues as any, 'key');
  analyzer.analyze = async (id: string) => {
    attempts.push(id);
    if (bad.includes(id)) return null;
    done.add(id);
    return {} as any;
  };
  return { analyzer, done, attempts };
}

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('structure analysis queue', () => {
  it('reaches the analysable tracks behind a full batch of files that always fail', async () => {
    const bad = ids('bad', 12), good = ids('good', 25);
    const { analyzer, done, attempts } = library(bad, good);
    await analyzer.runQueue();
    expect([...done].sort()).toEqual([...good].sort());
    // Each failing file is tried once per run, not once per batch.
    expect(attempts.filter(id => id.startsWith('bad')).length).toBe(bad.length);
  });

  it('ends when only failing files are left', async () => {
    const { analyzer, attempts } = library(ids('bad', 3), []);
    await analyzer.runQueue();
    expect(attempts.length).toBe(3);
  });

  it('ends at once on an empty library', async () => {
    const { analyzer, attempts } = library([], []);
    await analyzer.runQueue();
    expect(attempts.length).toBe(0);
  });
});
