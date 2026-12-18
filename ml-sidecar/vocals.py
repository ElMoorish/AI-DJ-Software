"""
Vocal map + instrumental stem for vocal-safe transitions (src-electron/audio/vocals.ts).

Demucs (htdemucs) separates the track once. From the vocal stem we keep, per 100 ms frame,
how loud the vocal is against the whole mix (dB), which tells the mix planner bar by bar where
the track sings. The instrumental (everything but the vocals) is written next to the app's
data as a 16-bit FLAC with exactly the source's timeline, so the renderer can hand vocals over
between two tracks without either one losing its drums or music.

The source is decoded with the same FFmpeg the renderer uses (gapless MP3 trimming included),
so stem frame 0 is the renderer's frame 0. SOC2 Rule 2: fully local; files only in output_dir.
"""
import hashlib
import os
import subprocess
import threading
import time
import uuid
from typing import Callable, Optional

import numpy as np

import structure  # device choice and the shared GPU lock

MODEL_NAME = "htdemucs"
SR = 44100
FRAME_MS = 100
MIN_FREE_VRAM_MB = 2500
FLOOR_DB = -90.0

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
_model_cache: dict[str, object] = {}
_model_lock = threading.Lock()
# One separation at a time: it is the heaviest job the sidecar runs.
_slot = threading.Semaphore(1)


def decode(file_path: str, ffmpeg: str = "ffmpeg") -> np.ndarray:
    """Whole file as float32 stereo (2, n) at 44.1 kHz, decoded like the renderer does."""
    args = [ffmpeg, "-v", "error", "-i", file_path, "-af", f"aresample={SR}",
            "-ac", "2", "-ar", str(SR), "-f", "f32le", "pipe:1"]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.decode(errors='ignore')[-300:]}")
    x = np.frombuffer(proc.stdout[: len(proc.stdout) // 8 * 8], dtype=np.float32)
    return x.reshape(-1, 2).T.copy()


def frame_db(x: np.ndarray, frame: int) -> np.ndarray:
    """RMS level per frame (dBFS) of a (channels, n) signal."""
    n = x.shape[1] // frame
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    y = x[:, : n * frame].reshape(x.shape[0], n, frame)
    ms = np.mean(y.astype(np.float64) ** 2, axis=(0, 2))
    return (10 * np.log10(np.maximum(ms, 10 ** (FLOOR_DB / 10)))).astype(np.float32)


def vocal_map(mix: np.ndarray, vocals: np.ndarray) -> dict:
    """Per-frame vocal level and vocal-to-mix ratio (dB), rounded to 0.5 dB to keep it small."""
    frame = SR * FRAME_MS // 1000
    mix_db, voc_db = frame_db(mix, frame), frame_db(vocals, frame)
    vmr = np.where(mix_db > -60, voc_db - mix_db, -60.0)
    r = lambda a: [round(float(v) * 2) / 2 for v in a]
    return {"frame_ms": FRAME_MS, "vmr_db": r(np.clip(vmr, -60, 6)), "vocal_db": r(voc_db)}


def _model(device: str):
    key = f"{MODEL_NAME}:{device}"
    with _model_lock:
        if key not in _model_cache:
            from demucs.pretrained import get_model
            m = get_model(MODEL_NAME)
            m.eval()
            _model_cache[key] = m.to(device)
        return _model_cache[key]


def separate(mix: np.ndarray, progress: Callable[[str, float], None]) -> tuple[np.ndarray, np.ndarray, str]:
    """(vocals, instrumental, device) for a (2, n) mix at 44.1 kHz."""
    import torch
    from demucs.apply import apply_model

    device, _ = structure.pick_device(MIN_FREE_VRAM_MB)
    for attempt in (device, "cpu") if device != "cpu" else ("cpu",):
        try:
            model = _model(attempt)
            wav = torch.from_numpy(mix)
            ref = wav.mean(0)
            mean, std = ref.mean(), ref.std() + 1e-8
            progress("separating", 20)
            lock = structure._gpu_lock if attempt != "cpu" else threading.Lock()
            with lock, torch.no_grad():
                out = apply_model(model, ((wav - mean) / std)[None], device=attempt,
                                  shifts=0, split=True, overlap=0.25, progress=False)[0]
            out = out * std + mean
            sources = list(model.sources)
            vocals = out[sources.index("vocals")].cpu().numpy()
            # Instrumental = mix − vocals: it adds back to the original exactly, so a hand-over
            # between the mix and its instrumental only ever removes the voice.
            inst = mix - vocals
            if attempt != "cpu":
                structure._empty_gpu_cache()
            return vocals, inst, attempt
        except Exception as e:
            # CUDA: only out of memory retries on the CPU. Apple GPU (MPS): any error does
            # (out of memory, an operator Metal lacks); the CPU gives the same stems.
            if (attempt == "cuda" and isinstance(e, RuntimeError) and structure._is_oom(e)) or attempt == "mps":
                with _model_lock:
                    _model_cache.pop(f"{MODEL_NAME}:{attempt}", None)
                structure._empty_gpu_cache()
                if attempt == "mps":
                    print(f"[vocals] Apple GPU (MPS) failed, retrying on CPU: {e}")
                continue
            raise
    raise RuntimeError("separation failed")


def stem_path(output_dir: str, file_path: str) -> str:
    st = os.stat(file_path)
    h = hashlib.sha1(f"{os.path.abspath(file_path)}|{st.st_size}|{int(st.st_mtime)}".encode()).hexdigest()[:16]
    return os.path.join(output_dir, f"{h}_instrumental.flac")


def analyze(file_path: str, output_dir: str, ffmpeg: str, progress: Callable[[str, float], None]) -> dict:
    import soundfile as sf

    progress("decoding", 5)
    mix = decode(file_path, ffmpeg)
    vocals, inst, device = separate(mix, progress)
    progress("saving", 85)
    os.makedirs(output_dir, exist_ok=True)
    out = stem_path(output_dir, file_path)
    tmp = out + ".part"
    sf.write(tmp, np.clip(inst.T, -1, 1), SR, subtype="PCM_16", format="FLAC")
    os.replace(tmp, out)
    result = vocal_map(mix, vocals)
    result.update(instrumental_path=out, model=MODEL_NAME, device=device,
                  duration_ms=round(mix.shape[1] / SR * 1000))
    return result


def status() -> dict:
    try:
        import demucs  # noqa: F401
        installed = True
    except Exception:
        installed = False
    return {"installed": installed, "model": MODEL_NAME, "min_free_vram_mb": MIN_FREE_VRAM_MB}


def start_job(file_path: str, output_dir: str, ffmpeg: str) -> str:
    job_id = uuid.uuid4().hex
    job = {"job_id": job_id, "status": "queued", "stage": "queued", "percent": 0.0,
           "result": None, "error": None, "created": time.time()}
    with _jobs_lock:
        for k in [k for k, j in _jobs.items() if time.time() - j["created"] > 3600]:
            del _jobs[k]
        _jobs[job_id] = job

    def progress(stage: str, pct: float) -> None:
        job["stage"], job["percent"] = stage, round(float(pct), 1)

    def run() -> None:
        with _slot:
            job["status"] = "running"
            try:
                job["result"] = analyze(file_path, output_dir, ffmpeg, progress)
                job["status"] = "done"
            except ImportError:
                job["status"], job["error"] = "error", "demucs not installed (pip install demucs)"
            except Exception as e:
                job["status"], job["error"] = "error", str(e)

    threading.Thread(target=run, daemon=True, name=f"vocals-{job_id[:8]}").start()
    return job_id


def get_job(job_id: str) -> Optional[dict]:
    with _jobs_lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None
