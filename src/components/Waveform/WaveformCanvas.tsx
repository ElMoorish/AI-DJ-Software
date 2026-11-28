import React, { useEffect, useRef } from 'react';
import { WaveformBins } from '../../audio/waveformData';
import {
  TILE_PX, WaveView, clampZoom, hitTestCue, levelGeometry, msToX, panBy, snapToBeat, viewCentered,
  visibleTiles, xToMs, zoomAt,
} from '../../audio/waveformView';

/**
 * High-resolution deck waveform (16,000 real-PCM bins).
 *
 * - Outer peak (transient) envelope, translucent; inner RMS (energy) core, solid;
 *   coloured by brightness (warm = bass-heavy, cool = bright).
 * - Beat / bar / phrase ticks, hot-cue markers, playhead, dimmed unplayed part.
 * - Mouse wheel zooms 1×–16× around the cursor; drag pans; click seeks;
 *   double-click resets. When zoomed, the view follows the playhead until you
 *   pan, and resumes following 4 s later or when the playhead leaves the view.
 * - Drag a hot-cue marker to move it: snaps to the beat, free with Alt.
 *
 * Rendering: each zoom level is drawn once into 1024 px offscreen tiles at
 * device resolution; every frame only blits the 1–2 visible tiles at a
 * sub-pixel offset and draws the moving overlays, so scrolling stays at 60 fps
 * and never touches React state.
 */

export interface WaveCue {
  slot: number;
  positionMs: number;
  label: string;
  color: string;
}

interface Props {
  data: WaveformBins;
  width: number;
  height: number;
  beatsMs: readonly number[];
  downbeatsMs: readonly number[];
  cues: (WaveCue | null)[];
  getPlayheadMs: () => number;
  onSeek: (ms: number) => void;
  onCueMove?: (slot: number, ms: number) => void;
  label?: string;
  accent?: string;
}

const BG = '#0f0f18';
const RESUME_FOLLOW_MS = 4000;
const MAX_TILES = 48;
const LOW = [255, 140, 60];    // bass-heavy colour
const HIGH = [90, 200, 255];   // bright colour

function mix(t: number): [number, number, number] {
  return [LOW[0] + (HIGH[0] - LOW[0]) * t, LOW[1] + (HIGH[1] - LOW[1]) * t, LOW[2] + (HIGH[2] - LOW[2]) * t];
}

/** Draws one tile of one zoom level into a fresh canvas. */
function renderTile(
  data: WaveformBins, tile: number, totalPx: number, height: number, dpr: number,
  beats: readonly number[], downbeats: readonly number[],
): HTMLCanvasElement {
  const x0 = tile * TILE_PX;
  const cssW = Math.min(TILE_PX, totalPx - x0);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(cssW * dpr));
  c.height = Math.max(1, Math.round(height * dpr));
  const g = c.getContext('2d')!;
  const H = c.height, mid = H / 2, amp = mid * 0.94;
  const bins = data.bins, dur = data.durationMs;
  // Waveform: one device-pixel column at a time.
  for (let px = 0; px < c.width; px++) {
    const xa = x0 + px / dpr, xb = x0 + (px + 1) / dpr;
    const b0 = Math.floor((xa / totalPx) * bins);
    const b1 = Math.max(b0 + 1, Math.floor((xb / totalPx) * bins));
    let pk = 0, rs = 0, br = 0, n = 0;
    for (let b = b0; b < b1 && b < bins; b++) {
      if (data.peak[b] > pk) pk = data.peak[b];
      if (data.rms[b] > rs) rs = data.rms[b];
      br += data.brightness[b]; n++;
    }
    if (n === 0) continue;
    const [r, gg, bl] = mix(br / n);
    const ph = Math.max(1, pk * amp), rh = Math.max(0.5, Math.min(ph, rs * amp * 1.6));
    g.fillStyle = `rgba(${r | 0},${gg | 0},${bl | 0},0.38)`;
    g.fillRect(px, mid - ph, 1, ph * 2);
    g.fillStyle = `rgb(${Math.min(255, r + 30) | 0},${Math.min(255, gg + 30) | 0},${Math.min(255, bl + 30) | 0})`;
    g.fillRect(px, mid - rh, 1, rh * 2);
  }
  // Beat grid: beats (only when ≥ 4 px apart), bars brighter, every 4th bar (phrase) strongest.
  const msToPx = (ms: number) => ((ms / dur) * totalPx - x0) * dpr;
  const beatPx = beats.length > 1 ? ((beats[1] - beats[0]) / dur) * totalPx : 0;
  if (beatPx >= 4) {
    g.fillStyle = 'rgba(255,255,255,0.10)';
    for (const b of beats) { const x = msToPx(b); if (x >= -1 && x <= c.width + 1) g.fillRect(Math.round(x), 0, 1, H); }
  }
  // Bars only when ≥ 8 px apart; otherwise just phrases (every 4 bars), or every 16 bars when even those crowd.
  const barPx = downbeats.length > 1 ? ((downbeats[1] - downbeats[0]) / dur) * totalPx : 0;
  const every = barPx >= 8 ? 1 : barPx * 4 >= 8 ? 4 : 16;
  downbeats.forEach((d, i) => {
    if (i % every !== 0) return;
    const x = msToPx(d);
    if (x < -1 || x > c.width + 1) return;
    const phrase = i % 4 === 0;
    g.fillStyle = phrase ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.18)';
    g.fillRect(Math.round(x), 0, Math.max(1, Math.round(dpr)), H);
    if (phrase) { g.fillStyle = 'rgba(255,255,255,0.7)'; g.fillRect(Math.round(x), 0, Math.max(2, Math.round(2 * dpr)), 4 * dpr); }
  });
  return c;
}

const WaveformCanvas: React.FC<Props> = (props) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const viewRef = useRef<WaveView>(viewCentered(props.data.durationMs || 1, 1, 0));
  const followRef = useRef(true);
  const lastManualRef = useRef(0);
  const tilesRef = useRef(new Map<string, HTMLCanvasElement>());
  const dragRef = useRef<null | { kind: 'cue'; slot: number; ms: number } | { kind: 'pan'; x0: number; view0: WaveView; moved: boolean }>(null);
  const pendingRef = useRef(new Map<number, number>());   // slot → ms until the new cue position arrives
  const { data, width, height, beatsMs, downbeatsMs } = props;

  // New data / size / grid: drop cached tiles and reset the view.
  useEffect(() => {
    tilesRef.current.clear();
    viewRef.current = viewCentered(data.durationMs || 1, viewRef.current.zoom, propsRef.current.getPlayheadMs());
  }, [data, width, height, beatsMs, downbeatsMs]);
  useEffect(() => { pendingRef.current.clear(); }, [props.cues]);

  // HiDPI backing store (set imperatively so React never resets it).
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    c.style.width = `${width}px`;
    c.style.height = `${height}px`;
  }, [width, height]);

  // Render loop.
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvasRef.current;
      const g = c?.getContext('2d');
      const p = propsRef.current;
      if (!c || !g || !p.data.durationMs) return;
      const dpr = window.devicePixelRatio || 1;
      const W = p.width, H = p.height, dur = p.data.durationMs;
      const play = p.getPlayheadMs();
      let v = viewRef.current;
      if (v.zoom > 1) {
        const outOfView = play < v.startMs || play > v.startMs + v.spanMs;
        if (!followRef.current && !dragRef.current && (performance.now() - lastManualRef.current > RESUME_FOLLOW_MS || outOfView)) followRef.current = true;
        if (followRef.current && !dragRef.current) v = viewRef.current = viewCentered(dur, v.zoom, play);
      } else if (v.startMs !== 0 || v.spanMs !== dur) {
        v = viewRef.current = viewCentered(dur, 1, 0);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = BG;
      g.fillRect(0, 0, W, H);
      // Tiles for this zoom level.
      const { totalPx } = levelGeometry(W, v.zoom);
      const viewPx = (v.startMs / dur) * totalPx;
      const zKey = v.zoom.toFixed(4);
      for (const t of visibleTiles(v, W, dur)) {
        const key = `${zKey}|${t}|${dpr}`;
        let tile = tilesRef.current.get(key);
        if (!tile) {
          tile = renderTile(p.data, t, totalPx, H, dpr, p.beatsMs, p.downbeatsMs);
          tilesRef.current.set(key, tile);
          if (tilesRef.current.size > MAX_TILES) tilesRef.current.delete(tilesRef.current.keys().next().value as string);
        }
        g.drawImage(tile, t * TILE_PX - viewPx, 0, tile.width / dpr, H);
      }
      // Dim what has not been played yet.
      const px = msToX(v, W, play);
      if (px < W) { g.fillStyle = 'rgba(10,10,15,0.42)'; g.fillRect(Math.max(0, px), 0, W - Math.max(0, px), H); }
      // Hot cues (dragged one at its preview position).
      const drag = dragRef.current;
      g.font = 'bold 9px "JetBrains Mono", monospace';
      for (const cue of p.cues) {
        if (!cue) continue;
        const ms = drag?.kind === 'cue' && drag.slot === cue.slot ? drag.ms : pendingRef.current.get(cue.slot) ?? cue.positionMs;
        const x = msToX(v, W, ms);
        if (x < -40 || x > W + 2) continue;
        g.fillStyle = cue.color;
        g.fillRect(Math.round(x), 0, drag?.kind === 'cue' && drag.slot === cue.slot ? 2 : 1, H);
        const tw = g.measureText(cue.label).width + 6;
        g.fillRect(Math.round(x), 0, tw, 11);
        g.fillStyle = '#0a0a0f';
        g.fillText(cue.label, Math.round(x) + 3, 8.5);
      }
      // Playhead.
      if (px >= 0 && px <= W) {
        g.fillStyle = '#ffffff';
        g.fillRect(Math.round(px) - 1, 0, 2, H);
      }
      // Labels.
      g.font = 'bold 10px "JetBrains Mono", monospace';
      if (p.label) { g.fillStyle = p.accent ?? '#7c6dff'; g.fillText(`DECK ${p.label}`, 6, H - 6); }
      if (v.zoom > 1.01) {
        const z = `${v.zoom.toFixed(v.zoom < 10 ? 1 : 0)}×${followRef.current ? '' : ' · drag'}`;
        g.fillStyle = 'rgba(255,255,255,0.6)';
        g.fillText(z, W - g.measureText(z).width - 6, H - 6);
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Pointer interaction (window listeners so drags continue outside the canvas).
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const localX = (e: MouseEvent) => e.clientX - c.getBoundingClientRect().left;
    const cuePositions = () => propsRef.current.cues.map(q => (q ? pendingRef.current.get(q.slot) ?? q.positionMs : null));

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = propsRef.current, v = viewRef.current, dur = p.data.durationMs;
      const z = clampZoom(v.zoom * Math.exp(-e.deltaY * 0.0015));
      if (z === v.zoom) return;
      if (z <= 1.0001) { viewRef.current = viewCentered(dur, 1, 0); followRef.current = true; return; }
      if (followRef.current) {
        viewRef.current = viewCentered(dur, z, p.getPlayheadMs());           // keep the playhead centred
      } else {
        const x = localX(e);
        viewRef.current = zoomAt(dur, z, xToMs(v, p.width, x), x / p.width); // keep the point under the cursor
        lastManualRef.current = performance.now();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const p = propsRef.current, x = localX(e);
      const hit = p.onCueMove ? hitTestCue(cuePositions(), viewRef.current, p.width, x) : -1;
      dragRef.current = hit >= 0
        ? { kind: 'cue', slot: p.cues[hit]!.slot, ms: cuePositions()[hit]! }
        : { kind: 'pan', x0: x, view0: viewRef.current, moved: false };
      e.preventDefault();
    };
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current, p = propsRef.current;
      const x = localX(e);
      if (!d) {
        if (e.target === c) {
          const over = p.onCueMove && hitTestCue(cuePositions(), viewRef.current, p.width, x) >= 0;
          c.style.cursor = over ? 'ew-resize' : viewRef.current.zoom > 1 ? 'grab' : 'pointer';
        }
        return;
      }
      if (d.kind === 'cue') {
        const ms = Math.max(0, Math.min(p.data.durationMs, xToMs(viewRef.current, p.width, x)));
        d.ms = snapToBeat(p.beatsMs, ms, e.altKey);
      } else {
        if (!d.moved && Math.abs(x - d.x0) > 3 && viewRef.current.zoom > 1) d.moved = true;
        if (d.moved) {
          viewRef.current = panBy(d.view0, x - d.x0, p.width, p.data.durationMs);
          followRef.current = false;
          lastManualRef.current = performance.now();
        }
      }
    };
    const onUp = (e: MouseEvent) => {
      const d = dragRef.current, p = propsRef.current;
      dragRef.current = null;
      if (!d) return;
      if (d.kind === 'cue') {
        pendingRef.current.set(d.slot, d.ms);
        p.onCueMove?.(d.slot, d.ms);
      } else if (!d.moved) {
        p.onSeek(Math.max(0, Math.min(p.data.durationMs, xToMs(viewRef.current, p.width, localX(e)))));
      }
    };
    const onDbl = () => {
      viewRef.current = viewCentered(propsRef.current.data.durationMs, 1, 0);
      followRef.current = true;
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    c.addEventListener('mousedown', onDown);
    c.addEventListener('dblclick', onDbl);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      c.removeEventListener('wheel', onWheel);
      c.removeEventListener('mousedown', onDown);
      c.removeEventListener('dblclick', onDbl);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  return <canvas ref={canvasRef} className="block" style={{ cursor: 'pointer' }} />;
};

export default WaveformCanvas;
