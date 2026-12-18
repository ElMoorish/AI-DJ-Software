"""
Beat / downbeat tracking and musical-structure segmentation.

Backends, in order of preference:

* Beats:     Beat This! (CPJKU, GPU when VRAM allows, else CPU; the GPU is CUDA on
             Windows/Linux and Metal (MPS) on Apple Silicon)
             → librosa beat tracker + accent-based downbeat phase (always available)
* Sections:  MERT-v1-330M bar embeddings (opt-in, see below)
             → spectral bar features (MFCC + chroma + RMS), always available

Both section backends share the same segmentation: a bar-synchronous
self-similarity matrix, Foote checkerboard novelty, phrase-aware peak picking.

VRAM safety: before any GPU work we read the free device memory
(`torch.cuda.mem_get_info`). A model only goes to the GPU when free memory
covers its budget plus a safety margin; otherwise it runs on the CPU. A CUDA
out-of-memory error during inference frees the cache and retries on the CPU.
GPU work is serialised with a lock so concurrent analyses cannot stack up.

Apple Silicon: the GPU is the Metal backend ("mps"). Its memory is the Mac's
unified memory, so the budget is checked against what Metal lets this process
use minus what it already holds. Any error on MPS (out of memory, an operator
Metal lacks) retries on the CPU, so a Mac never does worse than CPU-only.

MERT is opt-in (`AIDJ_ENABLE_MERT=1`) and loads from the local Hugging Face
cache only. It needs `trust_remote_code` and is licensed CC BY-NC 4.0
(non-commercial), so it is never downloaded or enabled implicitly.

SOC2 Rule 2: everything runs locally on files already on disk.
"""
from __future__ import annotations

import os
import threading
import time
import uuid
from typing import Callable, Optional

import numpy as np

ANALYSIS_SR = 22050
MERT_SR = 24000
MERT_REPO = "m-a-p/MERT-v1-330M"
BEAT_THIS_CHECKPOINT = os.environ.get("AIDJ_BEAT_THIS_CKPT", "final0")

# Free-VRAM budgets (MiB) a model needs before it may use the GPU.
BEAT_THIS_MIN_FREE_MB = 1200
MERT_MIN_FREE_MB = 2600
VRAM_SAFETY_MB = 512

# Segmentation parameters (in bars).
NOVELTY_KERNEL_BARS = 8
MIN_SECTION_BARS = 4
PHRASE_BARS = 4

Progress = Callable[[str, float], None]

_gpu_lock = threading.Lock()
_model_cache: dict = {}
_model_lock = threading.Lock()


def _noop(_stage: str, _pct: float) -> None:
    pass


# ─── Device / readiness ─────────────────────────────────────────────

def _apple_chip_name() -> str:
    try:
        import subprocess
        out = subprocess.run(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"],
                             capture_output=True, text=True, timeout=2).stdout.strip()
        return f"{out} GPU (Metal)" if out else "Apple GPU (Metal)"
    except Exception:
        return "Apple GPU (Metal)"


_mps_name: Optional[str] = None


def _mps_memory_mb(torch) -> tuple[int, int]:
    """(free, total) MiB Metal lets this process use. Unified memory: total is Metal's
    recommended working set when torch reports it, else the Mac's physical memory."""
    total = 0
    try:
        total = int(torch.mps.recommended_max_memory())    # newer torch only
    except Exception:
        pass
    if total <= 0:
        total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    used = 0
    try:
        used = int(torch.mps.driver_allocated_memory())
    except Exception:
        pass
    return max(0, int((total - used) / 2**20)), int(total / 2**20)


def gpu_info() -> dict:
    """Torch / GPU availability (CUDA, or Metal on Apple Silicon) and current free memory.

    `cuda` and `mps` say which backend is usable; `backend` is the torch device name
    ("cuda", "mps") or None for CPU only."""
    global _mps_name
    info = {"torch": None, "cuda": False, "mps": False, "backend": None,
            "device_name": None, "free_mb": 0, "total_mb": 0}
    try:
        import torch
        info["torch"] = torch.__version__
        if os.environ.get("AIDJ_FORCE_CPU") == "1":
            return info
        if torch.cuda.is_available():
            free, total = torch.cuda.mem_get_info()
            info.update(cuda=True, backend="cuda", device_name=torch.cuda.get_device_name(0),
                        free_mb=int(free / 2**20), total_mb=int(total / 2**20))
        elif getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            if _mps_name is None:
                _mps_name = _apple_chip_name()
            free_mb, total_mb = _mps_memory_mb(torch)
            info.update(mps=True, backend="mps", device_name=_mps_name, free_mb=free_mb, total_mb=total_mb)
    except Exception as e:  # torch missing or driver error
        info["error"] = str(e)
    return info


def pick_device(min_free_mb: int, info: Optional[dict] = None, allow_mps: bool = True) -> tuple[str, str]:
    """Returns (device, reason). GPU only when free memory covers budget + margin.

    `allow_mps=False` keeps a model off the Apple GPU (one that has not been validated there)."""
    info = info if info is not None else gpu_info()
    if info.get("cuda"):
        backend = "cuda"
    elif info.get("mps"):
        if not allow_mps:
            return "cpu", "not validated on the Apple GPU"
        backend = "mps"
    else:
        return "cpu", "no GPU available"
    need = min_free_mb + VRAM_SAFETY_MB
    if info["free_mb"] < need:
        return "cpu", f"low VRAM: {info['free_mb']} MiB free < {need} MiB needed"
    return backend, f"{info['free_mb']} MiB free"


def _beat_this_ckpt_path() -> Optional[str]:
    if os.path.isfile(BEAT_THIS_CHECKPOINT):
        return BEAT_THIS_CHECKPOINT
    try:
        import torch
        p = os.path.join(torch.hub.get_dir(), "checkpoints", f"beat_this-{BEAT_THIS_CHECKPOINT}.ckpt")
        return p if os.path.isfile(p) else None
    except Exception:
        return None


def beat_this_status() -> dict:
    try:
        import beat_this  # noqa: F401
        installed = True
    except Exception:
        installed = False
    return {
        "installed": installed,
        "checkpoint": BEAT_THIS_CHECKPOINT,
        "weights_cached": _beat_this_ckpt_path() is not None,
        "min_free_vram_mb": BEAT_THIS_MIN_FREE_MB + VRAM_SAFETY_MB,
    }


def mert_status() -> dict:
    enabled = os.environ.get("AIDJ_ENABLE_MERT") == "1"
    cached = False
    try:
        from huggingface_hub import try_to_load_from_cache
        hit = try_to_load_from_cache(MERT_REPO, "config.json")
        cached = isinstance(hit, str) and os.path.isfile(hit)
    except Exception:
        pass
    return {
        "repo": MERT_REPO,
        "enabled": enabled,
        "weights_cached": cached,
        "license": "CC BY-NC 4.0 (non-commercial)",
        "min_free_vram_mb": MERT_MIN_FREE_MB + VRAM_SAFETY_MB,
    }


def models_status() -> dict:
    gpu = gpu_info()
    bt = beat_this_status()
    mert = mert_status()
    beat_dev, beat_why = pick_device(BEAT_THIS_MIN_FREE_MB, gpu)
    mert_dev, mert_why = pick_device(MERT_MIN_FREE_MB, gpu, allow_mps=False)
    return {
        "gpu": gpu,
        "beat_this": {**bt, "device": beat_dev, "device_reason": beat_why},
        "mert": {**mert, "device": mert_dev, "device_reason": mert_why},
        "active": {
            "beats": "beat_this" if bt["installed"] else "librosa",
            "structure": "mert" if (mert["enabled"] and mert["weights_cached"]) else "spectral",
        },
    }


# ─── Beat tracking ──────────────────────────────────────────────────

def bpm_from_beats(beats_s: np.ndarray) -> float:
    """Tempo from beat times, robust to frame-quantised beats and missed beats.

    Each inter-beat gap is rounded to a whole number of beats on its own (so a
    missed beat counts as 2), the beats are numbered by the cumulative count,
    and time = period·index + offset is fitted by least squares. Rounding each
    gap separately matters: numbering by the rounded median (e.g. 460 ms for a
    468.75 ms beat on a 20 ms grid) accumulates error and skews the tempo.
    """
    beats_s = np.asarray(beats_s, dtype=float)
    if len(beats_s) < 4:
        return 0.0
    ibi = np.diff(beats_s)
    med = float(np.median(ibi))
    if med <= 0:
        return 0.0
    steps = np.round(ibi / med)
    ok = (steps >= 1) & (np.abs(ibi / np.maximum(steps, 1) - med) < 0.12 * med)
    if ok.sum() < 3:
        return round(60.0 / med, 2)
    idx = np.concatenate([[0.0], np.cumsum(np.where(ok, steps, np.round(ibi / med)))])
    keep = np.concatenate([[True], ok])
    period, _ = np.polyfit(idx[keep], beats_s[keep], 1)
    return round(60.0 / float(period), 2) if period > 0 else round(60.0 / med, 2)


REGULAR_MAX_RMS_S = 0.008
REGULAR_OUTLIER_S = 0.030
REGULAR_MIN_INLIERS = 0.85


def regularize_constant_tempo(beats_s: np.ndarray, duration_s: float) -> tuple[np.ndarray, bool, float, int]:
    """Constant-tempo grid for steady tracks (same rule as `regularizeGrid` in sync.ts).

    Trackers are least sure in sparse intros and breakdowns, where a beat can
    sit 100 ms off; mixes entering there would flam. When >= 85 % of the beats
    lie within a few ms of one straight line (RMS <= 8 ms), the grid becomes
    that line, extended over the whole track. Otherwise the beats are kept.
    Returns (beats, regularised?, rms_s, outliers).
    """
    b = np.asarray(beats_s, dtype=float)
    n = len(b)
    if n < 16:
        return b, False, float("nan"), 0
    med = float(np.median(np.diff(b)))
    if med <= 0:
        return b, False, float("nan"), 0
    idx = np.concatenate([[0.0], np.cumsum(np.maximum(1, np.round(np.diff(b) / med)))])
    slope, icpt = np.polyfit(idx, b, 1)
    keep = np.ones(n, bool)
    for _ in range(3):
        keep = np.abs(b - (slope * idx + icpt)) <= REGULAR_OUTLIER_S
        if keep.sum() < 8:
            return b, False, float("nan"), int(n - keep.sum())
        slope, icpt = np.polyfit(idx[keep], b[keep], 1)
    rms = float(np.sqrt(np.mean((b[keep] - (slope * idx[keep] + icpt)) ** 2)))
    outliers = int(n - keep.sum())
    if rms > REGULAR_MAX_RMS_S or keep.sum() < REGULAR_MIN_INLIERS * n or slope <= 0:
        return b, False, rms, outliers
    k0 = int(np.ceil(-icpt / slope - 1e-9))
    k1 = int(np.floor((duration_s - icpt) / slope))
    return icpt + slope * np.arange(k0, k1 + 1), True, rms, outliers


# ─── Kick grid lock ─────────────────────────────────────────────────
# Trackers place beats to ~±20 ms and their tempo can be off by a BPM or more
# (seen: 128.93 for a 128.000 track, 128.2 for 130.000). For four-on-the-floor
# music the kick itself is the reference: fold its envelope at candidate tempos,
# keep the sharpest, and put the grid line on the kick's attack.

KICK_LP_HZ = 120.0
KICK_TEMPO_SEARCH_BPM = 3.0
KICK_WINDOW_S = 20.0
KICK_CLEAR_SHARPNESS = 1.8      # a 20 s fold this sharp has a clear kick
KICK_MIN_AGREEMENT = 0.7        # share of clear windows that must agree on the phase
KICK_TEMPO_GAIN_MIN = 1.05      # a refined tempo must fold this much sharper
TRACKER_PHASE_MIN_AGREEMENT = 0.6   # share of tracker beats that must agree (syncopated fallback)
FOLD_ABOVE_BPM = 185.0          # faster than this is treated as double time (DnB at 170-178 is kept)
FOLD_BINS = 200


def kick_envelopes(y: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray, float]:
    """Kick-band (< 120 Hz, zero-phase) level in ~1 ms frames, and its rise (onset)."""
    from scipy.signal import butter, sosfiltfilt
    sos = butter(4, KICK_LP_HZ, "low", fs=sr, output="sos")
    lo = np.abs(sosfiltfilt(sos, y.astype(np.float64)))
    hop = max(1, int(round(sr / 1000)))
    n = len(lo) // hop
    level = lo[: n * hop].reshape(n, hop).mean(axis=1)
    # 10 ms centred smoothing: cancels the ~100 Hz ripple of a rectified 50–60 Hz kick
    # (which would stop the half-rise search early) without delaying the attack.
    level = np.convolve(level, np.ones(10) / 10, mode="same")
    onset = np.maximum(0.0, np.diff(level, prepend=level[:1]))
    return level, onset, hop / sr * 1000.0


def fold(env: np.ndarray, frame_ms: float, beat_ms: float, origin_ms: float, lo: int = 0, hi: Optional[int] = None) -> np.ndarray:
    """Envelope summed by phase within the beat (FOLD_BINS bins, phase 0 = origin_ms), circularly smoothed."""
    hi = len(env) if hi is None else min(hi, len(env))
    k = np.arange(lo, hi)
    ph = ((k * frame_ms - origin_ms) % beat_ms) / beat_ms
    h = np.bincount(np.minimum(FOLD_BINS - 1, (ph * FOLD_BINS).astype(int)), weights=env[lo:hi], minlength=FOLD_BINS)
    return sum(np.roll(h, s) for s in (-2, -1, 0, 1, 2))


def _sharpness(h: np.ndarray) -> float:
    m = float(h.mean())
    return float(h.max()) / m if m > 0 else 0.0


def _peak_ms(h: np.ndarray, beat_ms: float) -> float:
    """Peak phase in ms within (−beat/2, beat/2], parabolic-interpolated."""
    i = int(np.argmax(h))
    y0, y1, y2 = h[i - 1], h[i], h[(i + 1) % FOLD_BINS]
    d = y0 - 2 * y1 + y2
    frac = 0.5 * (y0 - y2) / d if d < 0 else 0.0
    ph = (i + 0.5 + frac) / FOLD_BINS
    return (ph - 1 if ph > 0.5 else ph) * beat_ms


def _attack_ms(h: np.ndarray, near_ms: float, beat_ms: float) -> float:
    """Half-rise point of the folded kick level before its peak near `near_ms`."""
    c = int(round((near_ms / beat_ms) * FOLD_BINS - 0.5)) % FOLD_BINS
    win = [(c + j) % FOLD_BINS for j in range(-FOLD_BINS // 8, FOLD_BINS // 8 + 1)]
    pk = max(win, key=lambda i: h[i])
    back = [(pk - j) % FOLD_BINS for j in range(0, FOLD_BINS // 2)]
    floor_ = min(h[i] for i in back)
    half = floor_ + 0.5 * (h[pk] - floor_)
    for j, i in enumerate(back):
        if h[i] < half:
            prev = back[j - 1]
            frac = (h[prev] - half) / max(1e-12, h[prev] - h[i])     # linear between the two bins
            ph = (prev - frac + 0.5) / FOLD_BINS
            ph = ph % 1.0
            return (ph - 1 if ph > 0.5 else ph) * beat_ms
    return near_ms


def _grid(t0: float, step: float, duration_s: float) -> np.ndarray:
    k0 = int(np.ceil(-t0 / step - 1e-9))
    k1 = int(np.floor((duration_s - t0) / step))
    return t0 + step * np.arange(k0, k1 + 1)


def _tracker_phase(b: np.ndarray, origin_ms: float, beat_ms: float) -> Optional[tuple[float, float]]:
    """Phase (ms) most tracker beats agree with on a grid of `beat_ms`, and that agreement (0–1)."""
    ph = (b * 1000.0 - origin_ms) % beat_ms
    tol = beat_ms / 8
    d = np.abs(ph[:, None] - ph[None, :]); d = np.minimum(d, beat_ms - d)
    centre = int(np.argmax((d <= tol).sum(axis=1)))
    inl = d[centre] <= tol
    agreement = float(inl.mean())
    a = 2 * np.pi * ph[inl] / beat_ms
    return float(np.arctan2(np.sin(a).sum(), np.cos(a).sum()) / (2 * np.pi) * beat_ms), agreement


def lock_kick_grid(y: np.ndarray, sr: int, beats_s: np.ndarray, duration_s: float, regular: bool = True) -> Optional[dict]:
    """Constant grid on the kick: refined tempo (±3 BPM) and the kick attack as beat phase.

    Syncopated kicks (drum & bass: beat 1 and the "and" of 2) split the phase vote
    between two positions half a beat apart. The kick still fixes the tempo, so
    then the phase comes from the tracker's beats (`mode` "tracker-phase"), when
    the tempo needed correcting or the tracker's grid was irregular.
    Returns None when there is no clear, steady kick (the tracker's grid is kept).
    """
    b = np.asarray(beats_s, float)
    if len(b) < 16:
        return None
    # The tempo that would be stored (fitted over all beats), not the median gap: with an
    # irregular tracker the two differ, and the decision must be about what gets saved.
    bpm0 = bpm_from_beats(b)
    if bpm0 <= 0:
        return None
    level, onset, frame_ms = kick_envelopes(y, sr)
    origin = float(b[0]) * 1000.0

    def sharp(bpm: float) -> float:
        return _sharpness(fold(onset, frame_ms, 60_000.0 / bpm, origin))

    best_bpm, best = bpm0, sharp(bpm0)
    grid_sharp = best
    for cand in np.arange(bpm0 - KICK_TEMPO_SEARCH_BPM, bpm0 + KICK_TEMPO_SEARCH_BPM + 1e-9, 0.05):
        v = sharp(float(cand))
        if v > best:
            best_bpm, best = float(cand), v
    for cand in np.arange(best_bpm - 0.05, best_bpm + 0.05 + 1e-9, 0.005):
        v = sharp(float(cand))
        if v > best:
            best_bpm, best = float(cand), v
    bpm = best_bpm if best >= grid_sharp * KICK_TEMPO_GAIN_MIN else bpm0
    beat_ms = 60_000.0 / bpm

    # Clear-kick windows vote for a phase; the majority (±1/8 beat) wins.
    win = int(round(KICK_WINDOW_S * 1000 / frame_ms))
    votes = []
    for lo in range(0, max(0, len(onset) - win) + 1, max(1, win // 2)):
        h = fold(onset, frame_ms, beat_ms, origin, lo, lo + win)
        s = _sharpness(h)
        if s >= KICK_CLEAR_SHARPNESS:
            votes.append((_peak_ms(h, beat_ms), s, lo))
    def dist(a: float, c: float) -> float:
        d = abs(a - c) % beat_ms
        return min(d, beat_ms - d)

    tol = beat_ms / 8
    inliers: list = []
    agreement = 0.0
    if len(votes) >= 3:
        centre = max(votes, key=lambda v: sum(u[1] for u in votes if dist(u[0], v[0]) <= tol))[0]
        inliers = [v for v in votes if dist(v[0], centre) <= tol]
        agreement = sum(v[1] for v in inliers) / sum(v[1] for v in votes)
    if len(inliers) < 3 or agreement < KICK_MIN_AGREEMENT:
        # Steady kick tempo, but no single kick phase: keep the tracker's phase on the kick's tempo.
        steady = best >= KICK_CLEAR_SHARPNESS and len(votes) >= 3
        if not (steady and (bpm != bpm0 or not regular)):
            return None
        tp = _tracker_phase(b, origin, beat_ms)
        if tp is None or tp[1] < TRACKER_PHASE_MIN_AGREEMENT:
            return None
        return {
            "beats_s": _grid((origin + tp[0]) / 1000.0, beat_ms / 1000.0, duration_s),
            "bpm_from": round(bpm0, 3), "bpm": round(bpm, 3), "shift_ms": round(tp[0], 1),
            "agreement": round(tp[1], 2), "sharpness": round(best, 2), "mode": "tracker-phase",
        }
    a = np.array([2 * np.pi * v[0] / beat_ms for v in inliers]); w = np.array([v[1] for v in inliers])
    peak = float(np.arctan2((w * np.sin(a)).sum(), (w * np.cos(a)).sum()) / (2 * np.pi) * beat_ms)
    # The attack, from the kick level folded over the agreeing windows only.
    hl = sum(fold(level, frame_ms, beat_ms, origin, v[2], v[2] + win) for v in inliers)
    attack = _attack_ms(hl, peak, beat_ms)

    return {
        "beats_s": _grid((origin + attack) / 1000.0, beat_ms / 1000.0, duration_s),
        "bpm_from": round(bpm0, 3), "bpm": round(bpm, 3),
        "shift_ms": round(attack, 1), "agreement": round(agreement, 2), "sharpness": round(best, 2), "mode": "kick",
    }


def fold_double_time(beats_s: np.ndarray, downbeats_s, above_bpm: float = 0.0) -> tuple[np.ndarray, bool]:
    """Above FOLD_ABOVE_BPM, trackers have usually counted the 8th notes (afrobeats at
    104.7 read as 209.4): keep every other beat, on the side the downbeats fall on."""
    b = np.asarray(beats_s, float)
    limit = above_bpm or FOLD_ABOVE_BPM
    if len(b) < 8:
        return b, False
    if bpm_from_beats(b) <= limit:          # the tempo that would be stored
        return b, False
    db = np.asarray(downbeats_s if downbeats_s is not None else [], float)
    votes = np.zeros(2)
    if len(db):
        for i in np.argmin(np.abs(b[:, None] - db[None, :]), axis=0):
            votes[i % 2] += 1
    return b[int(np.argmax(votes))::2], True


def regularize_downbeats(beats_s: np.ndarray, downbeats_s: np.ndarray, meter: int = 4, tol: float = 0.07) -> np.ndarray:
    """A steady bar grid: every `meter`-th beat, at the phase most detected
    downbeats agree with. Falls back to phase 0 when there are no votes."""
    beats_s = np.asarray(beats_s, float)
    if len(beats_s) < meter:
        return np.asarray(downbeats_s, float)
    db = np.asarray(downbeats_s, float)
    votes = np.zeros(meter)
    if len(db):
        nearest = np.min(np.abs(beats_s[:, None] - db[None, :]), axis=1)
        hit = nearest < tol
        for i in np.where(hit)[0]:
            votes[i % meter] += 1
    return beats_s[int(np.argmax(votes))::meter]


def _downbeat_phase(beats_s: np.ndarray, onset_env: np.ndarray, sr: int, hop: int, meter: int = 4) -> int:
    """Picks which of the `meter` beat phases carries the strongest accents."""
    if len(beats_s) < meter * 2:
        return 0
    frames = np.clip((beats_s * sr / hop).astype(int), 0, len(onset_env) - 1)
    strength = onset_env[frames]
    scores = [float(np.mean(strength[p::meter])) for p in range(meter)]
    return int(np.argmax(scores))


def acf_tempo(onset: np.ndarray, sr: int, hop: int, lo: float = 70.0, hi: float = 190.0) -> float:
    """Tempo from the onset autocorrelation with a harmonic comb (2×, 3×, 4× lag),
    refined to sub-frame precision. Has the usual octave ambiguity (174 ↔ 87)."""
    on = onset - onset.mean()
    ac = np.correlate(on, on, "full")[len(on) - 1:]
    lags = np.arange(len(ac))
    bpms = 60.0 * sr / (hop * np.maximum(lags, 1))
    score = np.full(len(ac), -np.inf)
    for L in np.where((bpms >= lo) & (bpms <= hi))[0]:
        score[L] = ac[L] + sum(ac[L * k] / k for k in (2, 3, 4) if L * k < len(ac))
    L = int(np.argmax(score))
    if 0 < L < len(score) - 1 and np.isfinite(score[L - 1]) and np.isfinite(score[L + 1]):
        den = score[L - 1] - 2 * score[L] + score[L + 1]
        L = L + float(np.clip((score[L - 1] - score[L + 1]) / (2 * den + 1e-12), -0.5, 0.5))
    return 60.0 * sr / (hop * L)


def refine_to_peaks(frames: np.ndarray, onset: np.ndarray, radius: int = 3) -> np.ndarray:
    """Moves each beat frame to the parabolic peak of the onset envelope nearby.
    Removes the frame-grid quantisation that biases tempo (e.g. 120 → 117.5 BPM)."""
    out = []
    n = len(onset)
    for f in frames:
        a, b = max(1, int(f) - radius), min(n - 2, int(f) + radius)
        if b <= a:
            out.append(float(f))
            continue
        k = a + int(np.argmax(onset[a:b + 1]))
        den = onset[k - 1] - 2 * onset[k] + onset[k + 1]
        d = (onset[k - 1] - onset[k + 1]) / (2 * den) if den < 0 else 0.0
        out.append(k + float(np.clip(d, -0.5, 0.5)))
    return np.asarray(out)


def _librosa_beats(y: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray]:
    import librosa
    hop = 256
    y_perc = librosa.effects.percussive(y)
    onset = librosa.onset.onset_strength(y=y_perc, sr=sr, hop_length=hop)
    tempo = acf_tempo(onset, sr, hop)
    _, beat_frames = librosa.beat.beat_track(onset_envelope=onset, sr=sr, hop_length=hop, bpm=tempo, tightness=200)
    beats = refine_to_peaks(beat_frames, onset) * hop / sr
    # Accent = low-frequency onset strength (kick drums land on downbeats).
    S = np.abs(librosa.stft(y_perc, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr)
    low = librosa.onset.onset_strength(S=librosa.amplitude_to_db(S[freqs < 200]), sr=sr, hop_length=hop)
    accent = onset / (onset.max() + 1e-9) + low / (low.max() + 1e-9)
    phase = _downbeat_phase(beats, accent, sr, hop)
    return beats, beats[phase::4]


def smooth_beat_grid(beats_s: np.ndarray, half_window: int = 8, max_resid_s: float = 0.015) -> np.ndarray:
    """Removes frame-grid jitter from neural beat times.

    Beat This! reports beats on its 50 fps grid (20 ms), so a cue snapped to
    such a beat can start up to 10 ms off, which is audible as a flam. The
    rounding error is unbiased, so a local least-squares line through each
    beat's neighbours (±`half_window` beats, steady gaps only) predicts the true
    time to ~2 ms. Where the local fit does not hold (tempo ramps, live
    drummers, missed beats), the original beat is kept.
    """
    b = np.asarray(beats_s, dtype=float)
    n = len(b)
    if n < 2 * half_window + 1:
        return b
    out = b.copy()
    for i in range(n):
        lo, hi = max(0, i - half_window), min(n, i + half_window + 1)
        seg = b[lo:hi]
        gaps = np.diff(seg)
        med = float(np.median(gaps))
        if med <= 0 or np.any(np.abs(gaps - med) > 0.15 * med):
            continue
        idx = np.arange(lo, hi, dtype=float)
        slope, icpt = np.polyfit(idx, seg, 1)
        resid = seg - (slope * idx + icpt)
        if float(np.std(resid)) > max_resid_s:
            continue
        out[i] = slope * i + icpt
    return out


def _beat_this_model(device: str):
    key = ("beat_this", device)
    with _model_lock:
        if key not in _model_cache:
            from beat_this.inference import Audio2Beats
            _model_cache[key] = Audio2Beats(checkpoint_path=BEAT_THIS_CHECKPOINT, device=device,
                                            float16=(device == "cuda"), dbn=False)
        return _model_cache[key]


def _drop_model(prefix: str, device: str) -> None:
    with _model_lock:
        _model_cache.pop((prefix, device), None)


def _empty_gpu_cache() -> None:
    """Returns cached GPU memory to the system (CUDA, or Metal on Apple Silicon)."""
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        elif getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:
        pass


_empty_cuda_cache = _empty_gpu_cache  # former name


def _is_oom(e: BaseException) -> bool:
    return "out of memory" in str(e).lower() or type(e).__name__ == "OutOfMemoryError"


def track_beats(y: np.ndarray, sr: int, progress: Progress = _noop) -> dict:
    """Beat and downbeat times (ms), tempo, and which backend/device ran."""
    notes: list[str] = []
    beats = downbeats = None
    backend, device = "librosa", "cpu"

    if beat_this_status()["installed"] and os.environ.get("AIDJ_DISABLE_BEAT_THIS") != "1":
        device, why = pick_device(BEAT_THIS_MIN_FREE_MB)
        notes.append(f"beat_this device={device} ({why})")
        for attempt in (device, "cpu") if device != "cpu" else ("cpu",):
            try:
                progress("beats", 15)
                if attempt != "cpu":
                    with _gpu_lock:
                        b, d = _beat_this_model(attempt)(y, sr)
                    _empty_gpu_cache()
                else:
                    b, d = _beat_this_model("cpu")(y, sr)
                raw = np.asarray(b, float)
                beats = smooth_beat_grid(raw)
                # Carry each downbeat to its refined beat.
                d = np.asarray(d, float)
                downbeats = beats[np.argmin(np.abs(raw[:, None] - d[None, :]), axis=0)] if len(d) and len(raw) else d
                backend, device = "beat_this", attempt
                break
            except Exception as e:
                if attempt == "cuda" and _is_oom(e):
                    notes.append("CUDA out of memory: retried on CPU")
                    _drop_model("beat_this", "cuda")
                    _empty_gpu_cache()
                    continue
                if attempt == "mps":
                    # Out of memory or an operator Metal lacks: the CPU gives the same result.
                    notes.append(f"Apple GPU (MPS) failed ({'out of memory' if _is_oom(e) else e}): retried on CPU")
                    _drop_model("beat_this", "mps")
                    _empty_gpu_cache()
                    continue
                notes.append(f"beat_this failed on {attempt}: {e}")
                break

    if beats is None or len(beats) < 8:
        progress("beats", 20)
        beats, downbeats = _librosa_beats(y, sr)
        backend, device = "librosa", "cpu"

    beats, regular, rms, outliers = regularize_constant_tempo(beats, len(y) / sr)
    if regular:
        notes.append(f"constant-tempo grid (rms {rms * 1000:.1f} ms, {outliers} tracker outliers replaced)")
    raw_downbeats = 0 if downbeats is None else len(downbeats)
    beats, folded = fold_double_time(beats, downbeats)
    if folded:
        notes.append(f"double time folded: -> {bpm_from_beats(beats):.1f} BPM")
    lock = None if os.environ.get("AIDJ_DISABLE_KICK_LOCK") == "1" else lock_kick_grid(y, sr, beats, len(y) / sr, regular)
    if lock is not None:
        # The bar phase follows the tracker's downbeats onto the new grid (the shift can reach half a beat).
        beats = lock["beats_s"]
        downbeats = regularize_downbeats(beats, downbeats if downbeats is not None else [], tol=30.0 / lock["bpm"])
        notes.append(f"kick grid lock ({lock['mode']}): {lock['bpm_from']} -> {lock['bpm']} BPM, phase {lock['shift_ms']:+.1f} ms "
                     f"(agreement {lock['agreement']}, sharpness {lock['sharpness']})")
    else:
        downbeats = regularize_downbeats(beats, downbeats if downbeats is not None else [])

    return {
        "beats_ms": [round(float(t) * 1000, 2) for t in beats],
        "downbeats_ms": [round(float(t) * 1000, 2) for t in downbeats],
        "bpm": bpm_from_beats(beats),
        "backend": backend,
        "device": device,
        # Grid quality for set building: locked to the kick (or kick tempo + tracker phase),
        # only regularised, or the tracker's own beats.
        "grid": {
            "lock": lock["mode"] if lock else None,
            "regular": bool(regular or lock is not None),
            "agreement": lock["agreement"] if lock else None,
            "sharpness": lock["sharpness"] if lock else None,
            "folded": bool(folded),
        },
        "notes": notes + [f"downbeats regularised to a 4/4 grid ({raw_downbeats} raw -> {len(downbeats)})"],
    }


# ─── Structure ──────────────────────────────────────────────────────

def bar_edges(downbeats_s: np.ndarray, beats_s: np.ndarray, duration_s: float) -> np.ndarray:
    """Bar start times, extended to cover the whole track with the median bar length."""
    db = np.asarray(downbeats_s, float)
    if len(db) < 4:
        b = np.asarray(beats_s, float)
        db = b[::4] if len(b) >= 8 else np.arange(0.0, duration_s, 2.0)
    bar = float(np.median(np.diff(db))) if len(db) > 1 else 2.0
    pre = np.arange(db[0] - bar, -1e-9, -bar)[::-1]
    post = np.arange(db[-1] + bar, duration_s, bar)
    edges = np.concatenate([pre, db, post])
    return edges[(edges >= 0) & (edges < duration_s)]


# Weights of the per-bar "drive" (how hard a bar pushes). Mastered dance music is
# so compressed that loudness barely moves between a drop and a breakdown; the
# kick/bass and the percussion are what actually leave in a break.
DRIVE_WEIGHTS = {"bass": 0.4, "perc": 0.4, "rms": 0.2}
BASS_HZ = 150.0
# Extra weight of the bass/percussion dimensions in the segmentation features.
DRIVE_FEATURE_WEIGHT = 3.0


def robust_unit(v: np.ndarray, lo_pct: float = 5, hi_pct: float = 95) -> np.ndarray:
    """Per-track 5th–95th percentile range mapped to 0–1 (clipped)."""
    v = np.asarray(v, float)
    if len(v) == 0:
        return v
    lo, hi = np.percentile(v, lo_pct), np.percentile(v, hi_pct)
    if hi - lo < 1e-9:
        return np.full(len(v), 0.5)
    return np.clip((v - lo) / (hi - lo), 0.0, 1.0)


def _spectral_bar_features(y: np.ndarray, sr: int, edges: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Per-bar segmentation features and per-bar drive (0–1)."""
    import librosa
    hop = 512
    S = np.abs(librosa.stft(y, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr)
    mel = librosa.feature.melspectrogram(S=S ** 2, sr=sr)
    mfcc = librosa.feature.mfcc(S=librosa.power_to_db(mel), n_mfcc=13)
    chroma = librosa.feature.chroma_stft(S=S ** 2, sr=sr)
    rms = librosa.feature.rms(S=S)[0]
    bass = np.sqrt(np.mean(S[freqs < BASS_HZ] ** 2, axis=0))
    perc = librosa.onset.onset_strength(y=librosa.effects.percussive(y, margin=2.0), sr=sr, hop_length=hop)
    n = min(S.shape[1], len(perc))
    frames = np.append(librosa.time_to_frames(edges, sr=sr, hop_length=hop), n)
    feats, R, B, P = [], [], [], []
    for a, b in zip(frames[:-1], frames[1:]):
        a = min(a, n - 1)
        b = max(b, a + 1)
        feats.append(np.concatenate([mfcc[:, a:b].mean(1), chroma[:, a:b].mean(1)]))
        R.append(float(np.sqrt(np.mean(rms[a:b] ** 2))))
        B.append(float(np.sqrt(np.mean(bass[a:b] ** 2))))
        P.append(float(np.mean(perc[a:b])))
    R, B, P = robust_unit(R), robust_unit(B), robust_unit(P)
    drive = DRIVE_WEIGHTS["bass"] * B + DRIVE_WEIGHTS["perc"] * P + DRIVE_WEIGHTS["rms"] * R
    F = np.asarray(feats)
    F = (F - F.mean(0)) / (F.std(0) + 1e-9)
    D = np.stack([R, B, P], axis=1)
    D = (D - D.mean(0)) / (D.std(0) + 1e-9) * DRIVE_FEATURE_WEIGHT
    return np.concatenate([F, D], axis=1), drive


def _mert_bar_features(y: np.ndarray, sr: int, edges: np.ndarray, progress: Progress) -> Optional[np.ndarray]:
    """Mean MERT embedding per bar, or None when MERT is unavailable/disabled."""
    st = mert_status()
    if not (st["enabled"] and st["weights_cached"]):
        return None
    try:
        import torch
        import soxr
        from transformers import AutoModel
        device, _ = pick_device(MERT_MIN_FREE_MB, allow_mps=False)
        key = ("mert", device)
        with _model_lock:
            if key not in _model_cache:
                m = AutoModel.from_pretrained(MERT_REPO, trust_remote_code=True, local_files_only=True)
                _model_cache[key] = m.half().to(device).eval() if device == "cuda" else m.eval()
            model = _model_cache[key]
        y24 = soxr.resample(y, sr, MERT_SR).astype(np.float32)
        chunk = MERT_SR * 10                      # 10 s chunks bound activation memory
        frames = []
        lock = _gpu_lock if device == "cuda" else threading.Lock()
        with lock, torch.inference_mode():
            for i in range(0, len(y24), chunk):
                x = torch.from_numpy(y24[i:i + chunk]).unsqueeze(0).to(device)
                x = (x - x.mean()) / (x.std() + 1e-7)
                if device == "cuda":
                    x = x.half()
                hs = model(x, output_hidden_states=True).hidden_states
                # Middle layers carry the most structural information.
                frames.append(torch.stack(hs[6:13]).mean(0)[0].float().cpu().numpy())
                progress("structure", 60 + 25 * min(1.0, (i + chunk) / len(y24)))
        _empty_gpu_cache()
        E = np.concatenate(frames)                 # (T, 1024) at 75 Hz
        fps = 75.0
        idx = np.append((edges * fps).astype(int), len(E))
        bars = [E[a:max(b, a + 1)].mean(0) for a, b in zip(idx[:-1], idx[1:])]
        F = np.asarray(bars)
        return (F - F.mean(0)) / (F.std(0) + 1e-9)
    except Exception as e:
        if _is_oom(e):
            _drop_model("mert", "cuda")
            _empty_gpu_cache()
        print(f"[structure] MERT unavailable, using spectral features: {e}")
        return None


def foote_novelty(F: np.ndarray, kernel_bars: int = NOVELTY_KERNEL_BARS) -> np.ndarray:
    """Checkerboard-kernel novelty over the cosine self-similarity of bar features."""
    n = len(F)
    if n < 4:
        return np.zeros(n)
    U = F / (np.linalg.norm(F, axis=1, keepdims=True) + 1e-9)
    S = U @ U.T
    k = max(2, min(kernel_bars, n // 2))
    g = np.exp(-0.5 * ((np.arange(-k, k) + 0.5) / (k / 2)) ** 2)
    G = np.outer(g, g)
    sign = np.ones((2 * k, 2 * k))
    sign[:k, k:] = -1
    sign[k:, :k] = -1
    K = G * sign
    Sp = np.pad(S, k, mode="edge")
    nov = np.array([np.sum(Sp[i:i + 2 * k, i:i + 2 * k] * K) for i in range(n)])
    nov = np.maximum(nov, 0)
    return nov / (nov.max() + 1e-9)


def pick_boundaries(nov: np.ndarray, min_gap: int = MIN_SECTION_BARS, phrase: int = PHRASE_BARS) -> list[int]:
    """Novelty peaks (bar indices), snapped to phrase multiples when within one bar."""
    n = len(nov)
    if n < 2 * min_gap:
        return []
    thr = float(np.mean(nov) + 0.5 * np.std(nov))
    cand = [i for i in range(1, n - 1) if nov[i] >= thr and nov[i] >= nov[i - 1] and nov[i] >= nov[i + 1]]
    cand.sort(key=lambda i: -nov[i])
    chosen: list[int] = []
    for i in cand:
        snapped = int(round(i / phrase) * phrase)
        if abs(snapped - i) <= 1 and 0 < snapped < n:
            i = snapped
        if i < min_gap or i > n - min_gap:
            continue
        if all(abs(i - c) >= min_gap for c in chosen):
            chosen.append(i)
    return sorted(chosen)


def _cluster_segments(F: np.ndarray, bounds: list[int], threshold: float = 0.85) -> list[int]:
    """Greedy cosine clustering of segment-mean features (repeated sections share an id)."""
    edges = [0] + bounds + [len(F)]
    means = [F[a:b].mean(0) for a, b in zip(edges[:-1], edges[1:])]
    centroids: list[np.ndarray] = []
    labels: list[int] = []
    for m in means:
        u = m / (np.linalg.norm(m) + 1e-9)
        sims = [float(u @ (c / (np.linalg.norm(c) + 1e-9))) for c in centroids]
        if sims and max(sims) >= threshold:
            labels.append(int(np.argmax(sims)))
        else:
            centroids.append(m)
            labels.append(len(centroids) - 1)
    return labels


def detect_sections(y: np.ndarray, sr: int, beats_ms: list, downbeats_ms: list,
                    progress: Progress = _noop) -> dict:
    duration_s = len(y) / sr
    edges = bar_edges(np.asarray(downbeats_ms) / 1000, np.asarray(beats_ms) / 1000, duration_s)
    progress("structure", 60)
    F_spec, energy = _spectral_bar_features(y, sr, edges)
    F_mert = _mert_bar_features(y, sr, edges, progress)
    F = F_mert if F_mert is not None and len(F_mert) == len(F_spec) else F_spec
    backend = "mert" if F is F_mert else "spectral"

    nov = foote_novelty(F)
    bounds = pick_boundaries(nov)
    clusters = _cluster_segments(F, bounds)
    seg_edges = [0] + bounds + [len(edges)]

    sections = []
    for si, (a, b) in enumerate(zip(seg_edges[:-1], seg_edges[1:])):
        start_ms = float(edges[a]) * 1000
        end_ms = float(edges[b]) * 1000 if b < len(edges) else duration_s * 1000
        sections.append({
            "index": si,
            "start_ms": round(start_ms, 2),
            "end_ms": round(end_ms, 2),
            "start_bar": int(a),
            "bars": int(b - a),
            # Mean bar drive (bass + percussion + loudness, per-track 0–1 scale).
            "energy": round(float(energy[a:b].mean()), 4),
            "novelty": round(float(nov[a]) if a < len(nov) else 0.0, 4),
            "cluster": int(clusters[si]),
        })
    progress("structure", 90)
    return {"sections": sections, "bar_count": int(len(edges)), "backend": backend}


# ─── End-to-end + jobs ──────────────────────────────────────────────

# Longest file that gets beat/section analysis. A multi-hour recording (a recorded set) needs
# gigabytes of RAM and tens of minutes here, and holds the single analysis slot the whole time.
MAX_ANALYSIS_MINUTES = float(os.environ.get("AIDJ_MAX_ANALYSIS_MINUTES", "30"))


def _too_long(duration_s: float) -> Optional[str]:
    if duration_s > MAX_ANALYSIS_MINUTES * 60:
        return (f"Too long for beat analysis: {duration_s / 60:.0f} min "
                f"(limit {MAX_ANALYSIS_MINUTES:g} min)")
    return None


def analyze_file(file_path: str, progress: Progress = _noop) -> dict:
    import librosa
    t0 = time.time()
    progress("loading", 2)
    # Read the length from the header first so a long file is refused before it is decoded.
    try:
        header_s = float(librosa.get_duration(path=file_path))
    except Exception:
        header_s = 0.0  # unreadable header: the decode below reports the real problem
    msg = _too_long(header_s)
    if msg:
        raise ValueError(msg)
    y, sr = librosa.load(file_path, sr=ANALYSIS_SR, mono=True)
    if len(y) < sr:
        raise ValueError("Audio is shorter than one second")
    msg = _too_long(len(y) / sr)
    if msg:
        raise ValueError(msg)
    progress("loading", 10)
    beats = track_beats(y, sr, progress)
    progress("beats", 55)
    structure = detect_sections(y, sr, beats["beats_ms"], beats["downbeats_ms"], progress)
    progress("done", 100)
    return {
        "duration_ms": round(len(y) / sr * 1000, 2),
        "bpm": beats["bpm"],
        "beats_ms": beats["beats_ms"],
        "downbeats_ms": beats["downbeats_ms"],
        "sections": structure["sections"],
        "bar_count": structure["bar_count"],
        "backend": {"beats": beats["backend"], "beats_device": beats["device"], "structure": structure["backend"], "grid": beats["grid"]},
        "notes": beats["notes"],
        "elapsed_s": round(time.time() - t0, 2),
    }


_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
# One structure analysis at a time: bounds RAM/VRAM regardless of queue concurrency.
_analysis_slot = threading.Semaphore(1)
JOB_TTL_S = 600


def start_job(file_path: str) -> str:
    job_id = uuid.uuid4().hex
    job = {"job_id": job_id, "status": "queued", "stage": "queued", "percent": 0.0,
           "result": None, "error": None, "created": time.time()}
    with _jobs_lock:
        _cleanup_locked()
        _jobs[job_id] = job

    def progress(stage: str, pct: float) -> None:
        job["stage"], job["percent"] = stage, round(float(pct), 1)

    def run() -> None:
        with _analysis_slot:
            job["status"] = "running"
            try:
                job["result"] = analyze_file(file_path, progress)
                job["status"] = "done"
            except Exception as e:
                job["status"], job["error"] = "error", str(e)

    threading.Thread(target=run, daemon=True, name=f"structure-{job_id[:8]}").start()
    return job_id


def get_job(job_id: str) -> Optional[dict]:
    with _jobs_lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None


def _cleanup_locked() -> None:
    now = time.time()
    for k in [k for k, j in _jobs.items() if j["status"] in ("done", "error") and now - j["created"] > JOB_TTL_S]:
        del _jobs[k]
