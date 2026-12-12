"""Tests for beat tracking, VRAM guards and segmentation (no model downloads).

Run: python -m pytest ml-sidecar/tests -q
"""
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import structure  # noqa: E402

SR = structure.ANALYSIS_SR


def synth(bpm=120.0, layout=(("soft", 16), ("loud", 16), ("soft", 8), ("loud", 16), ("soft", 8)), sr=SR, offset_beats=0):
    """Click track whose bar-1 beats are accented, with sections of different timbre.

    `offset_beats` starts the audio mid-bar so the downbeat is not the first beat.
    Returns (signal, downbeat_times_s, section_start_bars).
    """
    beat = 60.0 / bpm
    total_bars = sum(n for _, n in layout)
    n = int((total_bars * 4 + 1) * beat * sr)
    t = np.arange(n) / sr
    y = np.zeros(n)
    starts, bar = [], 0
    for kind, bars in layout:
        starts.append(bar)
        a, b = int(bar * 4 * beat * sr), int((bar + bars) * 4 * beat * sr)
        if kind == "loud":
            y[a:b] += 0.25 * np.sign(np.sin(2 * np.pi * 110 * t[a:b])) * 0.5 + 0.15 * np.random.default_rng(0).standard_normal(b - a)
        else:
            y[a:b] += 0.12 * np.sin(2 * np.pi * 440 * t[a:b]) + 0.05 * np.sin(2 * np.pi * 660 * t[a:b])
        bar += bars
    for k in range(total_bars * 4):
        a = int(k * beat * sr)
        L = int(0.05 * sr)
        if a + L > n:
            break
        env = np.exp(-np.arange(L) / (0.008 * sr))
        accent = 1.0 if k % 4 == 0 else 0.45
        # Downbeats get a kick (low thump); other beats a hi click.
        if k % 4 == 0:
            y[a:a + L] += accent * env * np.sin(2 * np.pi * 60 * np.arange(L) / sr)
        y[a:a + L] += accent * 0.6 * env * np.sin(2 * np.pi * 2000 * np.arange(L) / sr)
    downbeats = np.arange(total_bars) * 4 * beat
    skip = int(offset_beats * beat * sr)
    return (y[skip:] / np.max(np.abs(y))).astype(np.float32), downbeats[downbeats >= offset_beats * beat] - offset_beats * beat, starts


# ─── device guard ───────────────────────────────────────────────────

def test_pick_device_respects_free_vram_budget():
    roomy = {"cuda": True, "free_mb": 6000, "total_mb": 8000}
    tight = {"cuda": True, "free_mb": 900, "total_mb": 8000}
    assert structure.pick_device(1200, roomy)[0] == "cuda"
    dev, why = structure.pick_device(1200, tight)
    assert dev == "cpu" and "low VRAM" in why
    assert structure.pick_device(1200, {"cuda": False})[0] == "cpu"


def test_oom_on_gpu_retries_on_cpu(monkeypatch):
    calls = []

    class Fake:
        def __init__(self, device):
            self.device = device

        def __call__(self, y, sr):
            calls.append(self.device)
            if self.device == "cuda":
                raise RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")
            beats = np.arange(0, 30, 0.5)
            return beats, beats[::4]

    monkeypatch.setattr(structure, "beat_this_status", lambda: {"installed": True})
    monkeypatch.setattr(structure, "pick_device", lambda *_a, **_k: ("cuda", "test"))
    monkeypatch.setattr(structure, "_beat_this_model", lambda device: Fake(device))
    monkeypatch.delenv("AIDJ_DISABLE_BEAT_THIS", raising=False)
    out = structure.track_beats(np.zeros(SR * 30, np.float32), SR)
    assert calls == ["cuda", "cpu"]
    assert out["backend"] == "beat_this" and out["device"] == "cpu"
    assert any("out of memory" in n for n in out["notes"])
    assert out["bpm"] == pytest.approx(120.0, abs=0.01)


def test_pick_device_uses_the_apple_gpu_when_there_is_no_cuda():
    apple = {"cuda": False, "mps": True, "free_mb": 30000, "total_mb": 32768}
    assert structure.pick_device(1200, apple)[0] == "mps"
    # Same memory budget as CUDA: Metal's memory is the Mac's unified memory.
    dev, why = structure.pick_device(1200, {"cuda": False, "mps": True, "free_mb": 900, "total_mb": 8192})
    assert dev == "cpu" and "low VRAM" in why
    # A model that is not validated on the Apple GPU stays on the CPU.
    dev, why = structure.pick_device(1200, apple, allow_mps=False)
    assert dev == "cpu" and "Apple GPU" in why
    # CUDA still wins where both are reported, and allow_mps does not affect it.
    both = {"cuda": True, "mps": True, "free_mb": 6000, "total_mb": 8000}
    assert structure.pick_device(1200, both, allow_mps=False)[0] == "cuda"
    assert structure.pick_device(1200, {"cuda": False, "mps": False})[0] == "cpu"


def test_any_error_on_the_apple_gpu_retries_on_cpu(monkeypatch):
    """Not only out of memory: an operator Metal lacks must not drop to the librosa tracker."""
    calls, dropped = [], []

    class Fake:
        def __init__(self, device):
            self.device = device

        def __call__(self, y, sr):
            calls.append(self.device)
            if self.device == "mps":
                raise NotImplementedError("The operator 'aten::_fft_r2c' is not currently implemented for the MPS device.")
            beats = np.arange(0, 30, 0.5)
            return beats, beats[::4]

    monkeypatch.setattr(structure, "beat_this_status", lambda: {"installed": True})
    monkeypatch.setattr(structure, "pick_device", lambda *_a, **_k: ("mps", "test"))
    monkeypatch.setattr(structure, "_beat_this_model", lambda device: Fake(device))
    monkeypatch.setattr(structure, "_drop_model", lambda prefix, device: dropped.append((prefix, device)))
    monkeypatch.delenv("AIDJ_DISABLE_BEAT_THIS", raising=False)
    out = structure.track_beats(np.zeros(SR * 30, np.float32), SR)
    assert calls == ["mps", "cpu"]
    assert dropped == [("beat_this", "mps")]
    assert out["backend"] == "beat_this" and out["device"] == "cpu"
    assert any("retried on CPU" in n for n in out["notes"])
    assert out["bpm"] == pytest.approx(120.0, abs=0.01)


def test_apple_gpu_result_is_reported_as_mps(monkeypatch):
    class Fake:
        def __call__(self, y, sr):
            beats = np.arange(0, 30, 0.5)
            return beats, beats[::4]

    seen = []
    monkeypatch.setattr(structure, "beat_this_status", lambda: {"installed": True})
    monkeypatch.setattr(structure, "pick_device", lambda *_a, **_k: ("mps", "test"))
    monkeypatch.setattr(structure, "_beat_this_model", lambda device: (seen.append(device), Fake())[1])
    monkeypatch.delenv("AIDJ_DISABLE_BEAT_THIS", raising=False)
    out = structure.track_beats(np.zeros(SR * 30, np.float32), SR)
    assert seen == ["mps"]
    assert out["backend"] == "beat_this" and out["device"] == "mps"


def test_force_cpu_hides_every_gpu(monkeypatch):
    monkeypatch.setenv("AIDJ_FORCE_CPU", "1")
    info = structure.gpu_info()
    assert info["cuda"] is False and info["mps"] is False and info["backend"] is None
    assert structure.pick_device(1200, info)[0] == "cpu"


def test_gpu_info_names_one_backend(monkeypatch):
    monkeypatch.delenv("AIDJ_FORCE_CPU", raising=False)
    info = structure.gpu_info()
    assert {"torch", "cuda", "mps", "backend", "device_name", "free_mb", "total_mb"} <= set(info)
    assert not (info["cuda"] and info["mps"])
    assert info["backend"] == ("cuda" if info["cuda"] else "mps" if info["mps"] else None)
    if info["backend"]:
        assert info["device_name"] and 0 < info["free_mb"] <= info["total_mb"]


def _apple_gpu_ready() -> bool:
    # Hosted CI Macs expose a virtual GPU that Metal cannot use reliably: real hardware only.
    if os.environ.get("CI"):
        return False
    try:
        import torch
        return torch.backends.mps.is_available() and structure._beat_this_ckpt_path() is not None \
            and structure.beat_this_status()["installed"]
    except Exception:
        return False


@pytest.mark.skipif(not _apple_gpu_ready(), reason="needs a real Apple GPU (not CI), Beat This! and its cached checkpoint")
def test_beat_this_on_the_apple_gpu_matches_the_cpu():
    """The real model on Metal against the CPU: same beats, to the model's 20 ms frame."""
    y, _downbeats, _ = synth(bpm=124.0)
    cpu_b, cpu_d = structure._beat_this_model("cpu")(y, SR)
    gpu_b, gpu_d = structure._beat_this_model("mps")(y, SR)
    assert len(cpu_b) > 100
    assert len(gpu_b) == len(cpu_b) and len(gpu_d) == len(cpu_d)
    assert np.max(np.abs(np.asarray(gpu_b) - np.asarray(cpu_b))) <= 0.02
    assert np.max(np.abs(np.asarray(gpu_d) - np.asarray(cpu_d))) <= 0.02


def test_status_reports_all_backends():
    st = structure.models_status()
    assert set(st) == {"gpu", "beat_this", "mert", "active"}
    assert st["active"]["beats"] in ("beat_this", "librosa")
    assert st["active"]["structure"] in ("mert", "spectral")
    assert "non-commercial" in st["mert"]["license"]


# ─── tempo / beats ──────────────────────────────────────────────────

def test_bpm_from_beats_is_robust_to_a_missed_beat():
    beats = np.arange(0, 60, 60 / 128.0)
    beats = np.delete(beats, [10, 40])                    # two dropouts
    assert structure.bpm_from_beats(beats) == pytest.approx(128.0, abs=0.05)
    assert structure.bpm_from_beats(np.array([0.0, 0.5])) == 0.0


@pytest.mark.parametrize("offset", [0, 1, 2, 3])
def test_librosa_fallback_finds_tempo_and_downbeat_phase(monkeypatch, offset):
    monkeypatch.setenv("AIDJ_DISABLE_BEAT_THIS", "1")
    y, true_db, _ = synth(layout=(("loud", 24),), offset_beats=offset)
    out = structure.track_beats(y, SR)
    assert out["backend"] == "librosa"
    assert out["bpm"] == pytest.approx(120.0, abs=1.0)
    est = np.asarray(out["downbeats_ms"]) / 1000
    # Each estimated downbeat lies within 70 ms of a true downbeat.
    err = np.min(np.abs(est[:, None] - true_db[None, :]), axis=1)
    assert np.median(err) < 0.07


# ─── segmentation ───────────────────────────────────────────────────

def test_bar_edges_extend_to_track_start_and_end():
    db = np.array([2.0, 4.0, 6.0, 8.0])
    edges = structure.bar_edges(db, db, duration_s=13.0)
    assert edges[0] == pytest.approx(0.0)
    assert edges[-1] == pytest.approx(12.0)


def test_pick_boundaries_snaps_to_phrases_and_keeps_min_gap():
    nov = np.zeros(64)
    nov[[15, 17, 33, 47]] = [1.0, 0.9, 0.8, 0.7]
    b = structure.pick_boundaries(nov)
    assert b == [16, 32, 48]


def test_detect_sections_finds_the_synthetic_layout(monkeypatch):
    monkeypatch.setenv("AIDJ_DISABLE_BEAT_THIS", "1")
    layout = (("soft", 16), ("loud", 16), ("soft", 8), ("loud", 16), ("soft", 8))
    y, true_db, starts = synth(layout=layout)
    beats_ms = (np.arange(len(true_db) * 4) * 0.5 * 1000).tolist()
    downbeats_ms = (true_db * 1000).tolist()
    out = structure.detect_sections(y, SR, beats_ms, downbeats_ms)
    found = [s["start_bar"] for s in out["sections"]]
    assert found[0] == 0
    for expected in starts[1:]:
        assert min(abs(f - expected) for f in found) <= 1, (found, starts)
    loud = [s for s in out["sections"] if s["energy"] > 0.6]
    soft = [s for s in out["sections"] if s["energy"] < 0.6]
    assert loud and soft
    # The two loud sections repeat, so they share a cluster id.
    assert len({s["cluster"] for s in loud}) == 1
    assert out["backend"] == "spectral"


def test_analyze_file_end_to_end(tmp_path, monkeypatch):
    sf = pytest.importorskip("soundfile")
    monkeypatch.setenv("AIDJ_DISABLE_BEAT_THIS", "1")
    y, _, _ = synth()
    p = tmp_path / "synth.wav"
    sf.write(str(p), y, SR)
    stages = []
    out = structure.analyze_file(str(p), lambda s, pct: stages.append((s, pct)))
    assert out["bpm"] == pytest.approx(120.0, abs=1.0)
    assert len(out["sections"]) >= 4
    assert stages[-1] == ("done", 100)
    pcts = [p for _, p in stages]
    assert pcts == sorted(pcts)


def test_a_file_over_the_length_limit_is_refused_before_it_is_decoded(tmp_path, monkeypatch):
    """A recorded set must not hold the single analysis slot: refuse it from the header alone."""
    sf = pytest.importorskip("soundfile")
    import librosa
    monkeypatch.setattr(structure, "MAX_ANALYSIS_MINUTES", 0.05)  # 3 s
    p = tmp_path / "long.wav"
    sf.write(str(p), np.zeros(SR * 5, dtype=np.float32), SR)

    def no_decode(*a, **k):
        raise AssertionError("the file was decoded")
    monkeypatch.setattr(librosa, "load", no_decode)
    with pytest.raises(ValueError, match="Too long for beat analysis"):
        structure.analyze_file(str(p))


def test_the_length_limit_also_holds_when_the_header_cannot_be_read(tmp_path, monkeypatch):
    sf = pytest.importorskip("soundfile")
    import librosa
    monkeypatch.setattr(structure, "MAX_ANALYSIS_MINUTES", 0.05)
    p = tmp_path / "long.wav"
    sf.write(str(p), np.zeros(SR * 5, dtype=np.float32), SR)

    def broken(*a, **k):
        raise RuntimeError("no header")
    monkeypatch.setattr(librosa, "get_duration", broken)
    with pytest.raises(ValueError, match="Too long for beat analysis"):
        structure.analyze_file(str(p))


def test_the_default_length_limit_is_thirty_minutes():
    assert structure._too_long(30 * 60) is None
    assert "31 min" in structure._too_long(31 * 60)


def test_a_too_long_file_fails_its_job_and_frees_the_slot(tmp_path, monkeypatch):
    sf = pytest.importorskip("soundfile")
    import time
    monkeypatch.setattr(structure, "MAX_ANALYSIS_MINUTES", 0.05)
    p = tmp_path / "long.wav"
    sf.write(str(p), np.zeros(SR * 5, dtype=np.float32), SR)
    job = structure.start_job(str(p))
    for _ in range(100):
        j = structure.get_job(job)
        if j["status"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert j["status"] == "error" and "Too long" in j["error"]
    assert structure._analysis_slot.acquire(timeout=1)
    structure._analysis_slot.release()


def test_job_api_reports_errors(tmp_path):
    job = structure.start_job(str(tmp_path / "missing.wav"))
    import time
    for _ in range(100):
        j = structure.get_job(job)
        if j["status"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert j["status"] == "error" and j["error"]


def test_bpm_from_frame_quantised_beats():
    # Beat This! emits beats on a 50 fps grid: 128 BPM → gaps alternate 460/480 ms.
    true = np.arange(0, 90, 60 / 128.0)
    quantised = np.round(true * 50) / 50
    assert structure.bpm_from_beats(quantised) == pytest.approx(128.0, abs=0.05)


@pytest.mark.parametrize("bpm", [85.0, 92.5, 128.0, 140.0])
def test_librosa_fallback_tempo_range(monkeypatch, bpm):
    monkeypatch.setenv("AIDJ_DISABLE_BEAT_THIS", "1")
    y, _, _ = synth(bpm=bpm, layout=(("loud", 24),))
    assert structure.track_beats(y, SR)["bpm"] == pytest.approx(bpm, abs=1.0)


def test_regularize_downbeats_follows_the_majority_phase():
    beats = np.arange(64) * 0.5
    noisy = np.concatenate([beats[2::4], [beats[5], beats[11]]])   # phase 2 plus junk
    grid = structure.regularize_downbeats(beats, noisy)
    assert np.allclose(grid, beats[2::4])
    assert np.allclose(structure.regularize_downbeats(beats, []), beats[0::4])


def test_smooth_beat_grid_removes_frame_quantisation():
    true_beats = 0.137 + np.arange(200) * 60 / 128.0
    quantised = np.round(true_beats * 50) / 50            # Beat This! 20 ms grid
    smoothed = structure.smooth_beat_grid(quantised)
    assert np.max(np.abs(quantised - true_beats)) > 0.009
    assert np.max(np.abs(smoothed - true_beats)) < 0.003
    assert structure.bpm_from_beats(smoothed) == pytest.approx(128.0, abs=0.01)


def test_smooth_beat_grid_leaves_tempo_changes_and_gaps_alone():
    # Tempo jumps 120 → 140 at beat 50: beats near the change must not be dragged.
    a = np.arange(50) * 0.5
    b = a[-1] + 0.5 + np.arange(50) * 60 / 140
    beats = np.concatenate([a, b])
    out = structure.smooth_beat_grid(beats)
    assert np.max(np.abs(out - beats)) < 1e-9
    gappy = np.delete(np.arange(60) * 0.5, 30)              # a missed beat
    assert np.allclose(structure.smooth_beat_grid(gappy)[25:35], gappy[25:35])


def test_breakdown_at_equal_loudness_scores_low_energy():
    """Mastered tracks keep loudness constant: a breakdown is found by its missing kick/bass."""
    bpm, beat = 125.0, 60 / 125.0
    bars = 48
    n = int(bars * 4 * beat * SR)
    t = np.arange(n) / SR
    y = np.zeros(n)
    rng = np.random.default_rng(1)
    L = int(0.08 * SR)
    kick = np.exp(-np.arange(L) / (0.02 * SR)) * np.sin(2 * np.pi * 55 * np.arange(L) / SR)
    for k in range(bars * 4):
        bar = k // 4
        a = int(k * beat * SR)
        if 16 <= bar < 24:
            continue                                     # breakdown: no kick
        y[a:a + L] += kick[: max(0, min(L, n - a))]
    pad = 0.3 * np.sin(2 * np.pi * 523 * t) + 0.02 * rng.standard_normal(n)
    y += pad
    # Equalise loudness per bar so only the content differs, like a mastered track.
    bar_len = int(4 * beat * SR)
    for b in range(bars):
        seg = y[b * bar_len:(b + 1) * bar_len]
        seg *= 0.3 / (np.sqrt(np.mean(seg ** 2)) + 1e-9)
    beats_ms = (np.arange(bars * 4) * beat * 1000).tolist()
    out = structure.detect_sections(y.astype(np.float32), SR, beats_ms, beats_ms[::4])
    brk = [s for s in out["sections"] if 15 <= s["start_bar"] <= 17]
    assert brk, [s["start_bar"] for s in out["sections"]]
    others = [s["energy"] for s in out["sections"] if s is not brk[0]]
    assert brk[0]["energy"] < min(others) - 0.3


def test_regularize_constant_tempo_repairs_a_mistracked_intro():
    truth = 1.81 + np.arange(400) * 60 / 128.0
    noisy = truth + np.r_[np.array([60, -105, 80, -40, 95, -70, 30, -90, 50, -60, 40]) / 1000,
                          np.tile([-0.002, 0.0, 0.002], 130)[:389]]
    beats, regular, rms, outliers = structure.regularize_constant_tempo(noisy, 200.0)
    assert regular and outliers >= 8 and rms < 0.003
    assert beats[0] >= 0 and beats[-1] > 199.0
    near = np.min(np.abs(beats[:, None] - truth[None, :30]), axis=0)
    assert near.max() < 0.003                                   # the true intro beats are on the new grid


def test_regularize_constant_tempo_keeps_a_real_tempo_change():
    a = np.arange(64) * 0.5
    b = a[-1] + (np.arange(64) + 1) * 60 / 132
    beats = np.r_[a, b]
    out, regular, _, _ = structure.regularize_constant_tempo(beats, 70.0)
    assert not regular and np.array_equal(out, beats)


# ─── Kick grid lock ─────────────────────────────────────────────────

def _kick_track(bpm: float, offset_s: float, seconds: float = 90.0, sr: int = 22050) -> np.ndarray:
    """A four-on-the-floor kick (2 ms attack, 55 Hz) whose attacks start at offset_s."""
    y = np.zeros(int(seconds * sr))
    k = np.arange(int(0.25 * sr))
    kick = np.sin(2 * np.pi * 55 * k / sr) * np.minimum(1.0, k / (0.002 * sr)) * np.exp(-k / (0.06 * sr))
    t = offset_s
    while t < seconds - 0.3:
        i = int(round(t * sr)); y[i:i + len(kick)] += kick; t += 60.0 / bpm
    return y


def test_kick_lock_recovers_tempo_and_attack():
    sr = 22050
    y = _kick_track(126.0, 0.040)
    # Tracker grid: 0.6 BPM fast and on the wrong phase.
    tracked = np.arange(0.0, 89.0, 60.0 / 126.6)
    lock = structure.lock_kick_grid(y, sr, tracked, len(y) / sr)
    assert lock is not None
    assert abs(lock["bpm"] - 126.0) < 0.01
    beats = lock["beats_s"]
    period = 60.0 / 126.0
    # Grid lines on the attacks (40 ms + k·period), within a few ms, over the whole track.
    err = (beats - 0.040 + period / 2) % period - period / 2
    assert np.max(np.abs(err)) < 0.004
    assert beats[0] >= 0 and beats[0] < period


def test_kick_lock_moves_grid_up_to_half_a_beat():
    sr = 22050
    y = _kick_track(128.0, 0.200)                         # kicks 200 ms after the tracker's beats
    lock = structure.lock_kick_grid(y, sr, np.arange(0.0, 89.0, 60.0 / 128.0), len(y) / sr)
    assert lock is not None and abs(lock["shift_ms"] - 200.0) < 4


def test_kick_lock_declines_without_a_kick():
    sr = 22050
    rng = np.random.default_rng(0)
    y = 0.1 * rng.standard_normal(int(60 * sr))
    assert structure.lock_kick_grid(y, sr, np.arange(0.0, 59.0, 0.5), 60.0) is None


def test_double_time_is_folded_on_the_downbeat_side():
    beats = np.arange(0.0, 60.0, 60.0 / 209.4)                 # 8th notes of a 104.7 BPM track
    downbeats = beats[1::8]                                    # downbeats on the odd 8ths
    folded, did = structure.fold_double_time(beats, downbeats)
    assert did
    assert abs(60.0 / np.median(np.diff(folded)) - 104.7) < 0.05
    assert np.isclose(folded[0], beats[1])
    dnb = np.arange(0.0, 60.0, 60.0 / 174.0)
    assert structure.fold_double_time(dnb, dnb[::4])[1] is False   # DnB stays at 174


def test_syncopated_kick_keeps_tracker_phase_on_kick_tempo():
    """Drum & bass two-step: kicks on beat 1 and the 'and' of 2. The phase vote splits,
    so the tracker's phase is kept, on the tempo the kick confirms."""
    sr = 22050
    bpm, seconds = 150.0, 90.0
    beat = 60.0 / bpm
    y = np.zeros(int(seconds * sr))
    k = np.arange(int(0.2 * sr))
    kick = np.sin(2 * np.pi * 55 * k / sr) * np.minimum(1.0, k / (0.002 * sr)) * np.exp(-k / (0.05 * sr))
    bar = 0.0
    while bar < seconds - 4 * beat:
        for at in (bar, bar + 1.5 * beat):
            i = int(round(at * sr)); y[i:i + len(kick)] += kick
        bar += 4 * beat
    rng = np.random.default_rng(1)
    tracked = np.arange(0.0, seconds - 1, beat) + rng.normal(0, 0.004, int(np.ceil((seconds - 1) / beat)))
    lock = structure.lock_kick_grid(y, sr, tracked, seconds, regular=False)
    assert lock is not None and lock["mode"] == "tracker-phase"
    assert abs(lock["bpm"] - bpm) < 0.01
    err = (lock["beats_s"] + beat / 2) % beat - beat / 2        # tracker beats were on k·beat
    assert np.max(np.abs(err)) < 0.006
    # A regular tracker grid at the right tempo is left alone.
    assert structure.lock_kick_grid(y, sr, np.arange(0.0, seconds - 1, beat), seconds, regular=True) is None


def test_track_beats_reports_grid_quality():
    sr = 22050
    y = _kick_track(124.0, 0.05, seconds=60.0)
    os.environ["AIDJ_DISABLE_BEAT_THIS"] = "1"
    try:
        r = structure.track_beats(y, sr)
    finally:
        os.environ.pop("AIDJ_DISABLE_BEAT_THIS", None)
    g = r["grid"]
    assert g["lock"] == "kick" and g["regular"] is True and g["folded"] is False
    assert abs(r["bpm"] - 124.0) < 0.05
