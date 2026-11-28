# Seamless transitions

Goal: when one track hands over to the next, or when the DJ jumps between cues, the
listener should not notice: the same tempo, kicks landing together, a change on a phrase
boundary, and no clash between two basslines.

All of this lives in the renderer's audio engine (`src/audio/webAudioEngine.ts`), with
the pure maths in `src/audio/sync.ts`. Every audible event is scheduled ahead on the
`AudioContext` clock. JS timers only make control decisions (the phase-lock step every
100 ms, and the bookkeeping when a mix ends), so timer jitter can never reach the audio.

## Features

| Feature | Behaviour |
|---|---|
| **Quantised hot cues** | While playing, a pad jump is scheduled on the next beat, or the next bar when the deck is synced, so bar lines stay aligned with the other deck. Alt+click jumps immediately. |
| **SYNC** (deck header) | Matches the deck's tempo to the other deck (±16 %, or half/double time, e.g. a 214 BPM grid against 124). If the deck is playing, its beat phase snaps into place with a jump scheduled on the master's next beat, at the same position in the bar. Pressing play on a synced deck starts it on that beat. A phase-lock loop keeps the decks together. |
| **AUTO MIX A→B** (centre) | The incoming track starts on its INTRO downbeat, exactly on the outgoing track's OUTRO downbeat, or on the next 8-bar phrase if OUTRO has already passed. Over 8, 16 or 32 bars, the crossfader sweeps with an equal-power curve and the bass swaps on the mid-blend downbeat (a 200 Hz low shelf at −40 dB, separate from the user EQ). The outgoing deck stops when the blend ends. Touching the crossfader, pausing a deck, or CANCEL stops the mix and leaves both decks playing. |

### How tempo is applied

A deck's rate is `tempo × nudge × phase-lock`.
- **Rate changes** are exact steps at an anchored context time, not glides, so the position model stays exact under continuous corrections. A rate step changes pitch, not waveform continuity, so it can't click.
- **Nudge buttons** are now a temporary bend on top of the tempo, so they no longer break SYNC.
- **The phase lock** is a critically damped PI controller (Kp = 1/s, Ki = Kp²/4, ±2 %). Its integral term learns a constant tempo mismatch, so the steady-state error goes to zero instead of settling at a lag.

### Constant-tempo grids

Beat trackers are least reliable in sparse intros and breakdowns. In *Exit the Premises*,
the first 11 tracked beats (the drum intro) were up to 105 ms off. A mix entering there
flammed, and the phase lock then chased the error.

The fix: when at least 85 % of a track's beats lie within 8 ms RMS of one straight line,
the grid becomes that line, extended over the whole track, with the bar phase kept from
the detected downbeats. Tracks whose tempo really moves keep their tracked beats. This
runs in the engine (`regularizeGrid`, which also fixes tracks analysed before this
change) and in the sidecar (`regularize_constant_tempo`, so cue positions use the clean
grid). The auto-mix planner snaps OUTRO and INTRO onto the grid's downbeats.

All four CC BY test tracks fit a straight line with residuals of 2.2–3.0 ms RMS.

### Pre-roll

Beat trackers place a beat a few ms after the onset (≈4 ms on click tracks). Every
beat-aligned start (quantised jump, SYNC entry, auto-mix entry) therefore begins 15 ms
earlier in the track and 15 ms earlier in time. Alignment is unchanged, and the
transient's attack is never cut.

## Measured in the app (2026-11-28)

**Control experiment.** The two synthetic click tracks (120 and 128 BPM, with clicks at
exactly known sample positions) were auto-mixed over 8 bars. Both decks were recorded
sample-synchronously from one tap (channel 0 = A, channel 1 = B, before the bass swap and
crossfader).

| | Before the fixes in this change | After |
|---|---|---|
| Clicks paired in the blend | — | 32 / 32 |
| B click vs A click | — | **−2.8 to −4.2 ms**, steady (the ≈4 ms is B's tracker beat bias; 0.5 ms of drift over 16 s) |
| First click attack | cut (+1.6 ms) | kept (−2.8 ms) |

**Real tracks.** Brain Dance (124) was auto-mixed into Exit the Premises (128) over
12 bars. B entered on A's OUTRO downbeat at rate 0.96878 and A stopped at the end of the
blend. The engine's phase error stayed at 0 throughout, because with constant-tempo grids
there is no false drift for the lock to chase. A recording of the app's output is
available for listening.

**What testing found and fixed:**
- The phase lock chased tracker errors in a sparse intro, producing a 38 ms flam. Fixed by
  the constant-tempo grids above.
- A proportional-only lock left a 2.4 ms lag against constant drift. Fixed by the PI
  controller (simulated drift test: peak 1.7 ms, then under 0.5 ms).
- A synced deck pressed to play from 0:00 started 62 ms out of phase, because the chosen
  entry beat lay before the start of the track. Fixed: only beats at or after 0:00 are
  considered.
- Reloading the track already on a deck silently wiped its beat grid, disabling SYNC,
  quantised cues and auto-mix. Fixed.
- **Measurement lesson.** Two separate audio taps aligned by their reported start times
  showed a false 20 ms offset, and comparing two different songs' rhythms has no single
  correct lag. Millisecond claims come only from the single-tap click-track control
  experiment.

## Key lock

Each deck has a **KEY** pill in its header. Key lock is on by default: outlined while idle
at the original tempo, filled while it is correcting pitch. Click it for vinyl mode.

- **How it works.** The deck's source still changes tempo by resampling (sample-accurate;
  transport, loops and scheduling untouched), which also shifts the pitch by the rate
  ratio. Signalsmith Stretch (MIT, WASM in an AudioWorklet, `src/audio/keyLock.ts`) then
  shifts the pitch back by −12·log₂(rate) semitones. Every tempo change (SYNC, phase lock,
  nudge, auto-mix) schedules the matching shift for the moment that audio leaves the
  stretcher.
- **Constant latency.** Both decks always pass through either the stretcher or a delay of
  exactly the same length, so they stay aligned whether key lock is engaged or not, and
  toggling it is a 30 ms crossfade between two time-aligned paths. The playhead display
  subtracts the delay.
- **Idle at the original tempo.** Within 0.1–0.3 % of the original tempo (with
  hysteresis), the stretcher is bypassed, so original-tempo playback is bit-exact.
- **Latency vs accuracy.** The latency equals the stretch block length. It's set to
  **90 ms**, chosen by measurement on real music (log-spectrum alignment, checked against
  a known +8 % shift: +133.2 cents expected, +133.2 / +133.6 measured):

  | Block | Bass error (Brain Dance / Disco con Tutti) | Mids error |
  |---|---|---|
  | 60 ms | +40 / −20 cents | ≤ 1.3 c |
  | **90 ms** | **+1.4 / +6.7 cents** | **≤ 0.5 c** |
  | 120 ms (library default) | +10.5 / +5.3 cents | ≤ 0.6 c |

  Only transport actions (play, cue, jump) are delayed by the 90 ms. EQ, faders and the
  crossfader sit after the stretcher and respond immediately, and SYNC and auto-mix are
  scheduled with the delay accounted for.
- **Measured in the app** (ClickTrack 120 at +8 %, drop-free AudioWorklet recorder):

  | | Key lock on | Key lock off |
  |---|---|---|
  | 220 Hz tone | **219.89 Hz (−0.8 c)** | 237.60 Hz (vinyl) |
  | Tempo | 129.60 BPM exact | 129.60 BPM exact |
  | Click timing jitter | **0.09 ms RMS** | 0.11 ms RMS |

  Auto-mixing the click tracks with B pitch-corrected and A dry still aligns every click
  within −2.8 to −4.25 ms, the same as without key lock, which confirms the two paths are
  time-aligned.
- **Bundling.** The library builds its worklet from function source, so Vite must not
  lower its class fields: `optimizeDeps.exclude` plus `build.target: 'es2022'` in
  `vite.config.ts`. Otherwise the worklet fails with `__publicField is not defined`.
  Without WebAssembly or AudioWorklet, key lock is reported as unavailable and playback
  works as before (vinyl, no added delay).
- **Measurement note.** A `ScriptProcessorNode` recorder silently drops audio when the
  page is busy (about 6,000 frames in 15 s), which squeezes the timeline. Absolute timing
  is measured with a frame-stamped AudioWorklet recorder.

## Known limits

- **Tempo after a mix.** The incoming track stays at the outgoing tempo after the blend
  (no tempo jump). Gliding back to its native tempo would be a later option.
- **Tracker bias.** Each track carries a beat bias of a few ms from the tracker; between
  two tracks this showed up as ≈4 ms, well below the ~10 ms where a flam becomes audible.
- **Rendered sets.** The offline FFmpeg set render does not use these cue and grid
  alignments yet.

## Tests

- `tests/audio/sync.test.ts`: grid indexing, tempo matching (including half/double
  time), PI convergence with no steady-state lag, transition planning (OUTRO and
  next-phrase starts, bar-line coincidence, shortening near the track end, snapping),
  equal-power curves, grid regularisation (a repaired intro, and a real tempo change left
  alone).
- `tests/audio/seamless.test.ts`: quantised and immediate jumps, pre-roll bounds, grid
  kept on reload, SYNC tempo and entry phase, phase snap while playing, the phase lock on
  a drifting grid (< 2 ms, settling < 0.5 ms), the half-time match, auto-mix scheduling
  (entry, bar alignment, curves, bass swap, stop), cancelling, and refusal cases.
- `ml-sidecar/tests/test_structure.py`: constant-tempo regularisation.
