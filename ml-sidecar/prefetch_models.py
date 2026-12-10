"""
Downloads the PyTorch weights the sidecar needs into ml-sidecar/torch_hub/ (TORCH_HOME), so the
packaged sidecar ships them (mlsidecar.spec) and never downloads on a user's PC:
  - Demucs htdemucs (vocal maps + instrumental stems, vocals.py)
  - Beat This! final0 (beats and downbeats, structure.py)

    python ml-sidecar/prefetch_models.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.join(HERE, "torch_hub")
os.environ["TORCH_HOME"] = HUB


def main() -> int:
    import torch

    os.makedirs(HUB, exist_ok=True)
    print(f"TORCH_HOME = {torch.hub.get_dir()}")

    from demucs.pretrained import get_model
    get_model("htdemucs")
    print("Demucs htdemucs: ok")

    from beat_this.inference import Audio2Beats
    Audio2Beats(checkpoint_path="final0", device="cpu")
    print("Beat This! final0: ok")

    ckpts = os.path.join(torch.hub.get_dir(), "checkpoints")  # TORCH_HOME/hub/checkpoints
    for f in sorted(os.listdir(ckpts)):
        print(f"  {f}  {os.path.getsize(os.path.join(ckpts, f)) / 2**20:.0f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
