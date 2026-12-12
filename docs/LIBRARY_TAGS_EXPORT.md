# Tags and exports (Library → Write Tags, Playlists → Export)

How the app's analysis reaches other DJ software, and how that was checked.

## 1. Write Tags (`src-electron/database/tagger.ts`, `id3.ts`, `serato.ts`)

| Format | What is written | How |
|---|---|---|
| MP3 | `TBPM` (grid tempo, rounded), `TKEY` (Camelot, e.g. `8A`), `TCON` (genre, when known), `TXXX:MOOD`, `COMM "AI DJ"` (`Energy:0.xx`), `GEOB "Serato Markers2"` (the 8 hot cues with names and colours) | Own ID3v2.3/2.4 editor: only these frames are replaced; every other frame (artwork, Serato BeatGrid/Overview, other apps' TXXX…) and the audio bytes are kept. Temp file, then rename. |
| FLAC, M4A, OGG, WAV, AIFF | BPM, INITIALKEY, GENRE, MOOD, COMMENT | FFmpeg `-codec copy` with `-metadata`. Hot cues are not embedded (Serato stores them differently per format); use the Rekordbox XML for those. |

Batch: select tracks in the Library → Write Tags. Each file reports how many cues went in.

**Serato DJ** reads the hot cues from `Serato Markers2` (layout from the reverse-engineered description in Holzhaus/serato-tags, as also used by Mixxx): `01 01` + base64 (line feed every 72 characters, no padding) + NUL padding to 470 bytes; payload `01 01`, `COLOR`, one `CUE` per pad (index, position in ms, RGB, name), `BPMLOCK`, terminator.

### Check (scratchpad copies only, never the originals)

Four MP3 copies were tagged from the app (`tracks:write-tags`) and read back with independent code: mutagen for the ID3 tag, and a Markers2 decoder written from the published layout, not the app's.

| Check | Result |
|---|---|
| ID3 tag parses (mutagen), v2.3 kept | 4 / 4 |
| `TBPM`, `TKEY` = the app's values | 4 / 4 |
| Markers2: GEOB `application/octet-stream`, Latin-1, 470 bytes, CUE layout bytes | 4 / 4 |
| Every hot cue: pad, position (ms), colour and name = the app's | 20 / 20 cues |
| Frames that were there before still there (incl. 7 foreign `TXXX`) | none lost |
| Decoded audio MD5 before = after | 4 / 4 |
| Written twice: no duplicate frames | yes |

Not checked: loading the files in Serato DJ itself (not installed here). MP3 decoders can disagree slightly on where the audio starts (encoder delay), so check one track's cues against its beat in Serato before tagging a whole library.

## 2. Playlist exports (`src-electron/playlist/exporter.ts`)

| Button | File | Contents |
|---|---|---|
| **RB** | Rekordbox XML | Track list with beat grid (`TEMPO`: first downbeat, BPM, 4/4), the 8 hot cues (`POSITION_MARK` Type 0, Num 0–7, pad colours), key, and the playlist. Rekordbox: *File → Import → rekordbox xml* (or the rekordbox xml view in Preferences → Advanced). |
| **M3U** | Extended M3U | Paths with `#EXTINF`; for Serato (drag into the crates panel), Traktor, VLC… Serato gets the hot cues from Write Tags. |
| **CSV** | Spreadsheet | Position, title, artist, duration, BPM, key, path. |

Rekordbox details:
- `Location`: `file://localhost/E:/…`, each path segment percent-encoded (spaces, `#`, `?`, non-ASCII), drive letter kept.
- `Tonality`: Rekordbox key names (`Am`, `F#m`, `Db`…), converted from Camelot, which Rekordbox does not parse.
- `TrackID`: 1-based and unique; the playlist refers to tracks by it (`KeyType="0"`).

The former "Serato XML" export was removed: Serato has no XML library import (crates are binary `.crate` files and cues live in the file tags), so that file could not be loaded by anything.

### Check

The four app-made playlists (House, Techno, Afrobeats, Brazilian funk; 46 tracks, 292 hot cues) were exported from the app and checked against the rekordbox xml format rules (element and attribute names, types and ranges, `Entries`/`Count` totals, playlist keys pointing at existing `TrackID`s, `Location` percent-encoded and resolving to the actual file, `Tonality` a key name Rekordbox parses). All four are valid. Not checked: importing into Rekordbox itself (not installed here).

## 3. FFmpeg (rendering, mixability, non-MP3 tags)

`src-electron/audio/ffmpeg.ts` picks the binary: `AIDJ_FFMPEG`, then the copy shipped with the app (`resources/ffmpeg/`), then `vendor/ffmpeg/<platform>-<arch>/` in the repo, then `ffmpeg` on PATH. It probes it once for the `rubberband` filter and the `libmp3lame` encoder. The Render dialog shows what is missing and keeps Start disabled; the renderer refuses before doing any work.

Shipping it: `npm run ffmpeg:vendor -- --from <ffmpeg>` (or `--url <archive> --sha256 <hash>`) copies a binary into `vendor/` after checking both capabilities; electron-builder puts it in `resources/ffmpeg/`. The "full" Windows build used in development is 231 MB; for a release use an audio-only build (`--disable-everything` plus the decoders/demuxers for MP3, AAC/M4A, FLAC, WAV/AIFF, OGG/Opus, `aresample`, `rubberband`, `alimiter`, `libmp3lame`, `flac`, `pcm_*`), which is a few MB. FFmpeg built with Rubber Band is GPL: ship its licence and a written source offer next to it.

macOS: `npm run ffmpeg:build:mac` (`scripts/build-ffmpeg-macos.sh`) builds FFmpeg 7.1 from the official source, checked by SHA-256, with Rubber Band, libsamplerate, LAME and mpg123 linked statically, and puts it in `vendor/` through the same check. A Homebrew `ffmpeg` cannot be shipped: it loads its libraries from `/opt/homebrew`. The build refuses a binary that needs anything outside macOS, and its licence text is copied next to it.
