# Mix generation (Playlists → New Mix → Render Mix)

How the app builds and renders a mix on its own, and how that was verified.

## 1. Analysis (per track, Library → Analyze)

| Data | Where | Notes |
|---|---|---|
| Beat grid, tempo | `ml-sidecar/structure.py` | Beat This!, constant-tempo fit, then `lock_kick_grid`: tempo from the sharpest kick fold (±3 BPM), grid line on the kick **attack**. Double time above 185 BPM is folded. Syncopated kicks (drum & bass) keep the tracker's phase on the kick's tempo (`tracker-phase`). |
| Grid quality | `track_structure.backend_json.grid` | `lock` (`kick` / `tracker-phase` / none), `agreement`, `sharpness`, `regular`, `folded`. |
| Hot cues | `src/audio/cues.ts` | INTRO, BEAT, …, OUTRO from the sections. |
| Energy 0–1 | `ml-sidecar/features.py` `perceived_energy` | Loudness of the body, onset density, brightness (the old `RMS × 20` saturated at 1.0). |
| Genre | `src-electron/database/folderGenre.ts` | The classifier models are not shipped: the genre folder's name is used (backfilled at start-up). |
| Embedding | `embeddings` table | Spectral fallback (CLAP model not shipped); stored in SQLite, Qdrant optional. |
| Mixability | `src-electron/audio/mixability.ts`, `track_mixability` | Dropouts (≥ 0.4 s under −45 dBFS), silent/quiet share, bass ratio. Excludes acapellas, packs, tracks with long silences. Measured after each analysis and in the background at start-up (~0.3 s/track). |

The library's tempo column is the beat grid's tempo (`audio_features.bpm` is synced to it).

## 2. Set building (`src-electron/playlist/setBuilder.ts`)

1. Genre filter (exact folder genre when available).
2. Leave out unmixable files, tracks under 2 min, excluded ids.
3. Tempo window ±5 % around the tempo most good tracks share (half/double time counted), or the requested BPM range narrowed to ±5 %.
4. Grid tiers: **2** = kick lock with agreement ≥ 0.85 and sharpness ≥ 1.9; **1** = weaker lock, tracker-phase, regular grid, not rated; **0** = tracker beats only. Tier 1 joins to leave room to choose (1.5× the length), tier 0 only if the rest cannot fill the mix.
5. Path search: grow from many starts (best tracks + best of each key), then replace / move / drop. Score = Camelot compatibility (a clash costs −0.6) − tempo steps + similarity + energy-arc fit + grid confidence (weighted above a key match). Never the same song twice (title tokens or near-identical audio).
6. Length measured with the renderer's own plan (`planMix`), so the request is met.
7. Notes explain what was left out or could not be done.

## 3. Rendering (`src-electron/audio/render.ts`, `mixPlan.ts`)

- One master tempo (median); Rubber Band stretch, key kept (measured ±2.4 ms on kicks at ±4 %).
- Grids rendered exactly as analysed when kick-locked; other tracks get a tempo check only.
- Mix points on bar lines; transitions 4–32 bars; the incoming BEAT cue lands as the transition ends; bass handed over on that drop.
- Loudness matched; first track's lead-in silence skipped; 4× oversampled limiter at −1.5 dB.
- A `.cue` sheet next to the file, indexed where each track takes over.

## 4. Verification (file only: MP3 + `.cue`)

Kick-attack position per track (solo parts) against one master grid, dropouts, short-term loudness around each track change, true peak. Four 30-minute "Build Up" mixes generated and rendered from the UI:

| Mix | Tracks | Kick spread / worst neighbour | Gaps | Worst dip | True peak |
|---|---|---|---|---|---|
| House | 11 | 7 / 4 ms | none | 5.5 LU | −0.8 dBFS |
| Techno | 11 | 5 / 5 ms | none | 3.7 LU | −0.7 dBFS |
| Afrobeats | 11 | 19 / 13 ms | none | 4.0 LU | −0.7 dBFS |
| Brazilian funk | 12 | 6 / 4 ms | none | 7.6 LU | −0.6 dBFS |

Remaining dips come from breaks inside the tracks themselves (e.g. a pre-drop pause).

## Test automation

`AIDJ_AUTOMATION_EXPORT_DIR=<absolute dir>` makes exports write straight to that folder instead of opening the save dialog. Only for automated end-to-end tests; unset in normal use.
