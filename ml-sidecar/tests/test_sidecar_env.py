"""Process settings main.py must make before numpy / torch are imported.

Run: python -m pytest ml-sidecar/tests -q
"""
import os
import subprocess
import sys

import pytest

SIDECAR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

pytest.importorskip("fastapi")


def _env_after_importing_main(names: list[str], extra_env: dict | None = None) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in names}
    env.update(extra_env or {})
    code = "import json, os, main; print('ENV=' + json.dumps({k: os.environ.get(k) for k in %r}))" % (names,)
    out = subprocess.run([sys.executable, "-c", code], cwd=SIDECAR, env=env, capture_output=True, text=True, timeout=300)
    assert out.returncode == 0, out.stderr[-2000:]
    import json
    return json.loads(next(l for l in out.stdout.splitlines() if l.startswith("ENV="))[4:])


NAMES = ["OPENBLAS_NUM_THREADS", "PYTORCH_ENABLE_MPS_FALLBACK"]


def test_one_blas_thread_where_subprocesses_fork():
    """macOS / Linux: OpenBLAS's fork handler deadlocks the sidecar when FFmpeg is started on
    one thread while another is inside a matrix product; a single BLAS thread has no pool to
    wait for. Windows (no fork) keeps the default."""
    got = _env_after_importing_main(NAMES)
    if sys.platform == "win32":
        assert got["OPENBLAS_NUM_THREADS"] is None
    else:
        assert got["OPENBLAS_NUM_THREADS"] == "1"


def test_metal_fallback_only_on_macos():
    got = _env_after_importing_main(NAMES)
    assert got["PYTORCH_ENABLE_MPS_FALLBACK"] == ("1" if sys.platform == "darwin" else None)


def test_explicit_settings_are_kept():
    got = _env_after_importing_main(NAMES, {"OPENBLAS_NUM_THREADS": "4", "PYTORCH_ENABLE_MPS_FALLBACK": "0"})
    assert got == {"OPENBLAS_NUM_THREADS": "4", "PYTORCH_ENABLE_MPS_FALLBACK": "0"}
