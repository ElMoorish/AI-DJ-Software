import React, { useState, useEffect, useRef, useCallback, useMemo, memo } from 'react';
import { useStore } from '../../store';
import { WaveformBins } from '../../audio/waveformData';
import WaveformCanvas, { WaveCue } from '../Waveform/WaveformCanvas';
import RenderModal from './RenderModal';
import { DeckId, getAudioEngine } from '../../audio/webAudioEngine';
import { useDeckFrame, useDeckState, useDeckValue, useMasterState } from '../../audio/useAudioEngine';
import { useHotCues } from '../../audio/useHotCues';
import { HOT_CUE_COLORS, HOT_CUE_LABELS, HotCueLabel } from '../../audio/cues';

const ipc = (window as any).electron;

/* ── EQ Knob ──────────────────────────────────────────────────── */
interface KnobProps {
  value: number;
  min?: number;
  max?: number;
  label: string;
  size?: number;
  color?: string;
  /** Narrow decks: hide the numeric readout (shown as a tooltip instead). */
  compact?: boolean;
  onChange: (v: number) => void;
}

const Knob = memo<KnobProps>(({ value, min = -12, max = 6, label, size = 44, color = '#7c6dff', compact = false, onChange }) => {
  const dragging = useRef(false);
  const startY = useRef(0);
  const startVal = useRef(value);

  const normalised = (value - min) / (max - min);
  const angleDeg = -135 + normalised * 270;
  const rad = (angleDeg * Math.PI) / 180;
  const cx = size / 2, cy = size / 2, r = size / 2 - 5;

  const startRad = (-135 * Math.PI) / 180;
  const arcX1 = cx + r * Math.cos(startRad);
  const arcY1 = cy + r * Math.sin(startRad);
  const arcX2 = cx + r * Math.cos(rad);
  const arcY2 = cy + r * Math.sin(rad);
  const largeArc = normalised * 270 > 180 ? 1 : 0;

  const handleMouseDown = (e: React.MouseEvent) => {
    dragging.current = true;
    startY.current = e.clientY;
    startVal.current = value;
    e.preventDefault();
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragging.current) return;
      const dy = startY.current - e.clientY;
      const range = max - min;
      const newVal = Math.max(min, Math.min(max, startVal.current + (dy / 80) * range));
      onChange(Math.round(newVal * 10) / 10);
    };
    const onUp = () => { dragging.current = false; };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [min, max, onChange]);

  const dotX = cx + (r - 3) * Math.cos(rad);
  const dotY = cy + (r - 3) * Math.sin(rad);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, cursor: 'ns-resize' }}>
      {/* No SVG drop-shadow filter: it forces a GPU re-raster on every value change. */}
      <svg width={size} height={size} onMouseDown={handleMouseDown} onDoubleClick={() => onChange(0)}>
        <title>{`${label} ${value >= 0 ? '+' : ''}${value.toFixed(1)} dB (double-click to reset)`}</title>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="3" />
        <circle cx={cx} cy={cy} r={r - 6} fill="rgba(255,255,255,0.04)" />
        <path
          d={`M ${arcX1} ${arcY1} A ${r} ${r} 0 ${largeArc} 1 ${arcX2} ${arcY2}`}
          fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" opacity={0.9}
        />
        <circle cx={dotX} cy={dotY} r={3.5} fill={color} />
      </svg>
      <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
        {label}
      </span>
      {!compact && (
        <span style={{ fontSize: 10, fontWeight: 600, fontFamily: 'JetBrains Mono, monospace', color }}>
          {value >= 0 ? '+' : ''}{value.toFixed(0)}
        </span>
      )}
    </div>
  );
});

/* ── Peak Meter (reads the analyser every frame, no React state) ── */
const PeakMeter = memo<{ read: () => number }>(({ read }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readRef = useRef(read);
  readRef.current = read;
  const held = useRef(-60);

  useEffect(() => {
    let raf: number;
    const draw = () => {
      const c = canvasRef.current;
      const ctx = c?.getContext('2d');
      if (!c || !ctx) { raf = requestAnimationFrame(draw); return; }
      const w = c.width, h = c.height;
      ctx.clearRect(0, 0, w, h);

      // Instant attack, ~20 dB/s release, like a hardware PPM.
      const db = readRef.current();
      held.current = db > held.current ? db : Math.max(db, held.current - 0.35);

      const segH = 4, gap = 2, totalSeg = Math.floor(h / (segH + gap));
      const level = Math.max(0, Math.min(1, (held.current + 60) / 60));
      const litSegs = Math.round(level * totalSeg);
      for (let i = 0; i < totalSeg; i++) {
        const y = h - i * (segH + gap) - segH;
        const t = i / totalSeg;
        ctx.fillStyle = i >= litSegs ? 'rgba(255,255,255,0.04)'
          : t < 0.6 ? '#00e676' : t < 0.85 ? '#ffd740' : '#ff4f6a';
        ctx.fillRect(0, y, w, segH);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  return <canvas ref={canvasRef} width={8} height={72} style={{ borderRadius: 2 }} />;
});

/* ── Time formatter ───────────────────────────────────────────── */
const fmt = (ms: number) => {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

/* ── Playhead-driven pieces: updated imperatively per frame ── */
interface DeckClockProps { deck: DeckId; accentColor: string; altColor: string; isPlaying: boolean }

const DeckClock = memo<DeckClockProps>(({ deck, accentColor, altColor, isPlaying }) => {
  const durationMs = useDeckValue(deck, s => s.duration_ms);
  const loopLenMs = useDeckValue(deck, s => (s.loop_active && s.loop_end_ms !== null && s.loop_start_ms !== null)
    ? s.loop_end_ms - s.loop_start_ms : null);
  const elapsedRef = useRef<HTMLSpanElement>(null);
  const remainRef = useRef<HTMLSpanElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const lastSec = useRef(-1);

  useDeckFrame(deck, (ms) => {
    if (fillRef.current) {
      const p = durationMs > 0 ? ms / durationMs : 0;
      fillRef.current.style.transform = `scaleX(${p})`;
    }
    const sec = Math.floor(ms / 1000);
    if (sec !== lastSec.current) {
      lastSec.current = sec;
      if (elapsedRef.current) elapsedRef.current.textContent = fmt(ms);
      if (remainRef.current) remainRef.current.textContent = `−${fmt(durationMs - ms)}`;
    }
  });
  // New track: refresh the text on the next frame.
  useEffect(() => { lastSec.current = -1; }, [durationMs]);

  return (
    <>
      {durationMs > 0 && (
        <div className="progress-bar" style={{ marginTop: -4 }}>
          <div ref={fillRef} className="progress-bar-fill" style={{
            width: '100%',
            transformOrigin: 'left center',
            transform: 'scaleX(0)',
            willChange: 'transform',
            background: isPlaying
              ? `linear-gradient(90deg, ${accentColor}, ${altColor})`
              : `linear-gradient(90deg, ${accentColor}80, ${accentColor}40)`,
          }} />
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontFamily: 'JetBrains Mono, monospace', padding: '0 2px' }}>
        <span ref={elapsedRef} style={{ color: accentColor, fontWeight: 600 }}>0:00</span>
        {loopLenMs !== null && (
          <span style={{ color: '#f97316', fontWeight: 700, fontSize: 10, letterSpacing: '0.05em' }}>
            ↺ LOOP {(loopLenMs / 1000).toFixed(2)}s
          </span>
        )}
        <span ref={remainRef} style={{ color: 'var(--text-muted)' }}>−{fmt(durationMs)}</span>
      </div>
    </>
  );
});

/* ── Hot cue pads ─────────────────────────────────────────────── */
type HotCueApi = ReturnType<typeof useHotCues>;

const STAGE_TEXT: Record<string, string> = {
  queued: 'Queued', loading: 'Decoding', beats: 'Beats & downbeats', structure: 'Sections', saving: 'Saving', error: 'Failed',
};

const HotCuePads = memo<{ api: HotCueApi; ready: boolean; accentColor: string }>(({ api, ready, accentColor }) => {
  const { cues, structure, progress, error, trigger, remove, analyze } = api;
  const running = progress?.status === 'running';
  const backend = structure?.backend;
  const tip = structure
    ? `AI cues: beats ${backend?.beats ?? '?'}${backend?.beats_device ? ` (${backend.beats_device})` : ''}, sections ${backend?.structure ?? '?'} · ${structure.bpm.toFixed(2)} BPM
Click: re-analyse (keeps your cues) · Shift+click: re-analyse and reset all pads`
    : 'Analyse beats and sections to generate the 8 AI hot cues';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <div style={{ display: 'flex', gap: 3, alignItems: 'stretch', height: 22 }}>
        <button
          title={tip}
          disabled={!ready || running}
          onClick={e => void analyze(e.shiftKey)}
          style={{
            width: 26, flexShrink: 0, borderRadius: 4, fontSize: 9, fontWeight: 800, letterSpacing: '0.04em',
            background: structure ? `${accentColor}22` : 'rgba(255,255,255,0.05)',
            border: `1px solid ${structure ? `${accentColor}55` : 'rgba(255,255,255,0.1)'}`,
            color: structure ? accentColor : 'var(--text-muted)', cursor: ready && !running ? 'pointer' : 'default',
          }}
        >AI</button>
        {HOT_CUE_LABELS.map((label, slot) => {
          const cue = cues[slot];
          const color = cue?.color ?? HOT_CUE_COLORS[label as HotCueLabel];
          return (
            <button
              key={slot}
              disabled={!ready}
              title={cue
                ? `${cue.label} · ${(cue.position_ms / 1000).toFixed(2)} s · ${cue.source === 'user' ? 'manual' : cue.basis === 'phrase-grid' ? 'AI (phrase grid)' : 'AI'}
Click: jump · Shift+click or right-click: delete`
                : `${label} (empty)
Click: set at playhead, snapped to the beat · Alt+click: exact position`}
              onClick={e => { if (e.shiftKey && cue) void remove(slot); else void trigger(slot, { free: e.altKey }); }}
              onContextMenu={e => { e.preventDefault(); if (cue) void remove(slot); }}
              style={{
                flex: 1, minWidth: 0, borderRadius: 4, padding: '0 2px',
                fontSize: 8.5, fontWeight: 800, letterSpacing: '0.02em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                cursor: ready ? 'pointer' : 'default',
                background: cue ? `${color}30` : 'transparent',
                // Longhand only: mixing `border` with `borderBottom` breaks React re-renders.
                // Longhand per side only: React warns when shorthands and longhands mix.
                borderStyle: cue ? 'solid' : 'dashed',
                borderTopColor: cue ? `${color}90` : 'rgba(255,255,255,0.12)',
                borderLeftColor: cue ? `${color}90` : 'rgba(255,255,255,0.12)',
                borderRightColor: cue ? `${color}90` : 'rgba(255,255,255,0.12)',
                borderBottomColor: cue ? (cue.source === 'user' ? color : `${color}90`) : 'rgba(255,255,255,0.12)',
                borderWidth: cue && cue.source === 'user' ? '1px 1px 2px 1px' : '1px',
                color: cue ? color : 'var(--text-muted)',
                opacity: cue && cue.basis === 'phrase-grid' ? 0.75 : 1,
              }}
            >{cue ? cue.label : label}</button>
          );
        })}
      </div>
      {(running || error) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 9, color: error ? '#ff4f6a' : 'var(--text-muted)' }}>
          {running ? (
            <>
              <span style={{ flexShrink: 0 }}>{STAGE_TEXT[progress!.stage] ?? progress!.stage}…</span>
              <div style={{ flex: 1, height: 3, background: 'rgba(255,255,255,0.06)', borderRadius: 2, overflow: 'hidden' }}>
                <div style={{ width: `${Math.max(3, progress!.percent)}%`, height: '100%', background: accentColor, transition: 'width 0.3s ease' }} />
              </div>
              <span style={{ fontFamily: 'JetBrains Mono, monospace' }}>{Math.round(progress!.percent)}%</span>
            </>
          ) : (
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={error!}>Analysis failed: {error}</span>
          )}
        </div>
      )}
    </div>
  );
});

/* ── Deck Panel ───────────────────────────────────────────────── */
const smallBtn: React.CSSProperties = {
  width: 26, height: 28,
  background: 'rgba(255,255,255,0.05)',
  border: '1px solid rgba(255,255,255,0.08)',
  borderRadius: 6,
  color: 'var(--text-secondary)',
  fontSize: 14, fontWeight: 700,
  cursor: 'pointer', lineHeight: 1,
};

const DeckPanel = memo<{ deck: DeckId; containerWidth: number; waveHeight: number }>(({ deck, containerWidth, waveHeight }) => {
  const engine = getAudioEngine();
  const state = useDeckState(deck);
  const [waveform, setWaveform] = useState<WaveformBins | null>(null);
  const waveBoxRef = useRef<HTMLDivElement>(null);
  const [waveWidth, setWaveWidth] = useState(0);
  const hotCues = useHotCues(deck);

  const isA = deck === 'A';
  const accentColor = isA ? '#7c6dff' : '#00d4ff';
  const altColor = isA ? '#00d4ff' : '#7c6dff';
  const accentGlow = isA ? 'rgba(124,109,255,0.4)' : 'rgba(0,212,255,0.35)';
  const hasTrack = !!state.track_id;
  const ready = state.load_status === 'ready';
  // Below this width the full-size controls row overflows the deck panel
  // (e.g. with DevTools docked, or a 1200 px window).
  const compact = containerWidth < 440;
  const knobSize = compact ? 32 : 40;
  const padX = compact ? 7 : 10;

  // 16k-bin waveform from the decoded PCM, once the track is ready (cached per track).
  useEffect(() => {
    if (!state.track_id || !ready) { setWaveform(null); return; }
    let alive = true;
    const t = setTimeout(() => { if (alive) setWaveform(engine.getWaveform(deck)); }, 0);
    return () => { alive = false; clearTimeout(t); };
  }, [state.track_id, ready, engine, deck]);

  // The waveform fills its own box: measure it rather than guessing from the mixer width.
  useEffect(() => {
    const el = waveBoxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWaveWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Stable handlers so memoised children never re-render for identity changes.
  const getPlayhead = useCallback(() => engine.getPositionMs(deck), [engine, deck]);
  const onSeek = useCallback((ms: number) => { engine.seek(deck, ms); }, [engine, deck]);
  const onEqLow = useCallback((db: number) => engine.setEq(deck, 'low', db), [engine, deck]);
  const onEqMid = useCallback((db: number) => engine.setEq(deck, 'mid', db), [engine, deck]);
  const onEqHigh = useCallback((db: number) => engine.setEq(deck, 'high', db), [engine, deck]);
  // Held nudge = temporary pitch bend on top of the tempo (SYNC keeps working).
  const nudge = (factor: number) => engine.nudge(deck, factor);
  const otherHasGrid = useDeckValue(deck === 'A' ? 'B' : 'A', s => s.has_grid);
  const keyLockAvailable = useMasterState().key_lock_available;
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const toggleSync = () => {
    const ok = engine.setSync(deck, !state.sync);
    setSyncMsg(ok ? null : 'Tempos too far apart to sync (±16 %, or half/double time)');
  };

  // Hot cues drawn on the waveform, coloured like their pads; the beat grid is the engine's
  // (constant-tempo when steady), so ticks and drag-snapping match quantise and SYNC.
  const waveCues = useMemo<(WaveCue | null)[]>(
    () => hotCues.cues.map(c => c ? { slot: c.slot, positionMs: c.position_ms, label: c.label, color: c.color } : null),
    [hotCues.cues]);
  const grid = useMemo(() => engine.getBeatGrid(deck), [engine, deck, state.has_grid, state.track_id, hotCues.structure]);
  const beatsMs = useMemo(() => grid?.beats_ms ?? [], [grid]);
  const downbeatsMs = useMemo(() => grid?.downbeats_ms ?? [], [grid]);
  const moveCue = hotCues.move;
  // The canvas already snapped (to the engine grid); store exactly what was shown.
  const onCueMove = useCallback((slot: number, ms: number) => { void moveCue(slot, ms, { free: true }); }, [moveCue]);
  const release = () => nudge(1);

  return (
    <div style={{
      flex: 1, display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0,
      background: 'rgba(255,255,255,0.018)', borderRadius: 12,
      border: `1px solid ${hasTrack ? `${accentColor}30` : 'rgba(255,255,255,0.05)'}`,
      padding: '10px 12px', position: 'relative', overflow: 'hidden',
      transition: 'border-color 0.3s ease',
    }}>
      <div style={{
        position: 'absolute', top: 8, right: 10, fontSize: 11, fontWeight: 800,
        letterSpacing: '0.12em', color: accentColor, opacity: 0.5, userSelect: 'none',
      }}>
        DECK {deck}
      </div>

      {/* Track info row */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingRight: 52 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{
            fontSize: 13, fontWeight: 700,
            color: hasTrack ? 'var(--text-primary)' : 'var(--text-muted)',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', letterSpacing: '-0.01em',
          }}>
            {state.title || '— No Track Loaded —'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 1 }}>
            {state.artist || ''}
          </div>
        </div>

        {hasTrack && (
          <div style={{ textAlign: 'right', flexShrink: 0 }}>
            <div style={{ fontSize: 18, fontWeight: 700, fontFamily: 'JetBrains Mono, monospace', color: accentColor, lineHeight: 1.1, letterSpacing: '-0.02em' }}>
              {state.bpm > 0 ? state.bpm.toFixed(1) : '—'}
            </div>
            <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text-muted)', textTransform: 'uppercase' }}>BPM</div>
            <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end', marginTop: 3 }}>
              <button
                onClick={toggleSync}
                disabled={!ready || !state.has_grid || !otherHasGrid}
                title={syncMsg ?? (!state.has_grid || !otherHasGrid
                  ? 'SYNC needs beat analysis on both decks (AI button)'
                  : state.sync ? 'Synced: tempo matched and beats phase-locked to the other deck. Click to release.'
                    : 'Match tempo and lock the beats to the other deck')}
                style={{
                  padding: '1px 6px', borderRadius: 4, fontSize: 9, fontWeight: 800, letterSpacing: '0.06em',
                  cursor: ready && state.has_grid && otherHasGrid ? 'pointer' : 'default',
                  background: state.sync ? accentColor : 'transparent',
                  color: state.sync ? '#0a0a0f' : syncMsg ? '#ff4f6a' : 'var(--text-muted)',
                  borderStyle: 'solid', borderWidth: 1,
                  borderColor: state.sync ? accentColor : syncMsg ? '#ff4f6a' : 'rgba(255,255,255,0.15)',
                  opacity: !state.has_grid || !otherHasGrid ? 0.45 : 1,
                }}
              >SYNC</button>
              <button
                onClick={() => engine.setKeyLock(deck, !state.key_lock)}
                disabled={!keyLockAvailable}
                title={!keyLockAvailable
                  ? 'Key lock unavailable (needs WebAssembly + AudioWorklet)'
                  : !state.key_lock ? 'Key lock off: tempo changes shift the pitch (vinyl). Click to keep the key.'
                    : state.key_lock_engaged ? `Key lock: correcting ${(-12 * Math.log2(state.playback_rate)).toFixed(2)} semitones so the key stays put`
                      : 'Key lock on (idle at the original tempo). Click for vinyl mode.'}
                style={{
                  padding: '1px 6px', borderRadius: 4, fontSize: 9, fontWeight: 800, letterSpacing: '0.06em',
                  cursor: keyLockAvailable ? 'pointer' : 'default',
                  background: state.key_lock && state.key_lock_engaged ? accentColor : 'transparent',
                  color: state.key_lock && state.key_lock_engaged ? '#0a0a0f' : state.key_lock ? accentColor : 'var(--text-muted)',
                  borderStyle: 'solid', borderWidth: 1,
                  borderColor: state.key_lock ? accentColor : 'rgba(255,255,255,0.15)',
                  opacity: keyLockAvailable ? 1 : 0.45,
                }}
              >KEY</button>
              {state.key_camelot && (
                <div style={{
                  padding: '2px 6px', borderRadius: 4, background: `${accentColor}20`,
                  color: accentColor, fontSize: 10, fontWeight: 700, letterSpacing: '0.05em',
                }}>
                  {state.key_camelot}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Waveform */}
      <div ref={waveBoxRef} className="waveform-container" style={{ height: waveHeight, flexShrink: 0, overflow: 'hidden', borderRadius: 6 }}>
        {waveform && ready && waveWidth > 0 ? (
          <WaveformCanvas
            data={waveform}
            width={waveWidth}
            height={waveHeight}
            beatsMs={beatsMs}
            downbeatsMs={downbeatsMs}
            cues={waveCues}
            getPlayheadMs={getPlayhead}
            onSeek={onSeek}
            onCueMove={onCueMove}
            label={deck}
            accent={accentColor}
          />
        ) : (
          <div style={{
            height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 11, color: state.load_status === 'error' ? '#ff4f6a' : 'var(--text-muted)', gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
            </svg>
            {state.load_status === 'loading' ? 'Decoding audio into memory…'
              : state.load_status === 'error' ? `Could not load audio: ${state.load_error ?? 'unknown error'}`
              : hasTrack ? 'Loading waveform…' : 'Load a track to see waveform'}
          </div>
        )}
      </div>

      <DeckClock deck={deck} accentColor={accentColor} altColor={altColor} isPlaying={state.is_playing} />

      <HotCuePads api={hotCues} ready={ready} accentColor={accentColor} />

      {/* Controls row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: compact ? 4 : 6, flexDirection: isA ? 'row' : 'row-reverse' }}>
        {/* Pitch nudge (held) */}
        <div style={{ display: 'flex', gap: 3 }}>
          <button title="Nudge slower" disabled={!ready} style={smallBtn}
            onMouseDown={() => nudge(0.985)} onMouseUp={() => nudge(1)} onMouseLeave={release}>−</button>
          <button title="Nudge faster" disabled={!ready} style={smallBtn}
            onMouseDown={() => nudge(1.015)} onMouseUp={() => nudge(1)} onMouseLeave={release}>+</button>
        </div>

        <button
          onClick={() => engine.cue(deck)}
          disabled={!ready}
          style={{
            padding: `0 ${padX}px`, height: 28, background: `${accentColor}18`,
            border: `1px solid ${accentColor}35`, borderRadius: 6, color: accentColor,
            fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', cursor: 'pointer', textTransform: 'uppercase',
          }}
        >CUE</button>

        <button
          onClick={() => { void engine.togglePlay(deck); }}
          disabled={!ready}
          style={{
            width: 42, height: 42, borderRadius: '50%', display: 'flex', alignItems: 'center',
            justifyContent: 'center', border: 'none', cursor: ready ? 'pointer' : 'default', flexShrink: 0,
            transition: 'background 0.15s ease',
            background: state.is_playing
              ? `linear-gradient(135deg, ${accentColor}, ${isA ? '#5f52e8' : '#0096cc'})`
              : `${accentColor}25`,
            boxShadow: state.is_playing
              ? `0 0 20px ${accentGlow}, 0 4px 12px rgba(0,0,0,0.4)`
              : `inset 0 1px 0 ${accentColor}30`,
          }}
        >
          {state.is_playing
            ? <svg width="14" height="14" viewBox="0 0 24 24" fill="white"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>
            : <svg width="14" height="14" viewBox="0 0 24 24" fill={accentColor}><polygon points="5,3 19,12 5,21" /></svg>
          }
        </button>

        <button
          onClick={() => engine.toggleLoop(deck)}
          disabled={!ready}
          title="Toggle loop (creates a 4-beat loop at the playhead if none is set)"
          style={{
            padding: `0 ${padX}px`, height: 28,
            background: state.loop_active ? 'rgba(249,115,22,0.18)' : 'rgba(255,255,255,0.05)',
            border: `1px solid ${state.loop_active ? 'rgba(249,115,22,0.4)' : 'rgba(255,255,255,0.08)'}`,
            borderRadius: 6, color: state.loop_active ? '#f97316' : 'var(--text-muted)',
            fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', cursor: 'pointer', textTransform: 'uppercase',
          }}
        >↺ LOOP</button>

        <div style={{ display: 'flex', gap: compact ? 4 : 8, marginLeft: isA ? 'auto' : 0, marginRight: isA ? 0 : 'auto', alignItems: 'center' }}>
          <Knob value={state.eq_low} label="Low" color={accentColor} size={knobSize} compact onChange={onEqLow} />
          <Knob value={state.eq_mid} label="Mid" color={accentColor} size={knobSize} compact onChange={onEqMid} />
          <Knob value={state.eq_high} label="Hi" color={accentColor} size={knobSize} compact onChange={onEqHigh} />
          {/* Channel fader */}
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
            <input
              type="range" min={0} max={1} step={0.01}
              value={state.volume}
              aria-label={`Deck ${deck} volume`}
              onChange={e => engine.setVolume(deck, parseFloat(e.target.value))}
              style={{ writingMode: 'vertical-lr', direction: 'rtl', height: knobSize + 4, width: 14 }}
            />
            <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.1em', color: 'var(--text-muted)' }}>VOL</span>
          </div>
        </div>
      </div>
    </div>
  );
});

/* ── Center column (master section) ───────────────────────────── */
const AUTO_MIX_BARS = [8, 16, 32] as const;

const MasterColumn = memo<{ onRender: () => void }>(({ onRender }) => {
  const engine = getAudioEngine();
  const { crossfader, auto_mix: autoMix } = useMasterState();
  const readPeak = useCallback(() => engine.getPeakDb(), [engine]);
  const aPlaying = useDeckValue('A', s => s.is_playing);
  const bPlaying = useDeckValue('B', s => s.is_playing);
  const aReady = useDeckValue('A', s => s.load_status === 'ready');
  const bReady = useDeckValue('B', s => s.load_status === 'ready');
  const [bars, setBars] = useState<number>(16);
  const [mixMsg, setMixMsg] = useState<string | null>(null);
  const xfRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  // The audible deck mixes out into the other one.
  const from: DeckId | null = aPlaying && bPlaying ? (crossfader <= 0.5 ? 'A' : 'B') : aPlaying ? 'A' : bPlaying ? 'B' : null;
  const to: DeckId | null = from ? (from === 'A' ? 'B' : 'A') : null;
  const canMix = !!from && (to === 'A' ? aReady : bReady);

  // While a mix runs, move the crossfader and the progress line every frame.
  useEffect(() => {
    if (!autoMix) return;
    let raf = 0;
    const tick = () => {
      const now = engine.currentTime();
      if (xfRef.current) xfRef.current.value = String(engine.crossfaderNow());
      const total = autoMix.endCtx - autoMix.startCtx;
      const u = Math.max(0, Math.min(1, (now - autoMix.startCtx) / total));
      if (barRef.current) barRef.current.style.transform = `scaleX(${u})`;
      if (statusRef.current) {
        statusRef.current.textContent = now < autoMix.startCtx
          ? `${autoMix.from}→${autoMix.to} in ${Math.ceil(autoMix.startCtx - now)} s`
          : `${autoMix.from}→${autoMix.to} · bar ${Math.min(autoMix.bars, Math.floor(u * autoMix.bars) + 1)}/${autoMix.bars}`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [autoMix, engine]);

  const startMix = () => {
    if (!from || !to) return;
    const res = engine.startAutoMix(from, to, { bars });
    setMixMsg(res.ok ? null : res.reason);
  };

  return (
    <div style={{
      width: 110, display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'space-between', gap: 6, flexShrink: 0, padding: '4px 0',
    }}>
      <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.15em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
        MASTER
      </div>

      <div style={{ display: 'flex', gap: 5, alignItems: 'flex-end' }}>
        <PeakMeter read={readPeak} />
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 3 }}>
          {['-3', '-6', '-12', '-∞'].map(label => (
            <div key={label} style={{ fontSize: 8, color: 'var(--text-muted)', fontFamily: 'JetBrains Mono, monospace', lineHeight: 1 }}>{label}</div>
          ))}
        </div>
        <PeakMeter read={readPeak} />
      </div>

      <div style={{ width: '100%' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
          <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--accent)', letterSpacing: '0.05em' }}>A</span>
          <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.08em' }}>XFADE</span>
          <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--deck-b)', letterSpacing: '0.05em' }}>B</span>
        </div>
        <input
          ref={xfRef}
          id="crossfader"
          type="range" min={0} max={1} step={0.005}
          value={crossfader}
          onChange={e => engine.setCrossfader(parseFloat(e.target.value))}
          onDoubleClick={() => engine.setCrossfader(0.5)}
          className="crossfader-track"
          style={{ width: '100%', height: 20, padding: '8px 0' }}
        />
      </div>

      {/* Auto mix: phrase-aligned, tempo-matched, bass swap + equal-power sweep */}
      <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 3 }}>
        {autoMix ? (
          <>
            <button
              onClick={() => engine.cancelAutoMix()}
              title="Cancel the transition (both decks keep playing)"
              style={{
                width: '100%', padding: '6px 0', borderRadius: 8, fontSize: 10, fontWeight: 800, letterSpacing: '0.05em',
                cursor: 'pointer', color: '#0a0a0f', background: 'linear-gradient(90deg, var(--accent), #22d3ee)', border: 'none',
              }}
            >■ CANCEL MIX</button>
            <div style={{ height: 3, background: 'rgba(255,255,255,0.08)', borderRadius: 2, overflow: 'hidden' }}>
              <div ref={barRef} style={{ height: '100%', width: '100%', transformOrigin: 'left', transform: 'scaleX(0)', background: '#22d3ee' }} />
            </div>
            <span ref={statusRef} style={{ fontSize: 9, color: 'var(--text-secondary)', textAlign: 'center', fontFamily: 'JetBrains Mono, monospace' }} />
          </>
        ) : (
          <>
            <button
              onClick={startMix}
              disabled={!canMix}
              title={mixMsg ?? (canMix
                ? `Mix ${from} into ${to} over ${bars} bars: ${to} enters on the OUTRO downbeat of ${from} (or the next 8-bar phrase), tempo-matched, with a bass swap halfway`
                : 'Play one deck and load a track on the other')}
              style={{
                width: '100%', padding: '6px 0', borderRadius: 8, fontSize: 10, fontWeight: 800, letterSpacing: '0.05em',
                cursor: canMix ? 'pointer' : 'default',
                color: mixMsg ? '#ff4f6a' : canMix ? '#22d3ee' : 'var(--text-muted)',
                background: canMix ? 'rgba(34,211,238,0.12)' : 'rgba(255,255,255,0.04)',
                borderStyle: 'solid', borderWidth: 1,
                borderColor: mixMsg ? 'rgba(255,79,106,0.5)' : canMix ? 'rgba(34,211,238,0.35)' : 'rgba(255,255,255,0.08)',
              }}
            >AUTO MIX{from && to ? ` ${from}→${to}` : ''}</button>
            <div style={{ display: 'flex', gap: 3 }}>
              {AUTO_MIX_BARS.map(n => (
                <button key={n} onClick={() => setBars(n)} title={`Blend over ${n} bars`}
                  style={{
                    flex: 1, padding: '1px 0', borderRadius: 4, fontSize: 9, fontWeight: 700, cursor: 'pointer',
                    background: bars === n ? 'rgba(34,211,238,0.2)' : 'transparent',
                    color: bars === n ? '#22d3ee' : 'var(--text-muted)',
                    borderStyle: 'solid', borderWidth: 1, borderColor: bars === n ? 'rgba(34,211,238,0.4)' : 'rgba(255,255,255,0.08)',
                  }}>{n}</button>
              ))}
            </div>
          </>
        )}
      </div>

      <button
        id="render-mix-btn"
        onClick={onRender}
        style={{
          width: '100%', padding: '7px 0', borderRadius: 8,
          border: '1px solid rgba(124,109,255,0.25)', background: 'rgba(124,109,255,0.12)',
          color: 'var(--accent)', fontSize: 11, fontWeight: 700, letterSpacing: '0.05em',
          cursor: 'pointer', transition: 'background 0.15s', display: 'flex',
          alignItems: 'center', justifyContent: 'center', gap: 5,
        }}
      >
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <path d="M12 15V3m0 12l-4-4m4 4l4-4M2 17l.621 2.485A2 2 0 004.561 21h14.878a2 2 0 001.94-1.515L22 17" />
        </svg>
        Render Mix
      </button>
    </div>
  );
});

/* ── MixerBar ─────────────────────────────────────────────────── */
const MixerBar: React.FC = () => {
  const [showRender, setShowRender] = useState(false);
  const [containerWidth, setContainerWidth] = useState(400);
  const [containerHeight, setContainerHeight] = useState(292);
  const containerRef = useRef<HTMLDivElement>(null);
  const activePlaylist = useStore(s => s.activePlaylist);
  const openRender = useCallback(() => setShowRender(true), []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.floor(entry.contentRect.width / 2 - 60);
      setContainerWidth(Math.max(200, w));
      setContainerHeight(Math.floor(entry.contentRect.height));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The waveform takes whatever height the splitter gives the mixer, beyond the controls.
  const waveHeight = Math.max(48, Math.min(420, containerHeight - 208));

  return (
    <>
      {showRender && <RenderModal playlistId={activePlaylist?.playlist_id} onClose={() => setShowRender(false)} />}

      <div
        ref={containerRef}
        style={{ height: '100%', display: 'flex', alignItems: 'stretch', padding: '10px 12px', gap: 10 }}
      >
        <DeckPanel deck="A" containerWidth={containerWidth} waveHeight={waveHeight} />
        <MasterColumn onRender={openRender} />
        <DeckPanel deck="B" containerWidth={containerWidth} waveHeight={waveHeight} />
      </div>
    </>
  );
};

export default MixerBar;
