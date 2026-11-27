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

Measured in the running app (Electron 30, dev build, 48 kHz output, 75 ms output
latency), driven over the DevTools protocol on 2026-11-27 with two generated
120/128 BPM click tracks:

- [x] Library right-click → Load to Deck A → Play → LOOP → waveform click-to-seek all work through the real UI
- [x] 300 seeks while playing: median 0.0 ms, p99 0.1 ms, max **0.2 ms**
- [x] Reloading the same track on deck B: no extra decode (cache misses unchanged, reload took 2.3 ms)
- [x] Audio clock vs wall clock over 2 s: 0.6 ms apart, never stepped backwards
- [x] 500 ms loop: boundaries frame-aligned at 48 kHz, playhead never passed the loop end
- [x] Rate nudge and loop changes: playhead jump ≤ 0.1 ms (was about 80 ms before the fix in the next section)
- [x] 60.5 fps while playing; worst frame gap 18.7 ms
- [x] The peak meter shows the real signal (−9.3 dBFS on the test track)
- [x] The track stops at its natural end at 90000 ms
- [x] The deck controls fit when the panel is narrow (DevTools docked): compact mode under 440 px

Still needs a listener (can't be measured over the debugging protocol):

- [ ] Leave LOOP on a drum loop for 30 s: no click at the wrap point
- [ ] Sweep the EQ knobs, channel fader and crossfader quickly: no zipper noise or clicks
- [ ] Hold nudge +/−: the tempo audibly shifts and recovers

### Fixed during app testing

- **Playhead jumped on nudge.** The display shows what is audible, which is one output
  latency (about 75 ms) behind the scheduled audio. A rate or loop change re-anchors at the
  scheduled time, so the playhead jumped ahead and then froze. The engine now keeps the
  previous segment until the audible clock reaches the new anchor. A beat loop now also
  starts at the audible position.
- **Deck controls overflowed** in narrow windows. Decks now switch to 32 px knobs and show
  the knob values as tooltips.
