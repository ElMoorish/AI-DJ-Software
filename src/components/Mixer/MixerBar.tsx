import React, { useState, useEffect, useRef, useCallback, memo } from 'react';
import { useStore } from '../../store';
import { WaveformData } from '../../types';
import WaveformCanvas from '../Waveform/WaveformCanvas';
import RenderModal from './RenderModal';
import { DeckId, getAudioEngine } from '../../audio/webAudioEngine';
import { useDeckFrame, useDeckState, useDeckValue, useMasterState } from '../../audio/useAudioEngine';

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

const DeckPanel = memo<{ deck: DeckId; containerWidth: number }>(({ deck, containerWidth }) => {
  const engine = getAudioEngine();
  const state = useDeckState(deck);
  const [waveform, setWaveform] = useState<WaveformData | null>(null);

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

  useEffect(() => {
    if (!state.track_id) { setWaveform(null); return; }
    let alive = true;
    setWaveform(null);
    ipc.invoke('waveform:get', state.track_id)
      .then((w: WaveformData) => { if (alive) setWaveform(w); })
      .catch(() => { });
    return () => { alive = false; };
  }, [state.track_id]);

  // Stable handlers so memoised children never re-render for identity changes.
  const getPlayhead = useCallback(() => engine.getPositionMs(deck), [engine, deck]);
  const onSeek = useCallback((ms: number) => { engine.seek(deck, ms); }, [engine, deck]);
  const onEqLow = useCallback((db: number) => engine.setEq(deck, 'low', db), [engine, deck]);
  const onEqMid = useCallback((db: number) => engine.setEq(deck, 'mid', db), [engine, deck]);
  const onEqHigh = useCallback((db: number) => engine.setEq(deck, 'high', db), [engine, deck]);
  const nudge = (rate: number) => engine.setPlaybackRate(deck, rate);
  const release = () => { if (state.playback_rate !== 1) nudge(1); };

  return (
    <div style={{
      flex: 1, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0,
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
            {state.key_camelot && (
              <div style={{
                marginTop: 3, padding: '2px 6px', borderRadius: 4, background: `${accentColor}20`,
                color: accentColor, fontSize: 10, fontWeight: 700, letterSpacing: '0.05em',
              }}>
                {state.key_camelot}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Waveform */}
      <div className="waveform-container" style={{ height: 64, flexShrink: 0 }}>
        {waveform && ready ? (
          <WaveformCanvas
            data={waveform}
            width={containerWidth}
            height={64}
            playheadMs={0}
            getPlayheadMs={getPlayhead}
            bpm={state.bpm}
            onSeek={onSeek}
            label={deck}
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
          <Knob value={state.eq_low} label="Low" color={accentColor} size={knobSize} compact={compact} onChange={onEqLow} />
          <Knob value={state.eq_mid} label="Mid" color={accentColor} size={knobSize} compact={compact} onChange={onEqMid} />
          <Knob value={state.eq_high} label="Hi" color={accentColor} size={knobSize} compact={compact} onChange={onEqHigh} />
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
const MasterColumn = memo<{ onRender: () => void }>(({ onRender }) => {
  const engine = getAudioEngine();
  const { crossfader } = useMasterState();
  const readPeak = useCallback(() => engine.getPeakDb(), [engine]);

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
          id="crossfader"
          type="range" min={0} max={1} step={0.005}
          value={crossfader}
          onChange={e => engine.setCrossfader(parseFloat(e.target.value))}
          onDoubleClick={() => engine.setCrossfader(0.5)}
          className="crossfader-track"
          style={{ width: '100%', height: 20, padding: '8px 0' }}
        />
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
  const containerRef = useRef<HTMLDivElement>(null);
  const activePlaylist = useStore(s => s.activePlaylist);
  const openRender = useCallback(() => setShowRender(true), []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.floor(entry.contentRect.width / 2 - 60);
      setContainerWidth(Math.max(200, w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <>
      {showRender && <RenderModal playlistId={activePlaylist?.playlist_id} onClose={() => setShowRender(false)} />}

      <div
        ref={containerRef}
        style={{ height: '100%', display: 'flex', alignItems: 'stretch', padding: '10px 12px', gap: 10 }}
      >
        <DeckPanel deck="A" containerWidth={containerWidth} />
        <MasterColumn onRender={openRender} />
        <DeckPanel deck="B" containerWidth={containerWidth} />
      </div>
    </>
  );
};

export default MixerBar;
