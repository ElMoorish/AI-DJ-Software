# Audio engine (stage 1)

Playback runs in the renderer on the Web Audio API (`src/audio/`). The Electron
main process only supplies track metadata and file bytes over IPC; it takes no
part in transport timing.

| Module | Role |
|---|---|
| `src/audio/webAudioEngine.ts` | Two-deck engine: graph, transport, loops, EQ/volume/crossfader, peak meter |
| `src/audio/pcmCache.ts` | Decoded-PCM cache (512 MiB LRU by default), shared in-flight decodes |
| `src/audio/lruCache.ts` | Generic cost-bounded LRU |
| `src/audio/transport.ts` | Pure clock math: anchor + `AudioContext` time → position, loop folding, frame snapping |
| `src/audio/params.ts` | dB/gain maps, crossfade curves, `setTargetAtTime` smoothing constants |
| `src/audio/useAudioEngine.ts` | React hooks: deck state via `useSyncExternalStore`, per-frame playhead reads |
| `src-electron/main.ts` → `audio:read-track` | Returns a library track's bytes (the path comes from the DB, never from the renderer) |

## Signal graph (per deck)

```
BufferSource → declick gain → low shelf 250 Hz → mid bell 1 kHz → high shelf 4 kHz
  → channel fader → crossfader gain → master → analyser → destination
```

## Design notes

- **Clock.** The playhead is `anchor.position + (t − anchor.contextTime) × rate`, where
  `t` is the audible context time: `getOutputTimestamp()` interpolated with
  `performance.now()`, capped at `currentTime`. Nothing is integrated from timers, so it
  cannot drift and never needs re-seeking. The context uses `latencyHint: 'playback'`.
- **Seek.** A seek creates a new `AudioBufferSourceNode` on the already-decoded buffer and
  crossfades over 4 ms from the old one. There's no disk access and no decoding, just a few
  node allocations.
- **Loops.** The engine uses the source node's native `loop`, `loopStart` and `loopEnd`.
  The audio thread applies them to the exact sample, and the engine snaps both boundaries
  to whole sample frames. A loop set behind the playhead jumps into it.
- **Smoothing.** Every continuous control is moved with `cancelScheduledValues` →
  `setValueAtTime(current)` → `setTargetAtTime`. The time constants are EQ 12 ms,
  volume 8 ms, crossfader 6 ms, master 10 ms and rate 20 ms.
- **Why no native C++ add-on.** A main-process N-API module cannot reach the renderer's
  audio output, and Web Audio already loops sample-accurately. Custom DSP that needs more
  (time-stretching, key lock) belongs in an `AudioWorkletProcessor`, which runs on the audio
  thread with no build toolchain.
- **Rate smoothing error.** Gliding `playbackRate` over τ = 20 ms while the position model
  switches rate instantly leaves a constant offset of Δrate × τ. For a 1.5 % nudge that is
  about 0.3 ms, below one audio callback.

## Verification checklist

Automated (`npx vitest run tests/audio`, using a fake `AudioContext`):

- [x] Position follows `AudioContext.currentTime` and holds while paused
- [x] Seek while playing starts the new source at the exact offset, with 4 ms fade-out and fade-in ramps
- [x] 1,000 consecutive seeks: each call under 5 ms, no re-decode, old sources released
- [x] Loop boundaries are frame-aligned; the playhead wraps exactly at `loopEnd` over 50+ laps
- [x] A loop set behind the playhead jumps in; exiting a loop continues from the folded position
- [x] EQ, volume and crossfader changes use `setTargetAtTime` and never step-assign the value
- [x] A rate change keeps the playhead continuous
- [x] The PCM cache decodes once, shares concurrent decodes, is bounded by bytes and doesn't cache failures
- [x] A stale load is superseded; load errors are shown on the deck

Manual, in the running app (`npm run electron:dev`, DevTools console):

- [ ] Load a track and play it: audio is audible and the playhead moves smoothly at 60 fps
- [ ] Click the waveform repeatedly while playing, then check `__aidjAudio.lastSeekLatencyMs`: should be < 5
- [ ] Reload the same track on deck B: `__aidjAudio.getCacheStats().misses` doesn't increase
- [ ] Turn on LOOP on a drum loop and listen for 30 s: no click at the wrap point, no drift
- [ ] Sweep the EQ knobs, channel fader and crossfader quickly: no zipper noise or clicks
- [ ] Hold nudge +/−: the tempo shifts and the playhead stays continuous after release
- [ ] DevTools → Performance: the playhead doesn't re-render `MixerBar` (only canvases and text nodes update)
