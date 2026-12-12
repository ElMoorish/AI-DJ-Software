"""Device choice and CPU fallback of the Demucs separation (vocals.py), with a fake model.

Run: python -m pytest ml-sidecar/tests -q
"""
import os
import sys

import numpy as np
import pytest

torch = pytest.importorskip("torch")
demucs_apply = pytest.importorskip("demucs.apply")

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import structure  # noqa: E402
import vocals  # noqa: E402


class FakeModel:
    sources = ["drums", "bass", "other", "vocals"]


def _mix(seconds: float = 1.0) -> np.ndarray:
    n = int(vocals.SR * seconds)
    t = np.arange(n) / vocals.SR
    return np.stack([0.3 * np.sin(2 * np.pi * 220 * t), 0.3 * np.sin(2 * np.pi * 330 * t)]).astype(np.float32)


def _patch(monkeypatch, device: str, fail_on: dict):
    """Fake Demucs: the vocal stem is half the (normalised) mix; `fail_on[device]` is raised."""
    calls, loaded = [], []

    def fake_apply(model, wav, device=None, **_kw):
        calls.append(device)
        if device in fail_on:
            raise fail_on[device]
        out = torch.zeros(1, 4, *wav.shape[1:])
        out[0, 3] = wav[0] * 0.5
        return out

    monkeypatch.setattr(structure, "pick_device", lambda *_a, **_k: (device, "test"))
    monkeypatch.setattr(vocals, "_model", lambda d: (loaded.append(d), FakeModel())[1])
    monkeypatch.setattr(demucs_apply, "apply_model", fake_apply)
    monkeypatch.setattr(structure, "_empty_gpu_cache", lambda: None)
    return calls, loaded


def test_separation_runs_on_the_apple_gpu(monkeypatch):
    calls, loaded = _patch(monkeypatch, "mps", {})
    mix = _mix()
    voc, inst, device = vocals.separate(mix, lambda *_: None)
    assert device == "mps" and calls == ["mps"] and loaded == ["mps"]
    # Instrumental + vocals is the mix again, exactly.
    assert np.allclose(voc + inst, mix, atol=1e-6)


@pytest.mark.parametrize("error", [
    RuntimeError("MPS backend out of memory (MPS allocated: 9.00 GB)"),
    NotImplementedError("The operator 'aten::_fft_r2c' is not currently implemented for the MPS device."),
    TypeError("Trying to convert ComplexFloat to the MPS backend but it does not have support for that dtype."),
])
def test_any_error_on_the_apple_gpu_retries_on_cpu(monkeypatch, error):
    calls, _ = _patch(monkeypatch, "mps", {"mps": error})
    vocals._model_cache["htdemucs:mps"] = object()
    voc, inst, device = vocals.separate(_mix(), lambda *_: None)
    assert device == "cpu" and calls == ["mps", "cpu"]
    assert "htdemucs:mps" not in vocals._model_cache      # the GPU copy is released
    assert voc.shape == inst.shape == (2, vocals.SR)


def test_cuda_out_of_memory_retries_on_cpu(monkeypatch):
    calls, _ = _patch(monkeypatch, "cuda", {"cuda": RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")})
    _voc, _inst, device = vocals.separate(_mix(), lambda *_: None)
    assert device == "cpu" and calls == ["cuda", "cpu"]


def test_other_cuda_errors_are_not_hidden(monkeypatch):
    calls, _ = _patch(monkeypatch, "cuda", {"cuda": RuntimeError("cuDNN error: CUDNN_STATUS_EXECUTION_FAILED")})
    with pytest.raises(RuntimeError, match="cuDNN"):
        vocals.separate(_mix(), lambda *_: None)
    assert calls == ["cuda"]


def test_cpu_errors_are_not_retried(monkeypatch):
    calls, _ = _patch(monkeypatch, "cpu", {"cpu": RuntimeError("boom")})
    with pytest.raises(RuntimeError, match="boom"):
        vocals.separate(_mix(), lambda *_: None)
    assert calls == ["cpu"]
