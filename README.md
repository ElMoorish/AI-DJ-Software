<div align="center">

<img src="./assets/logo.png" alt="AI DJ logo" width="140" />

# AI DJ

**A desktop DJ app that analyses your music library, builds sets, and renders finished DJ mixes on your own computer.**

[![Latest release](https://img.shields.io/github/v/release/ElMoorish/AI-DJ-Software?style=flat-square&color=6c63ff)](https://github.com/ElMoorish/AI-DJ-Software/releases/latest)
[![Release build](https://img.shields.io/github/actions/workflow/status/ElMoorish/AI-DJ-Software/build.yml?style=flat-square&label=build)](https://github.com/ElMoorish/AI-DJ-Software/actions/workflows/build.yml)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011%20x64%20%C2%B7%20macOS%20Apple%20Silicon-0078d4?style=flat-square)](#-download)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square)](./LICENSE)

[Download](#-download) · [Features](#-features) · [How a mix is made](#-how-a-mix-is-made) · [Results](#-measured-results) · [Build from source](#-build-from-source) · [Docs](#-documentation)

<br />

<img src="./assets/library_screenshot.png" alt="AI DJ: library, two decks and mixer" width="100%" />

</div>

---

## Overview

AI DJ reads the beat grid, key, energy and structure of every track in your library, places hot cues where a DJ would mix, and then puts tracks together into a set that flows. You can play that set live on two decks with Auto Mix, or render it to a single WAV, MP3 or FLAC file with a cue sheet.

Everything runs locally. Analysis, vocal separation and rendering happen on your machine, and no audio is uploaded anywhere.

## 📥 Download

Get **`AI DJ Setup <version>.exe`** from the [latest release](https://github.com/ElMoorish/AI-DJ-Software/releases/latest) and run it.

| | |
|---|---|
| **System** | Windows 10 or 11, 64-bit |
| **Included** | The app, the Python analysis engine, FFmpeg with Rubber Band, and the Demucs vocal model. Nothing else to install. |
| **GPU** | Not required. The release uses the CPU build of PyTorch. |

> **Windows SmartScreen:** the installer is not code-signed yet, so Windows may show "Windows protected your PC". Click **More info → Run anyway**.

### macOS (Apple Silicon)

Get **`AI DJ-<version>-arm64.dmg`** from the same release, open it and drag **AI DJ** to Applications.

| | |
|---|---|
| **System** | A Mac with Apple Silicon (M1 or later), macOS 14 or later |
| **Included** | The same as on Windows: the app, the Python analysis engine, FFmpeg with Rubber Band, and the Demucs vocal model |
| **GPU** | The Apple GPU (Metal) is used automatically for beat tracking and vocal separation. Settings shows which device each model runs on. |

> **Gatekeeper:** the app is not signed with an Apple Developer ID or notarized yet, so macOS refuses to open a downloaded copy at first. Open it once, then go to **System Settings → Privacy & Security** and click **Open Anyway**. In Terminal the same is `xattr -dr com.apple.quarantine "/Applications/AI DJ.app"`.
>
> **Keychain:** after you replace the app with a newer unsigned build, macOS asks once whether AI DJ may use its own keychain entry (`AI-DJ`). Choose **Always Allow**; the app window opens after you answer.

## ✨ Features

### Library analysis
- **Beat grid and tempo** with [Beat This!](https://github.com/CPJKU/beat_this), locked onto the kick attack, with half/double-time folding.
- **Key** in Camelot notation, **perceived energy** (0–1), and **song structure** (intro, drop, breakdown, outro).
- **Eight automatic hot cues** per track, including the bar where the kick and bass are fully in.
- **Mixability check** that flags acapellas, sample packs, long silences and dropouts, and finds where a track's own fade-out starts.
- **Genre** taken from your folder names, with smart folders and filters by genre, BPM range and energy.

### Set building
- Builds a set of the length you ask for from a genre and BPM range.
- Scores every path on **harmonic compatibility (Camelot wheel)**, tempo steps, similarity, the **energy arc** you pick, and beat-grid confidence.
- Never repeats a song, and explains which tracks it left out and why.

### Mix rendering
- One master tempo, time-stretched with **Rubber Band** so the key stays the same.
- Transitions of 4 to 32 bars on phrase lines, with the incoming drop landing as the blend ends and a **bass swap** on that drop.
- **Vocal-safe transitions** (new in 1.0): two lead vocals never sing over each other. See below.
- Loudness matching, a 4× oversampled limiter at −1.5 dBFS, and a `.cue` sheet indexed at each track change.
- Output as **WAV** (16/24-bit), **MP3** (128–320 kbps) or **FLAC**.

### Live decks
- Two decks with 3-band EQ, crossfader, loops, quantised hot cues and **SYNC** with a phase-locked loop.
- **Auto Mix A→B** follows the same rules as the renderer, scheduled on the audio clock.
- Automatic gain on every deck to the renderer's loudness target.

### Export to other DJ software
- **Write Tags:** BPM, key, genre, mood and energy, plus the 8 hot cues as Serato Markers2 in MP3 files. Other tags and the audio are left untouched.
- **Playlists:** Rekordbox XML (beat grid, hot cues, key), extended M3U, and CSV.

## 🎤 Vocal-safe transitions

Clashing vocals are the most audible mistake in a blend. AI DJ separates each track once with **Demucs (htdemucs)**, maps where it is sung, and handles every transition the way a DJ would. Choose the mode in **Render → Vocals in transitions**:

| Mode | What happens |
|---|---|
| **Auto** (default) | Moves the overlap onto instrumental bars where possible, then picks the best technique for what is left |
| **Vocal swap** | The outgoing track turns into its instrumental at the swap, so the voices never overlap |
| **EQ only** | Cuts the vocal band (160 Hz–3.5 kHz) of one side at the swap, without stems |
| **Echo out** | The outgoing track leaves on a one-beat echo of its mids and highs |
| **Off** | Bass swap only |

In the test suite, the stem swap keeps each voice at least 47 dB down on the wrong side of the swap. The first render of a track takes longer while Demucs separates it, and the result is cached for later mixes.

## 🔄 How a mix is made

```
 Add a music folder ─▶ Analyze ─▶ New Mix ─▶ Render Mix
                        │           │           │
     beat grid, key, energy,   genre, length,  WAV/MP3/FLAC + .cue,
     structure, hot cues,      BPM range,      vocal-safe transitions,
     mixability, vocal map     energy arc      loudness-matched
```

1. **Library → Add Folder**, then **Analyze** the tracks.
2. **Playlists → New Mix**: pick a genre, length, BPM range and energy arc.
3. Play it live with **Auto Mix**, or **Render Mix** to export the finished mix.

## 📊 Measured results

Mixes generated and rendered from the app, checked from the output file alone: the kick of every track against one master grid, gaps, and true peak.

| Mix | Tracks | Length | Kick spread | Gaps | True peak |
|---|---|---|---|---|---|
| House | 11 | 28.7 min | 5 ms | none | −1.0 dBFS |
| Techno | 12 | 31.4 min | 8 ms | none | −0.8 dBFS |
| Afrobeats | 11 | 31.0 min | 19 ms | none | −0.7 dBFS |

Method and every run: [MIX_GENERATION.md § Verification](docs/MIX_GENERATION.md).

## 🛠️ Tech stack

| Layer | Technologies |
|---|---|
| Desktop app | Electron 30, React 18, TypeScript, Vite, Zustand, Tailwind CSS |
| Data | SQLite (better-sqlite3, WAL mode) |
| Analysis engine | Python 3.11, FastAPI, PyTorch (CUDA, or Metal on Apple Silicon), Demucs, Beat This!, librosa, ONNX Runtime, packaged with PyInstaller |
| Audio | Web Audio API (live decks); FFmpeg and Rubber Band (rendering, tags) |
| Release | electron-builder (NSIS installer on Windows, disk image on macOS), GitHub Actions |

## 🧑‍💻 Build from source

**Prerequisites:** Node.js 20, Python 3.11, and Git. A GPU speeds up analysis and Demucs but is optional: NVIDIA (CUDA) on Windows, the built-in Apple GPU (Metal) on an Apple Silicon Mac. The steps below are for Windows; for a Mac see [Building on macOS](#building-on-macos-apple-silicon).

```bash
git clone https://github.com/ElMoorish/AI-DJ-Software.git
cd AI-DJ-Software
npm ci --legacy-peer-deps
```

**Analysis engine** (Windows PowerShell, from the repository root). These are the packages the release is built with. For an NVIDIA GPU, install the CUDA build of PyTorch from [pytorch.org](https://pytorch.org/get-started/locally/) instead of the CPU line:

```powershell
python -m venv ml-sidecar\venv
ml-sidecar\venv\Scripts\activate
pip install torch==2.2.2 torchaudio==2.2.2 --index-url https://download.pytorch.org/whl/cpu
pip install -r ml-sidecar/requirements-release.txt
pip install --no-deps https://github.com/CPJKU/beat_this/archive/main.zip
$env:AIDJ_PYTHON = "$PWD\ml-sidecar\venv\Scripts\python.exe"   # the Python the app starts the engine with
```

**FFmpeg** needs a full build with Rubber Band and LAME. Fetch the build the release pins (checked by SHA-256):

```powershell
node scripts/fetch-ffmpeg.mjs --url https://github.com/GyanD/codexffmpeg/releases/download/7.1/ffmpeg-7.1-full_build.zip --sha256 FA074A46B7BB862E37AA27CCD0522D22A1FE90AEC3A950C8E0C0C8622E0A03D1
```

or use your own: put it on your `PATH`, set `AIDJ_FFMPEG`, or run `npm run ffmpeg:vendor -- --from <path to ffmpeg.exe>`.

**Run the app** (in the same terminal, so `AIDJ_PYTHON` is set):

```powershell
npm run electron:dev
```

### Building the Windows installer

```bash
npm run build:sidecar   # bundles the analysis engine and model weights with PyInstaller
npm run dist:win        # builds release/AI DJ Setup <version>.exe
```

Pushing a tag such as `v1.0.1` runs the [Release workflow](.github/workflows/build.yml), which builds the engine, runs the tests, and publishes the Windows installer and the macOS disk image to GitHub Releases.

### Building on macOS (Apple Silicon)

Prerequisites: Node.js 20, Python 3.11, Xcode's command line tools and [Homebrew](https://brew.sh).

```bash
git clone https://github.com/ElMoorish/AI-DJ-Software.git
cd AI-DJ-Software
npm ci --legacy-peer-deps
npx electron-builder install-app-deps        # builds the native modules for Electron

# Analysis engine. The PyPI PyTorch for macOS has the Metal (MPS) GPU backend built in.
python3.11 -m venv ml-sidecar/venv
source ml-sidecar/venv/bin/activate
pip install -r ml-sidecar/requirements-release.txt
pip install --no-deps https://github.com/CPJKU/beat_this/archive/main.zip

# FFmpeg with Rubber Band and LAME, built from the pinned source into vendor/ffmpeg/ (about 2 minutes).
brew install pkgconf rubberband lame mpg123
npm run ffmpeg:build:mac

npm run electron:dev
```

The app starts the engine with `ml-sidecar/venv/bin/python` when that venv exists (or set `AIDJ_PYTHON`). **Settings → Beat & Structure Analysis** shows the Apple GPU and which models run on it. Set `AIDJ_FORCE_CPU=1` to keep everything on the CPU.

To build the disk image, in the same terminal:

```bash
npm run build:sidecar   # bundles the analysis engine and model weights with PyInstaller
npm run dist:mac        # builds release/AI DJ-<version>-arm64.dmg
```

How the Apple GPU is used, and what was measured: [ANALYSIS_AND_CUES.md § Apple Silicon](docs/ANALYSIS_AND_CUES.md#apple-silicon-metal).

### Tests

```bash
npx vitest run tests/audio
python -m pytest ml-sidecar/tests -q     # the analysis engine (in its venv, with pytest installed)
```

### Optional: genre classifier models

The release names genres from your folder structure. The repository also contains a training pipeline for hierarchical genre classifiers based on the Audio Spectrogram Transformer (`ml-sidecar/train_specialist_ast.py` and related scripts). Pre-trained ONNX models are on Hugging Face at [Themoor/Ai-DJ-Mixer](https://huggingface.co/Themoor/Ai-DJ-Mixer):

```bash
hf download Themoor/Ai-DJ-Mixer --local-dir ml-sidecar/models
```

## 📚 Documentation

| Document | Covers |
|---|---|
| [ANALYSIS_AND_CUES.md](docs/ANALYSIS_AND_CUES.md) | Beat tracking, sections, the 8 hot cues, and how they were verified |
| [MIX_GENERATION.md](docs/MIX_GENERATION.md) | Set building, rendering, vocal-safe transitions, measured results |
| [SEAMLESS_MIXING.md](docs/SEAMLESS_MIXING.md) | SYNC, phase lock, quantised cues and Auto Mix |
| [AUDIO_ENGINE.md](docs/AUDIO_ENGINE.md) | The live Web Audio engine and its signal graph |
| [WAVEFORM_UI.md](docs/WAVEFORM_UI.md) | The high-resolution waveform view |
| [LIBRARY_TAGS_EXPORT.md](docs/LIBRARY_TAGS_EXPORT.md) | Tag writing, Rekordbox/M3U/CSV export, FFmpeg setup |

## 🙏 Acknowledgements

- [Demucs](https://github.com/facebookresearch/demucs) (Meta AI) for vocal separation
- [Beat This!](https://github.com/CPJKU/beat_this) (CPJKU) for beat and downbeat tracking
- [Rubber Band](https://breakfastquay.com/rubberband/) and [FFmpeg](https://ffmpeg.org/) for time-stretching and rendering
- [Mixxx](https://github.com/mixxxdj/mixxx) and [serato-tags](https://github.com/Holzhaus/serato-tags) for open documentation of DJ file formats

## 📄 License

Released under the [Apache License 2.0](./LICENSE).

<div align="center">
<sub>Built by <a href="https://www.moorish.dev">Moorish.dev</a></sub>
</div>
