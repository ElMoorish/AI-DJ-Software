# Mix generation (Playlists → New Mix → Render Mix)

How the app builds and renders a mix on its own, and how that was verified.

## 1. Analysis (per track, Library → Analyze)

| Data | Where | Notes |
|---|---|---|
| Beat grid, tempo | `ml-sidecar/structure.py` | Beat This!, constant-tempo fit, then `lock_kick_grid`: tempo from the sharpest kick fold (±3 BPM), grid line on the kick **attack**. Double time above 185 BPM is folded. Syncopated kicks (drum & bass) keep the tracker's phase on the kick's tempo (`tracker-phase`). |
| Grid quality | `track_structure.backend_json.grid` | `lock` (`kick` / `tracker-phase` / none), `agreement`, `sharpness`, `regular`, `folded`. |
| Hot cues | `src/audio/cues.ts` | INTRO, BEAT, …, OUTRO from the sections. BEAT = where the kick and bass are fully in (`track_mixability.bass_in_ms`: first bar whose low band is within 4 dB of the body and stays there; a beat that then drops out for 16+ bars in the first half is a cold open, and the main beat after it counts), moved onto a section start up to a bar away; none when the beat is in from the start. Library check against an independent band-pass measurement: 90 % within 2 bars (the old section rule: 48 %, a third of them 8+ bars late). |
| Energy 0–1 | `ml-sidecar/features.py` `perceived_energy` | Loudness of the body, onset density, brightness (the old `RMS × 20` saturated at 1.0). |
| Genre | `src-electron/database/folderGenre.ts` | The classifier models are not shipped: the genre folder's name is used (backfilled at start-up). |
| Embedding | `embeddings` table | Spectral fallback (CLAP model not shipped); stored in SQLite, Qdrant optional. |
| Mixability | `src-electron/audio/mixability.ts`, `track_mixability` | Dropouts (≥ 0.4 s under −45 dBFS), silent/quiet share, bass ratio. Excludes acapellas, packs, tracks with long silences. Measured after each analysis and in the background at start-up (~0.3 s/track); the AI cues are then placed again with the measured bass-in bar. |
| Usable end | `track_mixability.audible_end_ms` | Last 0.5 s within 6 dB of the body: the file's own fade-out comes after it (52 % of the library fades for more than 5 s). A transition out must be over before it. |

The library's tempo column is the beat grid's tempo (`audio_features.bpm` is synced to it).

## 2. Set building (`src-electron/playlist/setBuilder.ts`)

1. Genre filter (exact folder genre when available).
2. Leave out unmixable files, tracks under 2 min, excluded ids.
3. Tempo window ±5 % around the tempo most good tracks share (half/double time counted), or the requested BPM range narrowed to ±5 %.
4. Grid tiers: **2** = kick lock with agreement ≥ 0.85 and sharpness ≥ 1.9; **1** = weaker lock, tracker-phase, regular grid, not rated; **0** = tracker beats only. Tier 1 joins to leave room to choose (1.5× the length), tier 0 only if the rest cannot fill the mix. Tracks whose main part (BEAT → OUTRO) is under 48 bars join only when the others leave too little room to choose (they would be heard for well under a minute).
5. Path search: grow from many starts (best tracks + best of each key), then replace / move / drop. Score = Camelot compatibility (a clash costs −0.6) − tempo steps + similarity + energy-arc fit + grid confidence (weighted above a key match). Never the same song twice (title tokens or near-identical audio).
6. Length measured with the renderer's own plan (`planMix`), so the request is met.
7. Notes explain what was left out or could not be done.

## 3. Rendering (`src-electron/audio/render.ts`, `mixPlan.ts`)

- One master tempo (median); Rubber Band stretch, key kept (measured ±2.4 ms on kicks at ±4 %).
- Grids rendered exactly as analysed when kick-locked; other tracks get a tempo check only.
- Mix points on bar lines; transitions 4–32 bars, over before the outgoing track's own fade-out; the incoming BEAT cue lands as the transition ends; bass handed over on that drop. A drop-aligned blend ends on the outgoing OUTRO downbeat (its last full phrase carries the incoming intro) when the outgoing still plays 32+ bars after its own drop; otherwise it starts there.
- Loudness matched; first track's lead-in silence skipped; 4× oversampled limiter at −1.5 dB.
- A `.cue` sheet next to the file, indexed where each track takes over.

### Vocals in transitions (`audio/vocals.ts`, `ml-sidecar/vocals.py`)

Two lead vocals on top of each other are the most audible mistake in a blend, so every transition keeps them apart. Render → **Vocals in transitions**:

| Mode | What it does |
|---|---|
| **Auto** (default) | Overlap moved onto instrumental bars, then the best technique for what is left |
| Vocal swap | Always hand the vocal over on the swap (stems, else the mid EQ); never echo |
| EQ only | Mid-band hand-over only, no stems used |
| Echo out | The outgoing track echoes out wherever the vocals would clash |
| Off | The previous behaviour: bass swap only |

1. **Vocal map** per track: Demucs (`htdemucs`, GPU when there is room) separates the track once; per 100 ms frame the vocal stem's level against the mix. A frame is sung when the vocal is within 15 dB of the mix and above −42 dBFS; a bar is sung when a quarter of it is. Cached in `track_vocals`, with the **instrumental stem** (mix − vocals, 16-bit FLAC, same timeline as the file) in `userData/stems/instrumental`. Made on the first render that needs it; without the sidecar or Demucs the render goes on with the EQ hand-over.
2. **Placement**: when the planned overlap has bars where both tracks sing, the mix-out moves by whole 8-bar phrases (up to 32 earlier / 16 later) and the blend may shorten to 8 or 4 bars, whichever leaves the fewest such bars for the least change. Skipped when both tracks have stems (the swap removes the clash anyway).
3. **Hand-over**, on the bass-swap bar line (the drop when drop-aligned), over the half beat before it:
   - **Stem swap**: the outgoing track turns into its instrumental, the incoming one plays its instrumental until then. Drums and music blend as before; the voices never overlap (synthetic test through Rubber Band, `tests/audio/vocalsRender.test.ts`: each voice ≥ 47 dB down on the other side of the swap).
   - **Mid swap** (a side without a stem): its vocal band, 160 Hz–3.5 kHz, is cut by 24 dB (12 dB when a vocal map is missing), with Linkwitz–Riley band splits (≈ 29 dB separation in the same test).
   - **Echo out** (auto, without stems, when the clash fills half the blend or more): the outgoing track leaves two bars before the drop (or at the swap) on a one-beat echo of its mids and highs (feedback 0.55, high-passed at 300 Hz), which rings out under the incoming intro.
4. The render report lists, per transition, the technique, the clashing bars before/after placement, the move and the stems used; the Render dialog sums it up.

Live Auto Mix applies the same mid hand-over on the swap bar line (a −12 dB, 1.1 kHz peaking dip, Q 0.6; `startAutoMix(..., { vocalSwap: false })` turns it off).

## 4. Live Auto Mix (decks, `src/audio/webAudioEngine.ts`, `sync.ts` `planTransition`)

Same rules as the renderer, scheduled on the audio clock:

- Starts on the outgoing OUTRO downbeat (or the next 8-bar phrase); when the track's usable end leaves too little room, the start moves back by 8-bar phrases while still ahead of the playhead.
- Drop-aligned blends end on the OUTRO downbeat instead of starting there, when 32+ bars are still ahead (as the renderer).
- Drop-aligned when the incoming track has a BEAT cue with 8+ bars of intro: it enters so the BEAT cue lands as the blend ends; bass handed over during the last beat, outgoing level whole until its last bar. Otherwise it enters at INTRO with the bass swap half way.
- Levels: incoming up over the first ¾ (`blendGains`); tempo-matched with the PI phase lock.
- Auto gain on every deck (`src/audio/autoGain.ts`): the renderer's loudness target, ±9 dB.

Live recordings (master output, frame-stamped AudioWorklet): phase-lock error 0 ms, the kick at the same offset before/during/after the blend, loudness dips 1.1–1.9 LU (a pre-drop break in one track aside).

## 5. Verification (file only: MP3 + `.cue`)

Kick-attack position per track (solo parts) against one master grid, dropouts, short-term loudness around each track change, true peak. Four 30-minute "Build Up" mixes generated and rendered from the UI:

| Mix | Tracks | Length | Kick spread / worst neighbour | Gaps | Worst dip | True peak |
|---|---|---|---|---|---|---|
| House | 11 | 28.7 min | 5 / 5 ms | none | 3.4 LU | −1.0 dBFS |
| Techno | 12 | 21.3 min | 3 / 3 ms | none | 4.2 LU | −0.4 dBFS |
| Afrobeats | 11 | 31.0 min | 19 / 13 ms | none | 5.3 LU | −0.7 dBFS |
| Brazilian funk | 12 | 32.1 min | on one grid at 130 BPM ¹ | none | 4.7 LU | −0.6 dBFS |
| Techno, generated anew | 12 | 31.4 min | 8 / 6 ms | none | 12.0 LU ² | −0.8 dBFS |
| Afrobeats, generated anew | 11 | 32.3 min | on one grid ¹ | none | 6.5 LU | −0.9 dBFS |

The first four are the earlier playlists re-rendered with the new BEAT cues (built before them, so some came out shorter than 30 min); the last two were generated and rendered from the UI with every rule in place, and every track is heard for 106 s or more.
¹ The file check folds at half tempo and reads syncopated off-beat kicks as ±½ beat; 10 s windows at the real tempo keep every strongly locked window within ±35 ms.
² A 3 s silence the track itself has before its drop (Dreamers, 3:03), 20 s before the blend.

Remaining dips come from breaks inside the tracks themselves (e.g. a pre-drop pause).

## FFmpeg

Rendering and mixability run on FFmpeg with Rubber Band; see `docs/LIBRARY_TAGS_EXPORT.md` §3 for how it is found, bundled and checked.

## Test automation

`AIDJ_AUTOMATION_EXPORT_DIR=<absolute dir>` makes exports write straight to that folder instead of opening the save dialog. Only for automated end-to-end tests; unset in normal use.
