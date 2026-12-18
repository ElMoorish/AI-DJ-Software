# mlsidecar.spec — PyInstaller spec for the AI DJ ML sidecar (the FastAPI server in main.py).
#
#   python ml-sidecar/prefetch_models.py      # Demucs + Beat This! weights → ml-sidecar/torch_hub
#   pyinstaller --noconfirm ml-sidecar/mlsidecar.spec
#
# Output: ml-sidecar/dist/mlsidecar/mlsidecar.exe (+ _internal/). electron-builder copies the folder
# to resources/mlsidecar/, where src-electron/main.ts starts it. PyTorch is the CPU build
# (ml-sidecar/requirements-release.txt).

import os
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

SCRIPT_DIR = os.path.dirname(os.path.abspath(SPEC))
MODELS_DIR = os.path.join(SCRIPT_DIR, 'models')
HUB_DIR = os.path.join(SCRIPT_DIR, 'torch_hub')

datas, binaries, hiddenimports = [], [], []

# ONNX models (genre / mood / embeddings), when present.
if os.path.isdir(MODELS_DIR):
    for f in os.listdir(MODELS_DIR):
        if f.endswith('.onnx') or f == 'manifest.json':
            datas.append((os.path.join(MODELS_DIR, f), 'models'))

# PyTorch weights (main.py points TORCH_HOME here when frozen).
if not os.path.isdir(os.path.join(HUB_DIR, 'hub', 'checkpoints')):
    raise SystemExit('ml-sidecar/torch_hub/hub/checkpoints is missing: run python ml-sidecar/prefetch_models.py first')
datas.append((HUB_DIR, 'torch_hub'))

for pkg in ('demucs', 'beat_this', 'rotary_embedding_torch', 'librosa', 'soxr', 'julius', 'openunmix', 'dora', 'lameenc'):
    try:
        d, b, h = collect_all(pkg)
        datas += d; binaries += b; hiddenimports += h
    except Exception as e:
        print(f'[spec] {pkg}: {e}')

datas += collect_data_files('transformers', include_py_files=False)
hiddenimports += [
    *collect_submodules('uvicorn'),
    'onnxruntime', 'onnxruntime.capi._pybind_state',
    'soundfile', 'scipy.signal', 'scipy.ndimage',
    'sklearn.utils._typedefs',
    'acoustid',
    # sidecar modules imported lazily or by name
    'audio_compat', 'features', 'genre_infer', 'mood', 'embeddings', 'fingerprint', 'stems', 'structure', 'vocals',
    'train_specialist_ast',
]

a = Analysis(
    [os.path.join(SCRIPT_DIR, 'main.py')],
    pathex=[SCRIPT_DIR],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tensorflow', 'keras', 'matplotlib', 'IPython', 'jupyter', 'notebook', 'torchvision', 'essentia', 'madmom'],
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='mlsidecar',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,          # UPX corrupts torch DLLs
    console=True,       # Electron reads its stdout/stderr (and hides the window)
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='mlsidecar',
)
