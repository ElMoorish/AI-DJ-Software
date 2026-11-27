# Beat / structure analysis and AI hot cues (stage 2)

## Pipeline

```
library track ──► ML sidecar POST /structure (background job, one at a time)
                   1. load full track, 22.05 kHz mono
                   2. beats + downbeats: Beat This! (GPU → CPU) or librosa fallback
                   3. bar grid → bar features → self-similarity → Foote novelty → sections
                 ◄── GET /structure/{job} : stage + percent, then the result
main process ──► track_structure table, then generateHotCues() → hot_cues table (AI slots only)
renderer     ──► 8 pads per deck, progress bar, waveform markers; jumps go through the audio engine
```

| Piece | File |
|---|---|
| Sidecar analysis, VRAM guards, job queue | `ml-sidecar/structure.py`; endpoints in `ml-sidecar/main.py` |
| Cue generation and quantisation (pure, shared) | `src/audio/cues.ts` |
| Storage (user cues are never overwritten) | `src-electron/database/hotcues.ts`, tables in `schema.ts` |
| Job polling, progress events, cue generation | `src-electron/database/structureAnalysis.ts` |
| IPC | `cues:get`, `cues:set`, `cues:delete`, `cues:analyze`, `models:structure-status`; events `cues:progress`, `cues:updated` |
| Pads hook, pad UI, Settings card | `src/audio/useHotCues.ts`, `MixerBar.tsx`, `SettingsView.tsx` |

## Beats and tempo

- **Beat This!** (CPJKU, `final0` checkpoint). It's installed with
  `pip install --no-deps https://github.com/CPJKU/beat_this/archive/main.zip`, and the
  77 MB checkpoint downloads on first use. On a GPU it runs in fp16 and takes about 0.5 s
  for a 90-second track (RTX 4060).
- **Grid smoothing.** Beat This! reports beats on a 20 ms frame grid. A local
  least-squares fit over ±8 beats brings the error under 3 ms on steady passages, and
  beats near tempo changes or gaps are left alone. Without it, 128 BPM bars measured
  1880/1860 ms; with it they measure 1874–1875.3 ms (true value 1875).
- **Downbeats** are regularised to a 4/4 bar grid at the phase most detected downbeats
  agree with.
- **Tempo** comes from a least-squares fit in which each gap is rounded to a whole number
  of beats on its own. This handles missed beats and frame-quantised beats.
- **Fallback:** librosa. Tempo comes from the onset autocorrelation with a harmonic comb,
  then beat tracking, then each beat is moved to its onset peak with sub-frame precision.
  The previous code read 120 BPM as 117.5 because of the 23 ms frame grid; this fallback
  reads 85, 92.5, 120, 128 and 140 BPM to within 1 BPM. It has the usual octave
  ambiguity (174 can come out as 87), which Beat This! doesn't have.

## Sections

The track is cut into bars, and each bar gets MFCC, chroma and RMS features (or MERT
embeddings when enabled). The engine computes the cosine self-similarity between bars,
runs a Gaussian checkerboard novelty kernel of 8 bars, and picks peaks: at least 4 bars
apart, snapped to 4-bar phrases. Repeated sections share a cluster id. A track with no
structural change, such as a click track, comes out as a single section.

**MERT-v1-330M** is opt-in with `AIDJ_ENABLE_MERT=1`. It loads only from the local
Hugging Face cache, and is never downloaded automatically, because its licence is
CC BY-NC 4.0 (non-commercial) and it needs `trust_remote_code`. I couldn't find a public
model called "MusicSectionDetection", so MERT is used only as a feature extractor for the
same segmentation.

## VRAM safety

- Before any GPU work, the sidecar reads `torch.cuda.mem_get_info()`. Beat This! needs
  1712 MiB free, and MERT needs 3112 MiB (the budget plus a 512 MiB margin). Below that,
  the model runs on the CPU, and Settings shows the reason.
- A CUDA out-of-memory error drops the GPU model, clears the CUDA cache and retries on
  the CPU (covered by a test).
- GPU inference is serialised with a lock, and only one structure job runs at a time
  regardless of the analysis queue's concurrency. MERT processes audio in 10-second
  chunks to bound activation memory.
- `AIDJ_FORCE_CPU=1` forces the CPU, and `AIDJ_DISABLE_BEAT_THIS=1` forces the librosa
  fallback.

## The 8 hot cues

Each pad has a fixed slot: `INTRO`, `BEAT`, `CORO 1`, `CORO 2`, `CORO 3`, `BREAK`,
`RE-BEAT`, `OUTRO`. Every AI cue is snapped to a downbeat.

| Pad | Rule |
|---|---|
| INTRO | First bar line |
| BEAT | First section after the intro whose energy clearly rises |
| CORO 1–3 | Up to three loud sections (chorus or drop); repeated sections are preferred |
| BREAK | Quietest section after CORO 1, before the last section |
| RE-BEAT | The section after BREAK, if it's louder (it may share a CORO's downbeat) |
| OUTRO | Last section if it gets quieter, else 16 bars before the end |

If a label isn't supported by the track (for example a third chorus), its pad stays
empty. Tracks without detectable sections get pads on a phrase grid instead
(`basis: 'phrase-grid'`), which are shown dimmed.

Using the pads:

- **Click** a set pad to jump there and play.
- **Click an empty pad** to set a cue at the playhead, snapped to the beat. **Alt+click**
  sets it at the exact position.
- **Shift+click** or **right-click** deletes a cue.
- Manual cues are stored as `source='user'` and analysis never overwrites them.
  **Shift+click the AI button** to re-analyse and reset every pad.

## Verification

Automated:

- `python -m pytest ml-sidecar/tests` (21 tests): device choice from free VRAM, out-of-memory
  retry on the CPU, the status report, tempo with missed or quantised beats, librosa tempo
  for 85–140 BPM and downbeat phase for 4 offsets, grid smoothing (under 3 ms, and tempo
  changes and gaps left alone), downbeat regularisation, phrase snapping, the synthetic
  intro/loud/soft/loud/soft layout found within 1 bar with repeats clustered, end-to-end
  progress ordering, and job error reporting.
- `npx vitest run` (`tests/audio/cues.test.ts`): quantisation, Alt free placement, the bar
  grid, EDM and pop layouts mapped to the right pads, every cue on a downbeat in its fixed
  slot, the loud-ending OUTRO, the phrase-grid fallback, very short clips, and the
  user-over-AI merge.

Run in the app (Electron, RTX 4060, 2026-11-27):

- [x] On startup, the queue analysed both library tracks with Beat This! on CUDA, giving
  120.00 and 128.00 BPM
- [x] Shift+click on AI showed live stages (queued → loading → beats → structure → saving
  → done), and the progress bar appeared in the deck
- [x] Downbeat spacing at 128 BPM was 1874.1–1875.3 ms
- [x] The CORO 1 pad jumped to its cue and started playback
- [x] Right-click deleted OUTRO; clicking at 33.3 s created a user cue snapped to beat 71
- [x] The Settings card showed the GPU name, free VRAM, Beat This! on GPU with the cached
  checkpoint, and MERT off (spectral) with its licence
- [x] Library BPM updated from Beat This!
- [ ] A real track with vocals, drops and breaks: check that the pad placement feels right
  by ear
