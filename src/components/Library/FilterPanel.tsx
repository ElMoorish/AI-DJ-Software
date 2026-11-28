import React, { memo, useEffect, useState } from 'react';

/** Mirrors src-electron/database/libraryQuery.ts (the renderer cannot import main-process code). */
export interface LibraryQuery {
  search?: string;
  genres?: string[];
  keys?: string[];
  bpmMin?: number | null;
  bpmMax?: number | null;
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
  bpm: { min: number; max: number } | null;
  energy: { min: number; max: number } | null;
}

export const EMPTY_QUERY: LibraryQuery = { search: '', genres: [], keys: [], bpmMin: null, bpmMax: null, energyMin: null, energyMax: null };

export const isFiltered = (q: LibraryQuery) =>
  !!(q.search?.trim() || q.genres?.length || q.keys?.length || q.bpmMin != null || q.bpmMax != null || q.energyMin != null || q.energyMax != null);

interface Props {
  query: LibraryQuery;
  facets: LibraryFacets | null;
  onChange: (q: LibraryQuery) => void;
}

const sectionTitle: React.CSSProperties = { fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--text-muted)', marginBottom: 8 };
const numInput: React.CSSProperties = {
  width: '100%', padding: '5px 8px', background: 'rgba(255,255,255,0.04)', border: '1px solid var(--border)',
  borderRadius: 6, color: 'var(--text-primary)', fontSize: 12, fontFamily: 'JetBrains Mono, monospace',
};

/** Two-handle range slider (two overlaid native ranges). */
const DualRange: React.FC<{ min: number; max: number; step: number; lo: number; hi: number; onChange: (lo: number, hi: number) => void; label: string }> =
  ({ min, max, step, lo, hi, onChange, label }) => {
    const pct = (v: number) => ((v - min) / Math.max(1e-9, max - min)) * 100;
    return (
      <div style={{ position: 'relative', height: 20 }} aria-label={label}>
        <div style={{ position: 'absolute', top: 9, left: 0, right: 0, height: 3, borderRadius: 2, background: 'rgba(255,255,255,0.08)' }} />
        <div style={{ position: 'absolute', top: 9, height: 3, borderRadius: 2, background: 'var(--accent)', left: `${pct(lo)}%`, width: `${Math.max(0, pct(hi) - pct(lo))}%` }} />
        {(['lo', 'hi'] as const).map(which => (
          <input key={which} type="range" min={min} max={max} step={step} value={which === 'lo' ? lo : hi}
            aria-label={`${label} ${which === 'lo' ? 'minimum' : 'maximum'}`}
            onChange={e => {
              const v = Number(e.target.value);
              if (which === 'lo') onChange(Math.min(v, hi), hi); else onChange(lo, Math.max(v, lo));
            }}
            className="dual-range"
            style={{ position: 'absolute', inset: 0, width: '100%', background: 'transparent', pointerEvents: 'none', appearance: 'none', WebkitAppearance: 'none' }} />
        ))}
      </div>
    );
  };

/**
 * Library filters driven by the database: only genres and keys that exist,
 * with live counts that honour the other active filters; BPM bounds from the
 * analysed tracks; changes apply instantly.
 */
const FilterPanel: React.FC<Props> = ({ query, facets, onChange }) => {
  const set = (patch: Partial<LibraryQuery>) => onChange({ ...query, ...patch });
  const toggle = (field: 'genres' | 'keys', v: string) => {
    const cur = query[field] ?? [];
    set({ [field]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] } as Partial<LibraryQuery>);
  };
  // Local text for the BPM inputs so typing "1" on the way to "124" doesn't filter everything out.
  const [bpmText, setBpmText] = useState<[string, string]>(['', '']);
  const bpm = facets?.bpm;
  useEffect(() => { setBpmText([query.bpmMin != null ? String(query.bpmMin) : '', query.bpmMax != null ? String(query.bpmMax) : '']); }, [query.bpmMin, query.bpmMax]);
  const commitBpm = () => {
    const parse = (s: string) => (s.trim() === '' || !Number.isFinite(Number(s)) ? null : Number(s));
    set({ bpmMin: parse(bpmText[0]), bpmMax: parse(bpmText[1]) });
  };
  const selectedGenres = new Set(query.genres ?? []);
  const selectedKeys = new Set(query.keys ?? []);
  // Keep selected values visible even when the other filters leave them at 0.
  const genreList = [...(facets?.genres ?? [])];
  for (const g of selectedGenres) if (!genreList.some(f => f.value === g)) genreList.push({ value: g, count: 0 });

  return (
    <div style={{ padding: '12px 0', display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '0 16px 12px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>Filters</span>
        {isFiltered(query) && (
          <button onClick={() => onChange({ ...EMPTY_QUERY })}
            style={{ fontSize: 10, color: 'var(--accent)', cursor: 'pointer', background: 'none', border: 'none', fontWeight: 600 }}>
            Clear
          </button>
        )}
      </div>

      <div style={{ padding: '10px 16px 0', fontSize: 11, color: 'var(--text-secondary)' }} aria-live="polite">
        {facets ? <><b style={{ color: 'var(--text-primary)' }}>{facets.matched}</b> of {facets.total} tracks</> : 'Loading…'}
      </div>

      {/* Genre (from the database) */}
      <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
        <div style={sectionTitle}>Genre</div>
        {genreList.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>No genres yet: analyse tracks to classify them.</div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            {genreList.map(g => {
              const on = selectedGenres.has(g.value);
              return (
                <button key={g.value} onClick={() => toggle('genres', g.value)} aria-pressed={on}
                  title={`${g.count} track${g.count === 1 ? '' : 's'}${on ? ' · click to remove' : ''}`}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 5, padding: '3px 8px', borderRadius: 100, fontSize: 11, cursor: 'pointer',
                    background: on ? 'rgba(124,109,255,0.22)' : 'rgba(255,255,255,0.04)',
                    borderStyle: 'solid', borderWidth: 1, borderColor: on ? 'var(--accent)' : 'var(--border)',
                    color: on ? 'var(--text-primary)' : g.count === 0 ? 'var(--text-muted)' : 'var(--text-secondary)',
                  }}>
                  {g.value}
                  <span style={{ fontSize: 10, fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-muted)' }}>{g.count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* BPM (bounds from the library) */}
      <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
        <div style={sectionTitle}>BPM {bpm && <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>· library {bpm.min}–{bpm.max}</span>}</div>
        {bpm ? (
          <>
            <DualRange label="BPM" min={bpm.min} max={bpm.max} step={1}
              lo={query.bpmMin ?? bpm.min} hi={query.bpmMax ?? bpm.max}
              onChange={(lo, hi) => set({ bpmMin: lo <= bpm.min ? null : lo, bpmMax: hi >= bpm.max ? null : hi })} />
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 }}>
              <input aria-label="Minimum BPM" placeholder={String(bpm.min)} style={numInput} value={bpmText[0]} inputMode="decimal"
                onChange={e => setBpmText([e.target.value, bpmText[1]])} onBlur={commitBpm} onKeyDown={e => e.key === 'Enter' && commitBpm()} />
              <span style={{ color: 'var(--text-muted)' }}>–</span>
              <input aria-label="Maximum BPM" placeholder={String(bpm.max)} style={numInput} value={bpmText[1]} inputMode="decimal"
                onChange={e => setBpmText([bpmText[0], e.target.value])} onBlur={commitBpm} onKeyDown={e => e.key === 'Enter' && commitBpm()} />
            </div>
          </>
        ) : <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>No BPM yet: analyse tracks first.</div>}
      </div>

      {/* Key (Camelot, from the database) */}
      {(facets?.keys.length ?? 0) > 0 && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
          <div style={sectionTitle}>Key</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
            {facets!.keys.map(k => {
              const on = selectedKeys.has(k.value);
              return (
                <button key={k.value} onClick={() => toggle('keys', k.value)} aria-pressed={on} title={`${k.count} track${k.count === 1 ? '' : 's'}`}
                  style={{
                    padding: '3px 0', borderRadius: 5, fontSize: 11, fontFamily: 'JetBrains Mono, monospace', cursor: 'pointer',
                    background: on ? 'rgba(34,211,238,0.2)' : 'rgba(255,255,255,0.04)',
                    borderStyle: 'solid', borderWidth: 1, borderColor: on ? '#22d3ee' : 'var(--border)',
                    color: on ? '#22d3ee' : 'var(--text-secondary)',
                  }}>{k.value}</button>
              );
            })}
          </div>
        </div>
      )}

      {/* Energy */}
      {facets?.energy && (
        <div style={{ padding: '14px 16px' }}>
          <div style={sectionTitle}>Energy</div>
          <DualRange label="Energy" min={0} max={1} step={0.05}
            lo={query.energyMin ?? 0} hi={query.energyMax ?? 1}
            onChange={(lo, hi) => set({ energyMin: lo <= 0 ? null : lo, energyMax: hi >= 1 ? null : hi })} />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>
            <span>{(query.energyMin ?? 0).toFixed(2)}</span><span>{(query.energyMax ?? 1).toFixed(2)}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default memo(FilterPanel);
