"""
Workarounds for the audio libraries the sidecar decodes with.

libsndfile (bundled with `soundfile`) sets up its MP3 decoder (mpg123) the first time an MP3
is opened, without a lock. The sidecar analyses several tracks at once, so two threads can
open their first MP3 at the same moment, and the process dies with a bus error inside
`mpeg_init` (seen on macOS; every request after it fails with "connection refused").
`serialize_soundfile_opens()` makes opening a file a one-at-a-time step. Reading and decoding
stay parallel: only the open, a few milliseconds, takes the lock.
"""
import threading

_open_lock = threading.Lock()
_installed = False


def serialize_soundfile_opens() -> bool:
    """Idempotent. Returns False when `soundfile` is not installed."""
    global _installed
    if _installed:
        return True
    try:
        import soundfile
    except Exception:
        return False
    original = soundfile.SoundFile.__init__

    def __init__(self, *args, **kwargs):
        with _open_lock:
            original(self, *args, **kwargs)

    __init__.__wrapped__ = original
    soundfile.SoundFile.__init__ = __init__
    _installed = True
    return True
