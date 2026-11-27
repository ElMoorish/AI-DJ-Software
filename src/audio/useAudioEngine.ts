import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { DeckId, EngineDeckState, EngineMasterState, getAudioEngine } from './webAudioEngine';

/** Deck snapshot; re-renders only when deck state (not the playhead) changes. */
export function useDeckState(deck: DeckId): EngineDeckState {
  const engine = getAudioEngine();
  return useSyncExternalStore(engine.subscribe, () => engine.getDeck(deck));
}

/** Granular selector over one deck, e.g. `useDeckValue('A', s => s.eq_low)`. */
export function useDeckValue<T>(deck: DeckId, select: (s: EngineDeckState) => T): T {
  const engine = getAudioEngine();
  return useSyncExternalStore(engine.subscribe, () => select(engine.getDeck(deck)));
}

export function useMasterState(): EngineMasterState {
  const engine = getAudioEngine();
  return useSyncExternalStore(engine.subscribe, () => engine.getMaster());
}

/**
 * Runs `onFrame(positionMs)` every animation frame without React state.
 * Use for canvases and text nodes that update imperatively.
 */
export function useDeckFrame(deck: DeckId, onFrame: (positionMs: number) => void): void {
  const cb = useRef(onFrame);
  cb.current = onFrame;
  useEffect(() => {
    const engine = getAudioEngine();
    let raf = 0;
    const tick = () => {
      cb.current(engine.getPositionMs(deck));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [deck]);
}

/**
 * Playhead as React state, quantised to `stepMs` so consumers re-render at
 * most once per step (default ≈ 30 fps). Only the calling component updates.
 */
export function useDeckPositionMs(deck: DeckId, stepMs = 33): number {
  const [pos, setPos] = useState(0);
  const last = useRef(-1);
  useDeckFrame(deck, (ms) => {
    const q = Math.floor(ms / stepMs) * stepMs;
    if (q !== last.current) {
      last.current = q;
      setPos(ms);
    }
  });
  return pos;
}
