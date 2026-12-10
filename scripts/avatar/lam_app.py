"""
fal Serverless app: one photo -> LAM "chatting avatar" zip.

LAM (github.com/aigc3d/LAM) turns one frontal photo into an animatable Gaussian
head. Its Gradio demo (app_lam.py, "Export ZIP file for Chatting Avatar") writes
a zip that the browser renderer `gaussian-splat-renderer-for-lam` loads:

    <name>.zip
      <name>/                 <- exactly one directory entry
        offset.ply            canonical Gaussians (20,018 points)
        skin.glb              FLAME head + 51 ARKit morph targets + skeleton
        animation.glb         idle/speak/think clips (copied from LAM's template)
        vertex_order.json     20,018 vertex indices sorted by height

This file drives the same steps headlessly (no Gradio) on a fal GPU:

    photo -> VHAP FLAME tracking (crop, matting, landmarks, shape fit)
          -> LAM-20K forward pass (canonical Gaussians only, no video render)
          -> FLAME shaped mesh -> FBX template -> Blender -> skin.glb
          -> zip -> fal storage URL

Usage: do not call this directly; run `scripts/avatar/generate.py`, which
starts this app as a temporary ("ephemeral") private fal app, sends one photo,
downloads the zip and shuts the app down again. See README.md.

    python scripts/avatar/lam_app.py --print-dockerfile   # the image, for other GPU hosts

Everything that runs remotely is defined in this one file on purpose: fal pickles
the app class together with this module, so helper functions here travel with it.
"""

# No `from __future__ import annotations` here: fal pickles this module by value and
# only copies globals that function *code* references, so string annotations such as
# "AvatarInput" could not be resolved on the runner and FastAPI would fail to build
# the endpoint. Real annotation objects travel with the pickled functions.
import os
import time
from pathlib import Path
from typing import Any, Optional

import fal
from fal.container import ContainerImage
from pydantic import BaseModel, Field

# --------------------------------------------------------------------------
# Pinned upstream inputs (bump deliberately; every value was checked 2026-11-07)
# --------------------------------------------------------------------------
LAM_REPO = "https://github.com/aigc3d/LAM.git"
LAM_COMMIT = "339573649dd93df4cba8093a964e85a80d1b61f3"  # "Create LICENSE_WEIGHT", 2026-06-10

LAM_20K_REPO = "3DAIGC/LAM-20K"
LAM_20K_REV = "a710cd3c40c86ffe3fc572e895ed12f3ead47289"
LAM_ASSETS_REPO = "3DAIGC/LAM-assets"
LAM_ASSETS_REV = "284d3198e8a89cefba386ef83cb5f19034ff3910"
# thirdparty_models.tar = FLAME 2023 files + VGGHead / StyleMatte / FaceBoxes / landmark models
THIRDPARTY_TAR = "thirdparty_models.tar"
THIRDPARTY_TAR_SHA256 = "2ac5eba7c1abca0ab6c682ad900ddb8819b713506043b04874599c82572931c8"

OSS = "https://virutalbuy-public.oss-cn-hangzhou.aliyuncs.com/share/aigc3d/data/LAM"
SAMPLE_OAC_URL = f"{OSS}/sample_oac.tar"  # template_file.fbx + animation.glb
SAMPLE_OAC_SHA256 = "5b69908f159ad9c8b966c2d4b24f9c5a0f84f3535dbf6100ed269f708886a19d"
FBX_WHEEL = "fbx-2020.3.4-cp310-cp310-manylinux1_x86_64.whl"  # Autodesk FBX SDK, built by the LAM team
FBX_WHEEL_SHA256 = "e3ecbad4f2364a8a02a46897109b9ad1a7c8931e1e60e4fe8f64ea2bba3e5252"
BLENDER_URL = "https://download.blender.org/release/Blender4.0/blender-4.0.2-linux-x64.tar.xz"
BLENDER_SHA256 = "5583a5588736da8858c522ef17fff5d73be59c47a6fe91ad29c6f3263e22086a"
CHUMPY_WHEEL = (
    "https://huggingface.co/spaces/3DAIGC/LAM/resolve/main/wheels/chumpy-0.70-py3-none-any.whl"
    "#sha256=2039e1f3da6222c4388ad783a36888be0dadb2dcc24320a50c0429ec8afe7933"
)
DIFF_GAUSSIAN_RASTERIZATION = (
    "git+https://github.com/ashawkey/diff-gaussian-rasterization@8829d14f814fccdaf840b7b0f3021a616583c0a1"
)
NVDIFFRAST = "git+https://github.com/NVlabs/nvdiffrast@v0.4.0"
FAL_VERSION = "1.84.0"  # keep equal to the local `fal` used by generate.py

# Python deps of the LAM code path we run (static import scan of LAM @ LAM_COMMIT).
# Versions follow LAM's requirements.txt / its HF Space where they pin, and were
# resolved together (uv, Python 3.10, linux x86_64) before being written here.
# Deliberately left out: gradio, tensorflow, jax, face-detection-tflite, rembg
# (only used by the Gradio UI, iris landmarks or mask-less input, all unused here).
LAM_PY_DEPS = [
    "numpy==1.23.0",
    "scipy==1.11.4",  # LAM uses scipy.integrate.simps (removed in 1.14)
    "omegaconf==2.3.0",
    "transformers==4.41.2",
    "huggingface_hub==0.23.2",
    "diffusers==0.30.3",
    "accelerate==0.34.2",
    "safetensors==0.4.5",
    "trimesh==4.4.9",
    "opencv-python-headless==4.11.0.86",
    "scikit-image==0.20.0",
    "pillow==10.4.0",
    "imageio==2.35.1",
    "einops==0.8.0",
    "plyfile==1.1",
    "jaxtyping==0.2.38",
    "typeguard==4.4.1",
    "loguru==0.7.3",
    "tyro==0.9.17",
    "PyYAML==6.0.1",
    "tqdm==4.66.4",
    "matplotlib==3.8.4",
    "pandas==2.2.3",
    "tensorboard==2.21.0",  # VHAP's tracker imports torch.utils.tensorboard
    "Cython==3.0.11",
    "ninja==1.11.1.1",
    "iopath==0.1.10",
    "setuptools==74.0.0",
    # imported (not used) via lam.runners.infer.__init__ when head_utils is imported:
    "PyMCubes==0.1.6",
    "moviepy==1.0.3",
    "megfile==4.1.0.post2",
]

LAM_ROOT = "/opt/LAM"
BLENDER_BIN = "/opt/blender/blender"
DATA_CACHE = "/data/lam-avatar"  # fal's persistent volume; weights survive between runs
TMP_CACHE = "/tmp/lam-avatar-cache"  # fallback if /data is not mounted

# Expected structure of a good export (matches OpenAvatarChat's lam_samples/*.zip)
N_GAUSSIANS = 20018
N_MORPH_TARGETS = 51
N_ANIMATION_CLIPS = 12
REQUIRED_FILES = ("offset.ply", "skin.glb", "animation.glb", "vertex_order.json")


def _q(items: list[str]) -> str:
    return " ".join(f'"{i}"' for i in items)


DOCKERFILE = f"""
FROM nvidia/cuda:12.1.1-devel-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \\
    TORCH_CUDA_ARCH_LIST="8.0;8.6;8.9;9.0+PTX" MAX_JOBS=4 FORCE_CUDA=1

RUN apt-get update && apt-get install -y --no-install-recommends \\
        python3.10 python3.10-dev python3-pip git curl ca-certificates xz-utils zip unzip \\
        build-essential libgl1 libegl1 libglib2.0-0 libsm6 libice6 libx11-6 libxext6 \\
        libxrender1 libxi6 libxxf86vm1 libxfixes3 libxkbcommon0 libgomp1 \\
    && rm -rf /var/lib/apt/lists/* \\
    && ln -sf /usr/bin/python3.10 /usr/bin/python3 && ln -sf /usr/bin/python3.10 /usr/bin/python

RUN python -m pip install --upgrade pip==24.2 setuptools==74.0.0 wheel==0.44.0

# PyTorch 2.4.0 + CUDA 12.1 (the stack of LAM's own Hugging Face Space)
RUN pip install torch==2.4.0 torchvision==0.19.0 --index-url https://download.pytorch.org/whl/cu121

RUN pip install {_q(LAM_PY_DEPS)} "{CHUMPY_WHEEL}" "fal=={FAL_VERSION}"

# Prebuilt PyTorch3D for py3.10 / cu121 / torch 2.4.0
RUN pip install --no-deps --no-index pytorch3d==0.7.8 \\
        -f https://dl.fbaipublicfiles.com/pytorch3d/packaging/wheels/py310_cu121_pyt240/download.html

# CUDA extensions, compiled for A100 (8.0), A10/3090 (8.6), L40/4090 (8.9), H100 (9.0)
RUN pip install --no-build-isolation "{DIFF_GAUSSIAN_RASTERIZATION}"
RUN pip install --no-build-isolation "{NVDIFFRAST}"

# Autodesk FBX SDK python wheel (cp310) used by LAM's skin.glb export
RUN curl -fsSL -o /tmp/{FBX_WHEEL} "{OSS}/{FBX_WHEEL}" \\
    && echo "{FBX_WHEEL_SHA256}  /tmp/{FBX_WHEEL}" | sha256sum -c - \\
    && pip install /tmp/{FBX_WHEEL} && rm /tmp/{FBX_WHEEL}

# Blender 4.0.2 (headless FBX -> GLB conversion and vertex order)
RUN curl -fsSL -o /tmp/blender.tar.xz "{BLENDER_URL}" \\
    && echo "{BLENDER_SHA256}  /tmp/blender.tar.xz" | sha256sum -c - \\
    && mkdir -p /opt/blender && tar -xJf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \\
    && rm /tmp/blender.tar.xz && {BLENDER_BIN} --background --version

# LAM source at a fixed commit, its Cython NMS extension, and the chat-avatar template
RUN git clone {LAM_REPO} {LAM_ROOT} && cd {LAM_ROOT} && git checkout {LAM_COMMIT} \\
    && cd external/landmark_detection/FaceBoxesV2/utils && python build.py build_ext --inplace
RUN curl -fsSL -o /tmp/sample_oac.tar "{SAMPLE_OAC_URL}" \\
    && echo "{SAMPLE_OAC_SHA256}  /tmp/sample_oac.tar" | sha256sum -c - \\
    && tar -xf /tmp/sample_oac.tar -C {LAM_ROOT}/assets/ && rm /tmp/sample_oac.tar

# Import smoke test at build time (free) instead of on a billed GPU runner.
# libcuda is only a stub here (no driver during the build).
RUN mkdir -p /tmp/cuda-stub && ln -sf /usr/local/cuda/lib64/stubs/libcuda.so /tmp/cuda-stub/libcuda.so.1 \\
    && cd {LAM_ROOT} && LD_LIBRARY_PATH=/tmp/cuda-stub:$LD_LIBRARY_PATH python -c "\\
import fbx, chumpy, pytorch3d.ops, diff_gaussian_rasterization, nvdiffrast.torch, torch.utils.tensorboard; \\
from external.landmark_detection.FaceBoxesV2.utils.nms.cpu_nms import cpu_nms; \\
import tools.flame_tracking_single_image, lam.models, lam.runners.infer.head_utils; \\
import tools.generateARKITGLBWithBlender, vhap.model.tracker, vhap.util.render_nvdiffrast; \\
print('LAM import smoke test OK')" \\
    && rm -rf /tmp/cuda-stub

RUN pip install "fal=={FAL_VERSION}"
"""


# --------------------------------------------------------------------------
# API schema
# --------------------------------------------------------------------------
class AvatarInput(BaseModel):
    image_url: str = Field(
        description="Photo of one person: frontal, neutral expression, even light, JPEG or PNG.",
    )
    name: str = Field(
        default="avatar",
        pattern=r"^[A-Za-z0-9_-]{1,64}$",
        description="Folder name inside the zip and the zip file name.",
    )


class AvatarOutput(BaseModel):
    zip_url: str = Field(description="fal storage URL of <name>.zip")
    zip_bytes: int
    preview_url: Optional[str] = Field(None, description="The matted 1:1 crop LAM actually used")
    files: dict[str, int] = Field(description="File sizes inside the zip")
    checks: dict[str, Any] = Field(description="Structure checks run on the zip before upload")
    gpu: str
    cold_start: bool = Field(description="True if this request paid for the runner's setup()")
    setup_seconds: float
    timings: dict[str, float]


# --------------------------------------------------------------------------
# Helpers (run on the GPU runner)
# --------------------------------------------------------------------------
def _sha256(path: Path) -> str:
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _cache_root() -> Path:
    for candidate in (DATA_CACHE, TMP_CACHE):
        try:
            p = Path(candidate)
            p.mkdir(parents=True, exist_ok=True)
            probe = p / f".probe-{os.getpid()}"
            probe.write_text("ok")
            probe.unlink()
            return p
        except OSError:
            continue
    raise RuntimeError("no writable cache directory")


def _glb_json(data: bytes) -> dict:
    import json
    import struct

    magic, _version, _length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError("not a GLB file")
    chunk_len, chunk_type = struct.unpack_from("<I4s", data, 12)
    if chunk_type != b"JSON":
        raise ValueError("GLB first chunk is not JSON")
    return json.loads(data[20 : 20 + chunk_len])


def inspect_avatar_zip(zip_path: str) -> dict:
    """Structure checks shared with generate.py's local validator (kept in sync by hand)."""
    import json
    import zipfile

    report: dict = {"errors": [], "warnings": []}
    with zipfile.ZipFile(zip_path) as z:
        infos = z.infolist()
        dirs = [i.filename for i in infos if i.is_dir()]
        report["directory_entries"] = dirs
        if len(dirs) != 1:
            report["errors"].append(f"expected exactly 1 directory entry, found {len(dirs)}: {dirs}")
            return report
        folder = dirs[0]
        report["folder"] = folder.rstrip("/")
        files = {i.filename[len(folder):]: i for i in infos if not i.is_dir()}
        outside = [i.filename for i in infos if not i.filename.startswith(folder)]
        if outside:
            report["errors"].append(f"entries outside {folder}: {outside}")
        report["files"] = {k: v.file_size for k, v in files.items()}
        for req in REQUIRED_FILES:
            if req not in files:
                report["errors"].append(f"missing {folder}{req}")
        extras = sorted(set(files) - set(REQUIRED_FILES))
        if extras:
            report["warnings"].append(f"extra files (ignored by the renderer): {extras}")
        if report["errors"]:
            return report

        ply = z.read(folder + "offset.ply")
        header = ply[: ply.find(b"end_header") + 10].decode("ascii", "replace")
        n_vertex = next((int(l.split()[-1]) for l in header.splitlines() if l.startswith("element vertex")), -1)
        props = [l.split()[-1] for l in header.splitlines() if l.startswith("property")]
        report["ply_vertices"] = n_vertex
        report["ply_properties"] = len(props)
        if "binary_little_endian" not in header:
            report["errors"].append("offset.ply is not binary_little_endian")
        if n_vertex != N_GAUSSIANS:
            report["errors"].append(f"offset.ply has {n_vertex} vertices, expected {N_GAUSSIANS}")

        skin = _glb_json(z.read(folder + "skin.glb"))
        meshes = skin.get("meshes", [])
        names = (meshes[0].get("extras") or {}).get("targetNames", []) if meshes else []
        prim = meshes[0]["primitives"][0] if meshes else {}
        n_targets = len(prim.get("targets", []))
        n_verts = skin["accessors"][prim["attributes"]["POSITION"]]["count"] if prim else -1
        report["skin_morph_targets"] = n_targets
        report["skin_vertices"] = n_verts
        report["skin_has_skeleton"] = bool(skin.get("skins"))
        report["skin_target_names"] = names
        if n_targets != N_MORPH_TARGETS:
            report["errors"].append(f"skin.glb has {n_targets} morph targets, expected {N_MORPH_TARGETS}")
        if n_verts != N_GAUSSIANS:
            report["errors"].append(f"skin.glb has {n_verts} vertices, expected {N_GAUSSIANS}")
        if not skin.get("skins"):
            report["errors"].append("skin.glb has no skin/skeleton")

        anim = _glb_json(z.read(folder + "animation.glb"))
        clips = [a.get("name") for a in anim.get("animations", [])]
        report["animation_clips"] = clips
        if len(clips) != N_ANIMATION_CLIPS:
            report["errors"].append(f"animation.glb has {len(clips)} clips, expected {N_ANIMATION_CLIPS}")

        order = json.loads(z.read(folder + "vertex_order.json"))
        report["vertex_order_len"] = len(order)
        if sorted(order) != list(range(N_GAUSSIANS)):
            report["errors"].append("vertex_order.json is not a permutation of 0..20017")
    return report


def write_avatar_zip(folder: Path, zip_path: Path) -> None:
    """Zip `folder` as <folder.name>/ with one explicit directory entry first.

    The renderer takes the folder name from the LAST directory entry and its
    JSZip does not create implicit folders, so the directory entry is required.
    This is what LAM's `patoolib.create_archive(..., program='zip')` produces.
    """
    import zipfile

    name = folder.name
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.writestr(zipfile.ZipInfo(f"{name}/"), b"")
        for fname in REQUIRED_FILES:
            z.write(folder / fname, arcname=f"{name}/{fname}")


# --------------------------------------------------------------------------
# The app
# --------------------------------------------------------------------------
class LamAvatar(fal.App):
    app_name = "lam-avatar"
    app_auth = "private"  # never public: a public URL would let anyone spend on this account
    image = ContainerImage.from_dockerfile_str(DOCKERFILE)
    # Cheapest first. All have >= 40 GB VRAM. RTX PRO 6000 / B200 are left out:
    # Blackwell (sm_100/sm_120) needs CUDA >= 12.8, this stack is CUDA 12.1.
    machine_type = ["GPU-A100", "GPU-L40", "GPU-H100"]
    min_concurrency = 0
    max_concurrency = 1
    max_multiplexing = 1
    keep_alive = 10  # seconds of billed idle time after the last request
    startup_timeout = 1800  # first run downloads ~4.5 GB of weights into /data
    request_timeout = 1200

    # ---- lifecycle -------------------------------------------------------
    def setup(self) -> None:
        import sys

        t0 = time.time()
        self.cold_start_pending = True
        os.environ.setdefault("NUMBA_THREADING_LAYER", "omp")
        cache = _cache_root()
        os.environ["TORCH_HOME"] = str(cache / "torch")  # DINOv2 backbone download (~1.2 GB) is cached here
        os.chdir(LAM_ROOT)  # LAM uses paths relative to the repo root everywhere
        if LAM_ROOT not in sys.path:
            sys.path.insert(0, LAM_ROOT)

        self.weights_dir = self._fetch_weights(cache)
        self._load_models()
        import torch

        self.gpu = torch.cuda.get_device_name(0)
        self.setup_seconds = round(time.time() - t0, 1)
        print(f"[lam-avatar] setup done in {self.setup_seconds}s on {self.gpu}, cache={cache}")

    def _fetch_weights(self, cache: Path) -> Path:
        import shutil
        import tarfile
        import uuid

        from huggingface_hub import hf_hub_download

        t0 = time.time()
        weights = cache / f"lam-20k-{LAM_20K_REV[:12]}"
        for fname in ("model.safetensors", "config.json"):
            hf_hub_download(LAM_20K_REPO, fname, revision=LAM_20K_REV, local_dir=str(weights))

        models = cache / f"thirdparty-{THIRDPARTY_TAR_SHA256[:12]}"
        if not (models / ".complete").exists():
            dl = cache / "downloads"
            tar_path = Path(
                hf_hub_download(LAM_ASSETS_REPO, THIRDPARTY_TAR, revision=LAM_ASSETS_REV, local_dir=str(dl))
            )
            digest = _sha256(tar_path)
            if digest != THIRDPARTY_TAR_SHA256:
                raise RuntimeError(f"{THIRDPARTY_TAR} sha256 mismatch: {digest}")
            tmp = cache / f"tmp-{uuid.uuid4().hex}"
            tmp.mkdir()
            with tarfile.open(tar_path) as tf:
                if hasattr(tarfile, "data_filter"):
                    tf.extractall(tmp, filter="data")
                else:  # pragma: no cover - old Python without extraction filters
                    tf.extractall(tmp)
            (tmp / ".complete").write_text(THIRDPARTY_TAR_SHA256)
            if models.exists():
                shutil.rmtree(models)
            os.rename(tmp, models)
            shutil.rmtree(dl, ignore_errors=True)

        link = Path(LAM_ROOT) / "model_zoo"
        if link.is_symlink() or link.exists():
            if link.is_symlink():
                link.unlink()
            else:
                shutil.rmtree(link)
        link.symlink_to(models / "model_zoo", target_is_directory=True)
        print(f"[lam-avatar] weights ready in {time.time() - t0:.1f}s")
        return weights

    def _load_models(self) -> None:
        import argparse

        import torch
        from omegaconf import OmegaConf
        from safetensors.torch import load_file

        from lam.models import ModelLAM
        from tools.flame_tracking_single_image import FlameTrackingSingleImage

        t0 = time.time()
        cfg = OmegaConf.load("./configs/inference/lam-20k-8gpu.yaml")
        self.source_size = int(cfg.dataset.source_image_res)  # 512

        # == app_lam._build_model
        model = ModelLAM(**cfg.model)
        ckpt = load_file(str(self.weights_dir / "model.safetensors"), device="cpu")
        state = model.state_dict()
        loaded, skipped = 0, []
        for k, v in ckpt.items():
            if k in state and state[k].shape == v.shape:
                state[k].copy_(v)
                loaded += 1
            else:
                skipped.append(k)
        if skipped:
            print(f"[lam-avatar] WARN {len(skipped)} checkpoint tensors not loaded, e.g. {skipped[:5]}")
        print(f"[lam-avatar] loaded {loaded}/{len(state)} tensors")
        self.lam = model.to("cuda").eval()
        del ckpt

        # == app_lam.launch_gradio_app; args passed explicitly so argparse never reads sys.argv
        args = argparse.Namespace(output_dir="output", config_name="alignment", blender_path=BLENDER_BIN)
        self.tracker = FlameTrackingSingleImage(
            output_dir="output/tracking",
            alignment_model_path="./model_zoo/flame_tracking_models/68_keypoints_model.pkl",
            vgghead_model_path="./model_zoo/flame_tracking_models/vgghead/vgg_heads_l.trcd",
            human_matting_path="./model_zoo/flame_tracking_models/matting/stylematte_synth.pt",
            facebox_model_path="./model_zoo/flame_tracking_models/FaceBoxesV2.pth",
            detect_iris_landmarks=False,
            args=args,
        )
        torch.cuda.empty_cache()
        print(f"[lam-avatar] models loaded in {time.time() - t0:.1f}s")

    # ---- request ---------------------------------------------------------
    @fal.endpoint("/")
    def generate(self, input: AvatarInput) -> AvatarOutput:
        import shutil
        import tempfile

        from fastapi import HTTPException
        from PIL import Image as PILImage
        from PIL import ImageOps

        from fal.toolkit import File, download_file

        cold = self.cold_start_pending
        self.cold_start_pending = False
        timings: dict[str, float] = {}
        t_all = t = time.time()

        def lap(key: str) -> None:
            nonlocal t
            timings[key] = round(time.time() - t, 2)
            t = time.time()

        work = Path(tempfile.mkdtemp(prefix="lam-", dir="/tmp"))
        try:
            src = download_file(input.image_url, work / "input", filesize_limit=40)
            raw = work / "raw.png"
            with PILImage.open(src) as im:
                im = ImageOps.exif_transpose(im).convert("RGB")
                if min(im.size) < 256:
                    raise HTTPException(422, f"photo is too small ({im.size[0]}x{im.size[1]})")
                im.save(raw)
            lap("download")

            export_dir = self._track(raw, work / "tracking", lap)
            image_path = export_dir / "images" / "00000_00.png"
            mask_path = export_dir / "fg_masks" / "00000_00.png"

            gs, betas, image_t = self._infer_canonical(image_path, mask_path)
            lap("lam_forward")

            out_dir = work / "oac" / input.name
            self._export(gs, betas, out_dir)
            lap("export_glb")

            zip_path = work / f"{input.name}.zip"
            write_avatar_zip(out_dir, zip_path)
            report = inspect_avatar_zip(str(zip_path))
            if report["errors"]:
                raise HTTPException(500, f"exported zip failed checks: {report['errors']}")
            lap("zip_and_check")

            zip_file = File.from_path(str(zip_path), content_type="application/zip")
            preview_url = None
            try:
                preview = work / "preview.png"
                PILImage.fromarray(
                    (image_t[0].permute(1, 2, 0).clamp(0, 1).cpu().numpy() * 255).astype("uint8")
                ).save(preview)
                preview_url = File.from_path(str(preview), content_type="image/png").url
            except Exception as exc:  # preview is optional
                print(f"[lam-avatar] preview upload skipped: {exc}")
            lap("upload")
            timings["total"] = round(time.time() - t_all, 2)

            checks = {k: v for k, v in report.items() if k not in ("files", "skin_target_names")}
            return AvatarOutput(
                zip_url=zip_file.url,
                zip_bytes=zip_path.stat().st_size,
                preview_url=preview_url,
                files=report["files"],
                checks=checks,
                gpu=self.gpu,
                cold_start=cold,
                setup_seconds=self.setup_seconds,
                timings=timings,
            )
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _track(self, raw: Path, out: Path, lap) -> Path:
        """VHAP single-image FLAME tracking (== app_lam core_fn, steps 1-3)."""
        from fastapi import HTTPException

        tr = self.tracker
        # FlameTrackingSingleImage fixes its folders in __init__; point them at this request's
        # folder so runs never see each other's files (export() picks the newest tracking dir).
        tr.output_dir = str(out)
        tr.output_preprocess = str(out / "preprocess")
        tr.output_tracking = str(out / "tracking")
        tr.output_export = str(out / "export")
        try:
            rc = tr.preprocess(str(raw))
        except (UnboundLocalError, NameError) as exc:  # FaceBoxes found no face -> landmarks unset
            raise HTTPException(422, f"no face found for landmarks ({exc})")
        if rc != 0:
            raise HTTPException(422, "no head detected in the photo (VGGHead); use a clear frontal photo")
        lap("track_preprocess")
        if tr.optimize() != 0:
            raise HTTPException(500, "FLAME tracking optimisation failed")
        lap("track_optimize")
        rc, export_dir = tr.export()
        if rc != 0:
            raise HTTPException(500, "FLAME tracking export failed")
        lap("track_export")
        return Path(export_dir)

    def _infer_canonical(self, image_path: Path, mask_path: Path):
        """LAM forward pass up to the canonical Gaussians.

        Same calls and arguments as app_lam core_fn + ModelLAM.infer_single_view, minus
        the per-frame animation renders and the mp4, which the zip export does not use.
        """
        import math

        import torch
        from einops import rearrange

        from lam.runners.infer.head_utils import preprocess_image

        image, _, _, shape_param = preprocess_image(
            str(image_path), mask_path=str(mask_path), intr=None, pad_ratio=0, bg_color=1.0,
            max_tgt_size=None, aspect_standard=1.0, enlarge_ratio=[1.0, 1.0],
            render_tgt_size=self.source_size, multiply=14, need_mask=True, get_shape_param=True,
        )
        with torch.no_grad():
            img = image.to("cuda", torch.float32)  # [1, 3, H, W]
            betas = shape_param.unsqueeze(0).to("cuda")  # [1, n_shape]
            flame_params = {"betas": betas}
            renderer = self.lam.renderer
            query_points, flame_params = renderer.get_query_points(flame_params, device=img.device)
            latent_points, image_feats = self.lam.forward_latent_points(img, camera=None, query_points=query_points)
            image_feats_bchw = rearrange(image_feats, "b (h w) c -> b c h w", h=int(math.sqrt(image_feats.shape[1])))
            gs_list, _, _, _ = renderer.forward_gs(
                gs_hidden_features=latent_points,
                query_points=query_points,
                flame_data=flame_params,
                additional_features={"image_feats": image_feats, "image": img, "image_feats_bchw": image_feats_bchw},
            )
        return gs_list[0], betas, image

    def _export(self, gs, betas, out_dir: Path) -> None:
        """== app_lam core_fn `if enable_oac_file:` block (zip step done separately)."""
        import shutil

        from tools.generateARKITGLBWithBlender import generate_glb

        out_dir.mkdir(parents=True, exist_ok=True)
        head_obj = self.lam.renderer.flame_model.save_shaped_mesh(betas, fd=str(out_dir))
        gs.save_ply(str(out_dir / "offset.ply"), rgb2sh=False, offset2xyz=True)
        generate_glb(
            input_mesh=Path(head_obj),
            template_fbx=Path("./assets/sample_oac/template_file.fbx"),
            output_glb=out_dir / "skin.glb",
            blender_exec=Path(BLENDER_BIN),
        )
        shutil.copy("./assets/sample_oac/animation.glb", out_dir / "animation.glb")
        os.remove(head_obj)


if __name__ == "__main__":
    import sys

    if "--print-dockerfile" in sys.argv:
        print(DOCKERFILE.strip())
    else:
        print(__doc__)
