/**
 * Pure view maths for the deck waveform: zoom (1×–16×) anchored at a point,
 * panning, ms↔px mapping, cue hit-testing, beat snapping and tiling.
 */

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 16;
/** Width of one cached waveform tile in CSS px. */
export const TILE_PX = 1024;

export interface WaveView {
  /** Left edge of the view (track ms). */
  startMs: number;
  /** Visible span (ms) = duration / zoom. */
  spanMs: number;
  zoom: number;
}

export const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

/** Keeps the view inside the track. */
export function clampView(v: WaveView, durationMs: number): WaveView {
  const span = Math.min(v.spanMs, durationMs);
  const startMs = Math.max(0, Math.min(v.startMs, Math.max(0, durationMs - span)));
  return { startMs, spanMs: span, zoom: v.zoom };
}

/** View at `zoom` with `centerMs` in the middle. */
export function viewCentered(durationMs: number, zoom: number, centerMs: number): WaveView {
  const z = clampZoom(zoom);
  const span = durationMs / z;
  return clampView({ startMs: centerMs - span / 2, spanMs: span, zoom: z }, durationMs);
}

/**
 * Zooms to `zoom` keeping track time `anchorMs` at the same fraction of the
 * width (`anchorFrac`, 0–1): the point under the cursor stays under it.
 */
export function zoomAt(durationMs: number, zoom: number, anchorMs: number, anchorFrac: number): WaveView {
  const z = clampZoom(zoom);
  const span = durationMs / z;
  return clampView({ startMs: anchorMs - anchorFrac * span, spanMs: span, zoom: z }, durationMs);
}

/** Pans by `dxPx` CSS pixels (positive = drag right = earlier in the track). */
export function panBy(v: WaveView, dxPx: number, widthPx: number, durationMs: number): WaveView {
  return clampView({ ...v, startMs: v.startMs - (dxPx * v.spanMs) / widthPx }, durationMs);
}

export const msToX = (v: WaveView, widthPx: number, ms: number) => ((ms - v.startMs) / v.spanMs) * widthPx;
export const xToMs = (v: WaveView, widthPx: number, x: number) => v.startMs + (x / widthPx) * v.spanMs;

/** Index of the cue marker within `tolPx` of `x` (nearest wins), or -1. */
export function hitTestCue(positionsMs: (number | null)[], v: WaveView, widthPx: number, x: number, tolPx = 6): number {
  let best = -1, bestD = tolPx + 1e-9;
  positionsMs.forEach((ms, i) => {
    if (ms === null) return;
    const d = Math.abs(msToX(v, widthPx, ms) - x);
    if (d <= bestD) { best = i; bestD = d; }
  });
  return best;
}

/** Nearest beat to `ms` (beats sorted), or `ms` when free or no grid. */
export function snapToBeat(beatsMs: readonly number[], ms: number, free: boolean): number {
  if (free || beatsMs.length === 0) return ms;
  let lo = 0, hi = beatsMs.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (beatsMs[m] < ms) lo = m + 1; else hi = m; }
  if (lo > 0 && Math.abs(beatsMs[lo - 1] - ms) <= Math.abs(beatsMs[lo] - ms)) return beatsMs[lo - 1];
  return beatsMs[lo];
}

/** Tile geometry for a zoom level: full-track width in px and tile count. */
export function levelGeometry(widthPx: number, zoom: number): { totalPx: number; tiles: number } {
  const totalPx = Math.max(1, Math.round(widthPx * clampZoom(zoom)));
  return { totalPx, tiles: Math.ceil(totalPx / TILE_PX) };
}

/** Tiles (indices) intersecting the view. */
export function visibleTiles(v: WaveView, widthPx: number, durationMs: number): number[] {
  const { totalPx, tiles } = levelGeometry(widthPx, v.zoom);
  const x0 = (v.startMs / durationMs) * totalPx;
  const x1 = ((v.startMs + v.spanMs) / durationMs) * totalPx;
  const out: number[] = [];
  for (let t = Math.max(0, Math.floor(x0 / TILE_PX)); t <= Math.min(tiles - 1, Math.floor((x1 - 1e-9) / TILE_PX)); t++) out.push(t);
  return out;
}
