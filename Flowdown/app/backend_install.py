"""Optional pinned Windows inference runtimes, installed outside the application."""

import json
import os
import pathlib
import shutil
import tempfile
import threading
import urllib.request
import uuid
import zipfile
import ai_install
from video_edit import Cancelled

LOCK = threading.Lock()


def folder(state, backend):
    if backend not in ("cuda", "dml"):
        raise ValueError("Geçersiz motor.")
    return pathlib.Path(state) / "ai" / ("onnx-" + backend + "-1.11")


def release(backend):
    return json.loads(pathlib.Path(__file__).with_name("backend_release.json").read_text())[backend]


def wheel_path(name):
    name = name.replace("\\", "/")
    parts = pathlib.PurePosixPath(name)
    if parts.is_absolute() or ".." in parts.parts or ":" in name:
        raise ValueError("Geçersiz paket yolu.")
    return name


def numpy_file(name):
    root = pathlib.PurePosixPath(name).parts[0]
    return (
        root in ("numpy", "numpy.libs") or root.startswith("numpy-") and root.endswith(".dist-info")
    )


def validate_packages(packages):
    # Wheels tagged cp313t cannot be loaded by the bundled regular CPython 3.13.
    for package in packages:
        filename = package["filename"]
        if "-cp313t-" in filename:
            raise ValueError(
                "Motor paketi yanlış Python ABI kullanıyor (cp313t). Uygulamayı güncelle."
            )


def numpy_upgrade(info, packages):
    old = info.get("packages", [])
    if not isinstance(old, list):
        return False
    old_other = [p for p in old if p.get("name") != "numpy"]
    new_other = [p for p in packages if p["name"] != "numpy"]
    old_numpy = [p for p in old if p.get("name") == "numpy"]
    new_numpy = [p for p in packages if p["name"] == "numpy"]
    return (
        old_other == new_other
        and len(old_numpy) == len(new_numpy) == 1
        and old_numpy[0]["version"] == new_numpy[0]["version"]
        and "-cp313t-" in old_numpy[0]["filename"]
        and "-cp313-cp313-" in new_numpy[0]["filename"]
    )


def repair_numpy(state, backend, cancel=None, progress=lambda v, m: None):
    """Only migrate the known ABI mismatch; never fetch/reinstall unrelated CUDA files."""
    cancel = cancel or threading.Event()
    final = folder(state, backend)
    packages = release(backend)
    validate_packages(packages)
    if not (final / "installed.json").is_file():
        return
    info = json.loads((final / "installed.json").read_text())
    if info.get("packages") == packages:
        return
    if not numpy_upgrade(info, packages):
        return
    if not LOCK.acquire(False):
        raise ValueError("Başka bir motor kurulumu çalışıyor.")
    try:
        package = next(p for p in packages if p["name"] == "numpy")
        archive = pathlib.Path(__file__).parent / "assets" / package["filename"]
        if (
            not archive.is_file()
            or archive.stat().st_size != package["size"]
            or ai_install.digest(archive, cancel) != package["sha256"]
        ):
            raise ValueError(
                "NumPy onarım paketi eksik/değişmiş. 1.14 tam paketini yeniden çıkart."
            )
        if shutil.disk_usage(final.parent).free < 150 * 1024**2:
            raise ValueError("NumPy onarımı için en az 150 MB boş alan gerekli.")
        progress(0, "NumPy Python uyumu onarılıyor; CUDA dosyaları korunuyor…")
        with tempfile.TemporaryDirectory(dir=final.parent, prefix=".numpy-repair-") as tmp:
            stage = pathlib.Path(tmp) / "new"
            deps = stage / "deps"
            deps.mkdir(parents=True)
            files = {}
            for name, sha in info["files"].items():
                name = wheel_path(name)
                if numpy_file(name):
                    continue
                if cancel.is_set():
                    raise Cancelled("NumPy onarımı iptal edildi.")
                source = final / "deps" / name
                if (
                    not source.is_file()
                    or source.is_symlink()
                    or ai_install.digest(source, cancel) != sha
                ):
                    raise ValueError(
                        "Mevcut CUDA/DirectML dosyası eksik veya değiştirilmiş. Motoru kur / onar düğmesini kullan."
                    )
                target = deps / name
                target.parent.mkdir(parents=True, exist_ok=True)
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copy2(source, target)
                files[name] = sha
            with zipfile.ZipFile(archive) as z:
                for member in z.infolist():
                    if cancel.is_set():
                        raise Cancelled("NumPy onarımı iptal edildi.")
                    name = wheel_path(member.filename)
                    if member.is_dir():
                        continue
                    if not numpy_file(name) or (member.external_attr >> 16) & 0o170000 == 0o120000:
                        raise ValueError("NumPy paketi geçersiz dosya içeriyor.")
                    target = deps / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(member) as src, target.open("xb") as out:
                        shutil.copyfileobj(src, out)
                    files[name] = ai_install.digest(target, cancel)
            (stage / "installed.json").write_text(
                json.dumps(dict(packages=packages, files=files)), encoding="utf-8"
            )
            if cancel.is_set():
                raise Cancelled("NumPy onarımı iptal edildi.")
            backup = final.with_name(".numpy-old-" + uuid.uuid4().hex)
            os.replace(final, backup)
            try:
                os.replace(stage, final)
            except BaseException:
                os.replace(backup, final)
                raise
            shutil.rmtree(backup, ignore_errors=True)
        progress(
            100, "NumPy uyumu düzeltildi; büyük CUDA/DirectML kütüphaneleri yeniden indirilmedi."
        )
    finally:
        LOCK.release()


def present(state, backend):
    return (folder(state, backend) / "installed.json").is_file()


def verify(state, backend, cancel=None):
    final = folder(state, backend)
    if not present(state, backend):
        raise ValueError("Önce seçilen motoru Motoru kur düğmesiyle yükle.")
    info = json.loads((final / "installed.json").read_text())
    if info.get("packages") != release(backend):
        raise ValueError("Motor sürümü uyumsuz. Motoru yeniden kur.")
    for name, sha in info["files"].items():
        path = final / "deps" / name
        if not path.is_file() or path.is_symlink() or ai_install.digest(path, cancel) != sha:
            raise ValueError("Motor dosyaları eksik / değiştirilmiş. Motoru yeniden kur.")
    return final / "deps"


def install(state, backend, cancel=None, progress=lambda v, m: None):
    if os.name != "nt":
        raise ValueError("CUDA / DirectML kurulumu Windows içindir.")
    cancel = cancel or threading.Event()
    if not LOCK.acquire(False):
        raise ValueError("Başka bir motor kurulumu çalışıyor.")
    try:
        final = folder(state, backend)
        final.parent.mkdir(parents=True, exist_ok=True)
        packages = release(backend)
        validate_packages(packages)
        total = sum(p["size"] for p in packages)
        if shutil.disk_usage(final.parent).free < 4 * total + 300 * 1024**2:
            raise ValueError("Motor kurulumu için yeterli boş alan yok.")
        with tempfile.TemporaryDirectory(dir=final.parent, prefix=".runtime-") as tmp:
            tmp = pathlib.Path(tmp)
            stage = tmp / "new"
            deps = stage / "deps"
            deps.mkdir(parents=True)
            downloaded = 0
            files = {}
            for package in packages:
                archive = tmp / package["filename"]
                count = 0
                with (
                    urllib.request.urlopen(
                        urllib.request.Request(
                            package["url"], headers={"User-Agent": "AkisIndir/1.11"}
                        ),
                        timeout=30,
                    ) as response,
                    archive.open("xb") as out,
                ):
                    if not response.geturl().startswith("https://"):
                        raise ValueError("Güvenli indirme kurulamadı.")
                    while block := response.read(1024 * 1024):
                        if cancel.is_set():
                            raise Cancelled("Motor kurulumu iptal edildi.")
                        count += len(block)
                        if count > package["size"]:
                            raise ValueError("Motor paketinin boyutu geçersiz.")
                        out.write(block)
                        progress(
                            int(80 * (downloaded + count) / total),
                            package["name"] + " indiriliyor…",
                        )
                if (
                    count != package["size"]
                    or ai_install.digest(archive, cancel) != package["sha256"]
                ):
                    raise ValueError("Motor paketi doğrulanamadı.")
                downloaded += count
                with zipfile.ZipFile(archive) as z:
                    extracted = 0
                    for member in z.infolist():
                        if cancel.is_set():
                            raise Cancelled("Motor kurulumu iptal edildi.")
                        name = member.filename.replace("\\", "/")
                        parts = pathlib.PurePosixPath(name)
                        if (
                            parts.is_absolute()
                            or ".." in parts.parts
                            or ":" in name
                            or (member.external_attr >> 16) & 0o170000 == 0o120000
                        ):
                            raise ValueError("Geçersiz paket yolu.")
                        if member.is_dir():
                            continue
                        extracted += member.file_size
                        if extracted > 4 * package["size"] + 100 * 1024**2:
                            raise ValueError("Motor paketi beklenenden büyük.")
                        target = deps / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with z.open(member) as src, target.open("wb") as out:
                            while block := src.read(1024 * 1024):
                                if cancel.is_set():
                                    raise Cancelled("Motor kurulumu iptal edildi.")
                                out.write(block)
                        files[name] = ai_install.digest(target, cancel)
                archive.unlink()
                progress(int(80 * downloaded / total) + 10, "Motor doğrulanıyor…")
            (stage / "installed.json").write_text(
                json.dumps(dict(packages=packages, files=files)), encoding="utf-8"
            )
            if cancel.is_set():
                raise Cancelled("Motor kurulumu iptal edildi.")
            backup = final.with_name(".runtime-old-" + uuid.uuid4().hex)
            had = final.exists()
            if had:
                os.replace(final, backup)
            try:
                os.replace(stage, final)
            except BaseException:
                if had:
                    os.replace(backup, final)
                raise
            if had:
                shutil.rmtree(backup, ignore_errors=True)
        progress(100, "Motor hazır. AI işlemleri bilgisayarında çalışır.")
        return str(final)
    finally:
        LOCK.release()
