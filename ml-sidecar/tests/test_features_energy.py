"""Energy must spread across tracks (it used to saturate at 1.0 for every mastered track)."""
import os, sys
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import features  # noqa: E402

SR = 22050


def _track(level: float, hits_per_s: float, bright: bool, seconds: float = 20.0) -> np.ndarray:
    t = np.arange(int(seconds * SR)) / SR
    tone = np.sin(2 * np.pi * (3000 if bright else 150) * t)
    env = np.zeros_like(t)
    step = int(SR / hits_per_s)
    for i in range(0, len(t), step):
        n = min(len(t) - i, int(0.08 * SR)); env[i:i + n] = np.exp(-np.arange(n) / (0.02 * SR))
    return (level * tone * (0.2 + env)).astype(np.float32)


def test_energy_orders_tracks_and_does_not_saturate():
    calm = features.perceived_energy(_track(0.05, 1.0, False), SR)
    mid = features.perceived_energy(_track(0.3, 3.0, False), SR)
    hard = features.perceived_energy(_track(0.9, 6.0, True), SR)
    assert 0.0 <= calm < mid < hard <= 1.0
    assert hard - calm > 0.4
