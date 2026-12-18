"""libsndfile's MP3 decoder setup is not thread-safe: audio_compat opens files one at a time.

Run: python -m pytest ml-sidecar/tests -q
"""
import os
import subprocess
import sys
import threading

import numpy as np
import pytest

sf = pytest.importorskip("soundfile")

SIDECAR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, SIDECAR)
import audio_compat  # noqa: E402


def _write(path: str, fmt: str) -> None:
    t = np.arange(44100) / 44100
    sf.write(path, (0.3 * np.sin(2 * np.pi * 440 * t)).astype(np.float32), 44100, format=fmt)


def test_install_is_idempotent_and_files_still_open(tmp_path):
    assert audio_compat.serialize_soundfile_opens() is True
    first = sf.SoundFile.__init__
    assert audio_compat.serialize_soundfile_opens() is True
    assert sf.SoundFile.__init__ is first               # not wrapped twice
    p = str(tmp_path / "a.flac")
    _write(p, "FLAC")
    with sf.SoundFile(p) as f:
        assert f.samplerate == 44100 and len(f.read()) == 44100
    assert sf.info(p).frames == 44100


def test_opens_wait_for_each_other_but_reads_do_not(tmp_path):
    audio_compat.serialize_soundfile_opens()
    p = str(tmp_path / "a.flac")
    _write(p, "FLAC")
    with sf.SoundFile(p) as held:                        # an open file does not hold the lock
        assert not audio_compat._open_lock.locked()
        held.read(100)
    opened = []
    with audio_compat._open_lock:                        # while one open is in progress...
        t = threading.Thread(target=lambda: opened.append(sf.info(p).frames))
        t.start()
        t.join(0.3)
        assert t.is_alive() and opened == []             # ...another waits
    t.join(10)
    assert opened == [44100]


def test_a_failed_open_releases_the_lock(tmp_path):
    audio_compat.serialize_soundfile_opens()
    with pytest.raises(Exception):
        sf.SoundFile(str(tmp_path / "missing.wav"))
    assert not audio_compat._open_lock.locked()


STRESS = """
import sys, threading
sys.path.insert(0, sys.argv[1])
import audio_compat
audio_compat.serialize_soundfile_opens()
import soundfile as sf
files = sys.argv[2:]
start = threading.Barrier(12)
def work(i):
    start.wait()
    for k in range(10):
        with sf.SoundFile(files[(i + k) % len(files)]) as f:
            f.read(4096)
threads = [threading.Thread(target=work, args=(i,)) for i in range(12)]
[t.start() for t in threads]
[t.join() for t in threads]
print("ok")
"""


def test_first_mp3_opens_from_many_threads_do_not_crash(tmp_path):
    """Fresh processes, 12 threads opening their first MP3 together. Without the lock this
    dies with a bus error in libsndfile's mpeg_init in about one run out of three (macOS arm64)."""
    files = [str(tmp_path / f"{i}.mp3") for i in range(3)]
    try:
        for f in files:
            _write(f, "MP3")
    except Exception as e:
        pytest.skip(f"this libsndfile cannot write MP3: {e}")
    for _ in range(8):
        out = subprocess.run([sys.executable, "-c", STRESS, SIDECAR, *files], capture_output=True, text=True, timeout=120)
        assert out.returncode == 0, f"exit {out.returncode}: {out.stderr[-500:]}"
        assert out.stdout.strip() == "ok"
