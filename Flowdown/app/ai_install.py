"""Optional pinned Real-ESRGAN module. No Python/CUDA runtime required."""

import hashlib
import json
import os
import pathlib
import shutil
import tempfile
import threading
import urllib.request
import uuid
import zipfile
from video_edit import Cancelled

VERSION = "realesrgan-20220424"
RELEASE = json.loads(
    (pathlib.Path(__file__).with_name("ai_release.json")).read_text(encoding="utf-8")
)
LOCK = threading.Lock()


def platform_name():
    return "windows" if os.name == "nt" else "ubuntu"


def module_dir(state):
    return pathlib.Path(state) / "ai" / VERSION


def digest(path, cancel=None):
    h = hashlib.sha256()
    with pathlib.Path(path).open("rb") as f:
        while block := f.read(1024 * 1024):
            if cancel is not None and cancel.is_set():
                raise Cancelled("İşlem iptal edildi.")
            h.update(block)
    return h.hexdigest()


def verify(folder, cancel=None):
    folder = pathlib.Path(folder)
    spec = RELEASE[platform_name()]
    for name, expected in spec["files"].items():
        path = folder / name
        if not path.is_file() or path.is_symlink() or digest(path, cancel) != expected:
            raise ValueError(
                "AI modülü eksik veya değiştirilmiş. AI modülünü indir / onar düğmesini kullan."
            )
    return folder / ("realesrgan-ncnn-vulkan.exe" if os.name == "nt" else "realesrgan-ncnn-vulkan")


def present(state):
    return (module_dir(state) / "installed.json").is_file()


def install(state, cancel=None, progress=lambda value, message: None, archive=None):
    cancel = cancel or threading.Event()
    if not LOCK.acquire(blocking=False):
        raise ValueError("Başka bir AI kurulumu devam ediyor.")
    try:
        final = module_dir(state)
        final.parent.mkdir(parents=True, exist_ok=True)
        platform = platform_name()
        spec = RELEASE[platform]
        if shutil.disk_usage(final.parent).free < 300 * 1024**2:
            raise ValueError("Model kurulumu için en az 300 MB boş alan gerekli.")
        with tempfile.TemporaryDirectory(prefix=".ai-install-", dir=final.parent) as staging:
            staging = pathlib.Path(staging)
            package = pathlib.Path(archive) if archive else staging / "module.zip"
            if not archive:
                url = f"https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-{platform}.zip"
                progress(0, "AI modülü resmi kaynaktan indiriliyor…")
                total = 0
                with (
                    urllib.request.urlopen(
                        urllib.request.Request(url, headers={"User-Agent": "AkisIndir/1.9"}),
                        timeout=15,
                    ) as response,
                    package.open("xb") as f,
                ):
                    if not response.geturl().startswith("https://"):
                        raise ValueError("Güvenli indirme bağlantısı kurulamadı.")
                    while block := response.read(256 * 1024):
                        if cancel.is_set():
                            raise Cancelled("Model indirme iptal edildi.")
                        total += len(block)
                        if total > spec["size"]:
                            raise ValueError("Model paketinin boyutu beklenenden farklı.")
                        f.write(block)
                        progress(min(90, int(90 * total / spec["size"])), "AI modülü indiriliyor…")
            if digest(package, cancel) != spec["sha256"]:
                raise ValueError("Model paketinin SHA-256 doğrulaması başarısız.")
            extracted = staging / "module"
            extracted.mkdir()
            progress(92, "Model doğrulanıyor ve kuruluyor…")
            with zipfile.ZipFile(package) as z:
                for name in spec["files"]:
                    if cancel.is_set():
                        raise Cancelled("Kurulum iptal edildi.")
                    member = z.getinfo(name)
                    if member.file_size > 150 * 1024**2:
                        raise ValueError("Geçersiz model dosyası.")
                    target = extracted / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(member) as src, target.open("xb") as dest:
                        shutil.copyfileobj(src, dest)
            executable = verify(extracted, cancel)
            if os.name != "nt":
                executable.chmod(0o755)
            (extracted / "installed.json").write_text(
                json.dumps({"version": VERSION, "archive_sha256": spec["sha256"]}), encoding="utf-8"
            )
            if cancel.is_set():
                raise Cancelled("Kurulum iptal edildi.")
            backup = final.with_name(".old-ai-" + uuid.uuid4().hex)
            had = final.exists()
            if had:
                os.replace(final, backup)
            try:
                os.replace(extracted, final)
            except BaseException:
                if had:
                    os.replace(backup, final)
                raise
            if had:
                shutil.rmtree(backup, ignore_errors=True)
        progress(100, "AI modülü hazır. Bundan sonra internet gerekmez.")
        return str(final)
    finally:
        LOCK.release()
