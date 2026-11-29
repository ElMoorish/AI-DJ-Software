import { useCallback, useEffect, useRef, useState } from 'react';
import {
  HOT_CUE_LABELS, HotCueSet, StructureAnalysis, emptyCueSet, quantizeCue,
} from './cues';
import { DeckId, getAudioEngine } from './webAudioEngine';
import { useDeckValue } from './useAudioEngine';

export interface CueAnalysisProgress {
  trackId: string;
  status: 'running' | 'done' | 'error';
  stage: string;
  percent: number;
  error?: string;
}

export interface StoredStructure extends StructureAnalysis {
  analyzed_at: string;
}

interface CueSnapshot {
  cues: HotCueSet;
  structure: StoredStructure | null;
  progress: CueAnalysisProgress | null;
}

const ipc = () => (window as any).electron;

/**
 * Hot cues for whatever track is on `deck`: loads the 8 pads and the beat grid,
 * follows live analysis progress, and exposes pad actions.
 */
export function useHotCues(deck: DeckId) {
  const trackId = useDeckValue(deck, s => s.track_id);
  const [cues, setCues] = useState<HotCueSet>(emptyCueSet);
  const [structure, setStructure] = useState<StoredStructure | null>(null);
  const [progress, setProgress] = useState<CueAnalysisProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  current.current = trackId;

  const apply = useCallback((id: string, snap: CueSnapshot) => {
    if (current.current !== id) return; // stale response for a previous track
    setCues(snap.cues ?? emptyCueSet());
    setStructure(snap.structure ?? null);
    setProgress(snap.progress ?? null);
  }, []);

  const reload = useCallback(async (id: string) => {
    try { apply(id, await ipc().invoke('cues:get', id)); setError(null); }
    catch (e: any) { if (current.current === id) setError(e?.message ?? String(e)); }
  }, [apply]);

  useEffect(() => {
    setCues(emptyCueSet());
    setStructure(null);
    setProgress(null);
    setError(null);
    if (!trackId) return;
    void reload(trackId);
    const onProgress = (p: CueAnalysisProgress) => {
      if (p.trackId !== trackId) return;
      setProgress(p.status === 'done' ? null : p);
      if (p.status === 'error') setError(p.error ?? 'Analysis failed');
    };
    const onUpdated = (u: { trackId: string }) => { if (u.trackId === trackId) void reload(trackId); };
    ipc().on?.('cues:progress', onProgress);
    ipc().on?.('cues:updated', onUpdated);
    return () => {
      ipc().off?.('cues:progress', onProgress);
      ipc().off?.('cues:updated', onUpdated);
    };
  }, [trackId, reload]);

  // The engine needs the beat grid (quantised jumps, SYNC) and INTRO/OUTRO (auto-mix).
  useEffect(() => {
    const engine = getAudioEngine();
    engine.setBeatGrid(deck, structure ? { bpm: structure.bpm, beats_ms: structure.beats_ms, downbeats_ms: structure.downbeats_ms } : null);
  }, [deck, structure]);
  useEffect(() => {
    getAudioEngine().setTransitionPoints(deck, { introMs: cues[0]?.position_ms ?? null, outroMs: cues[7]?.position_ms ?? null, beatMs: cues[1]?.position_ms ?? null });
  }, [deck, cues, structure]);

  /**
   * Jump to a set cue on the next beat (next bar when synced), or create one at
   * the playhead, beat-snapped. `free` (Alt): jump immediately / place exactly.
   */
  const trigger = useCallback(async (slot: number, opts: { free?: boolean } = {}) => {
    const engine = getAudioEngine();
    if (!trackId || engine.getDeck(deck).load_status !== 'ready') return;
    const cue = cues[slot];
    if (cue) {
      await engine.jumpTo(deck, cue.position_ms, { quantize: opts.free ? 'off' : 'auto' });
      return;
    }
    const pos = quantizeCue(engine.getPositionMs(deck), structure, opts.free);
    apply(trackId, await ipc().invoke('cues:set', { trackId, slot, positionMs: pos }));
  }, [deck, trackId, cues, structure, apply]);

  /** Moves a cue (e.g. waveform drag). Beat-snapped unless `free`. */
  const move = useCallback(async (slot: number, positionMs: number, opts: { free?: boolean } = {}) => {
    if (!trackId) return;
    const pos = quantizeCue(positionMs, structure, opts.free);
    apply(trackId, await ipc().invoke('cues:set', { trackId, slot, positionMs: pos, label: cues[slot]?.label }));
  }, [trackId, structure, cues, apply]);

  const remove = useCallback(async (slot: number) => {
    if (!trackId) return;
    apply(trackId, await ipc().invoke('cues:delete', { trackId, slot }));
  }, [trackId, apply]);

  const analyze = useCallback(async (resetUserCues = false) => {
    if (!trackId) return;
    setError(null);
    setProgress({ trackId, status: 'running', stage: 'queued', percent: 0 });
    try { await ipc().invoke('cues:analyze', { trackId, resetUserCues }); }
    catch (e: any) { setProgress(null); setError(e?.message ?? String(e)); }
  }, [trackId]);

  return { trackId, cues, structure, progress, error, trigger, move, remove, analyze, labels: HOT_CUE_LABELS };
}
