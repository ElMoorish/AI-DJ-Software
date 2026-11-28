# Waveform and UI responsiveness (stage 3)

## High-resolution waveform

- **Data** (`src/audio/waveformData.ts`): 16,000 bins per track, computed in one pass from
  the decoded PCM the audio engine already holds (`engine.getWaveform(deck)`, cached per
  track). Each bin stores the peak (outer transient envelope), the RMS (inner energy core)
  and a brightness value from the zero-crossing rate. A 3:30 stereo track takes under
  250 ms (test bound). The old main-process `waveform:get` returned a random placeholder;
  the decks no longer use it.
- **Rendering** (`src/components/Waveform/WaveformCanvas.tsx`):
  - The peak envelope is drawn translucent and the RMS core solid, coloured by brightness
    (warm = bass-heavy, blue = bright), with the unplayed part dimmed.
  - Beat ticks appear from 4 px apart, bar lines from 8 px apart, otherwise only phrase
    lines (every 4 bars, or every 16 when crowded), plus hot-cue markers and labels.
  - The grid is the engine's (constant-tempo when the track is steady), so ticks, cue
    snapping, quantise and SYNC all agree.
- **Tiles**: each zoom level is rendered once into 1,024 px offscreen tiles at device
  resolution (at most 48 cached). Each frame only blits the one or two visible tiles at a
  sub-pixel offset and draws the moving overlays. Zoom, pan, follow and drag state live in
  refs, so scrolling never re-renders React.

### Interaction

| Action | Effect |
|---|---|
| Mouse wheel | Zoom 1×–16×, keeping the point under the cursor fixed (keeping the playhead centred while following) |
| Drag on the waveform (zoomed) | Pan; the view stops following, then resumes after 4 s or when the playhead leaves the view |
| Click | Seek |
| Double-click | Back to 1×, following |
| Drag a hot-cue marker | Move it, snapped to the beat grid; hold **Alt** for a free position. Saved as your cue (`source: user`). |

## Layout

- **Mixer splitter** (`App.tsx`): drag the line above the mixer, double-click to reset.
  The height is clamped to 260 px – 75 % of the window and saved
  (`localStorage['aidj.mixerHeight']`). The deck waveforms take the extra height (up to
  420 px).
- **Library columns** (`LibraryTable.tsx`): Excel-style drag handles on the header edges,
  double-click to reset. Widths are saved (`localStorage['aidj.libraryColumns']`). The
  checkbox and action columns stay fixed.
- **Re-render discipline** (from stages 1–2, unchanged): memoised deck panels with
  granular engine selectors, the playhead and meters drawn imperatively per frame, and no
  SVG drop-shadows on controls.

## Measured in the app (Electron, 1440 × 900, 2026-11-28)

| Check | Result |
|---|---|
| Playing at 16× zoom, following the playhead, 3 s | **60.7 fps**, median frame 16.7 ms, p99 18.5 ms, **0 frames > 20 ms, 0 long tasks** |
| Drag the BREAK cue +25 px at 1× | Moved 8,707 ms (raw pixel distance 8,736 ms), **on a grid beat (0 ms off)**, saved as a user cue |
| Splitter +120 px | Mixer 291 → 411 px, saved; waveform 63 → 183 px; no panel overflow |
| Title column +60 px | 150 → 210 px, saved |

Tests: `tests/audio/waveform.test.ts` covers bin counts and peak/RMS values on known
signals, brightness separation, compute time, and the view maths (zoom anchored at the
cursor, clamping, panning, cue hit-testing, beat snapping, tile selection).
