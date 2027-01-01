"""Verified official ONNX models and explicitly imported custom 2x/4x models."""

import json
import os
import pathlib
import shutil
import tempfile
import threading
import uuid
import zipfile
import ai_install
from video_edit import Cancelled

LOCK = threading.Lock()


def folder(state):
    return pathlib.Path(state) / "ai" / "models-1.11"


def release():
    return json.loads(pathlib.Path(__file__).with_name("models_release.json").read_text())


def key(model, scale):
    if model == "general" and scale in (2, 4):
        return f"general{scale}.onnx"
    if model == "fast" and scale == 4:
        return "fast4.onnx"
    if model.startswith("custom:"):
        return model[7:] + ".onnx"
    raise ValueError(
        "Bu model seçilen büyütme oranını desteklemiyor. Hızlı model yalnızca gerçek 4× üretir."
    )


def custom(state):
    path = folder(state) / "custom.json"
    if not path.exists():
        return {}
    try:
        records = json.loads(path.read_text())
    except (ValueError, OSError):
        return {}
    if not isinstance(records, dict):
        return {}
    return {
        name: info
        for name, info in records.items()
        if isinstance(name, str)
        and pathlib.PurePath(name).name == name
        and name.startswith("custom-")
        and name.endswith(".onnx")
        and isinstance(info, dict)
        and info.get("scale") in (2, 4)
        and isinstance(info.get("name"), str)
        and isinstance(info.get("sha256"), str)
        and len(info["sha256"]) == 64
    }


def spec(state, model, scale):
    name = key(model, scale)
    if model.startswith("custom:"):
        info = custom(state).get(name)
        if not info or info["scale"] != scale:
            raise ValueError("Özel model için kayıtlı 2× / 4× oranını seç.")
        return name, info["sha256"]
    return name, release()["files"][name]


def present(state, model, scale):
    try:
        name, _ = spec(state, model, scale)
        return (folder(state) / name).is_file()
    except (KeyError, ValueError):
        return False


def verify(state, model, scale, cancel=None):
    name, sha = spec(state, model, scale)
    path = folder(state) / name
    if not path.is_file() or path.is_symlink() or ai_install.digest(path, cancel) != sha:
        raise ValueError(
            "Model eksik veya değiştirilmiş. Model paketini yeniden kur / özel modeli yeniden yükle."
        )
    return path


def install(state, archive, cancel=None, progress=lambda v, m: None):
    cancel = cancel or threading.Event()
    if not LOCK.acquire(False):
        raise ValueError("Başka bir model kurulumu çalışıyor.")
    try:
        final = folder(state)
        final.parent.mkdir(parents=True, exist_ok=True)
        specs = release()
        if ai_install.digest(archive, cancel) != specs["sha256"]:
            raise ValueError(
                "Model ZIP paketi doğrulanamadı. AkisIndir-AI-Modeller-v1.11-Final.zip dosyasını seç."
            )
        if shutil.disk_usage(final.parent).free < 300 * 1024**2:
            raise ValueError("Model kurulumu için en az 300 MB boş alan gerekli.")
        with tempfile.TemporaryDirectory(dir=final.parent, prefix=".models-") as tmp:
            stage = pathlib.Path(tmp) / "new"
            stage.mkdir()
            with zipfile.ZipFile(archive) as z:
                for i, (name, sha) in enumerate(specs["files"].items()):
                    member = z.getinfo(name)
                    if member.file_size > 150 * 1024**2:
                        raise ValueError("Geçersiz model boyutu.")
                    with z.open(member) as src, (stage / name).open("xb") as out:
                        while block := src.read(1024 * 1024):
                            if cancel.is_set():
                                raise Cancelled("Kurulum iptal edildi.")
                            out.write(block)
                    if ai_install.digest(stage / name, cancel) != sha:
                        raise ValueError("Model dosyası doğrulanamadı.")
                    progress(
                        int(95 * (i + 1) / len(specs["files"])),
                        "Gerçek 2× ve hızlı 4× modeller kuruluyor…",
                    )
            if final.exists():
                kept = {}
                for name, info in custom(state).items():
                    path = final / name
                    if (
                        path.is_file()
                        and not path.is_symlink()
                        and ai_install.digest(path, cancel) == info["sha256"]
                    ):
                        shutil.copy2(path, stage / name)
                        kept[name] = info
                if kept:
                    (stage / "custom.json").write_text(
                        json.dumps(kept, ensure_ascii=False), encoding="utf-8"
                    )
            if cancel.is_set():
                raise Cancelled("Kurulum iptal edildi.")
            backup = final.with_name(".models-old-" + uuid.uuid4().hex)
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
        progress(100, "Modeller hazır. 2× doğrudan 2× model kullanır.")
        return str(final)
    finally:
        LOCK.release()


def import_custom(state, path, scale, cancel=None, progress=lambda v, m: None):
    if scale not in (2, 4):
        raise ValueError("Özel model oranı 2× veya 4× olmalı.")
    source = pathlib.Path(path).resolve(strict=True)
    if source.suffix.lower() != ".onnx" or source.stat().st_size > 512 * 1024**2:
        raise ValueError("Tek dosyalı, en fazla 512 MB ONNX model seç.")
    cancel = cancel or threading.Event()
    if not LOCK.acquire(False):
        raise ValueError("Başka bir model kurulumu çalışıyor.")
    try:
        target = folder(state)
        target.mkdir(parents=True, exist_ok=True)
        sha = ai_install.digest(source, cancel)
        name = "custom-" + sha[:20] + "-" + str(scale) + ".onnx"
        with tempfile.TemporaryDirectory(dir=target, prefix=".custom-") as tmp:
            staged = pathlib.Path(tmp) / name
            with source.open("rb") as src, staged.open("xb") as out:
                while block := src.read(1024 * 1024):
                    if cancel.is_set():
                        raise Cancelled("Model yükleme iptal edildi.")
                    out.write(block)
            if ai_install.digest(staged, cancel) != sha:
                raise ValueError("Özel model kopyalanırken değişti.")
            records = custom(state)
            records[name] = dict(name=source.stem, scale=scale, sha256=sha)
            metadata = pathlib.Path(tmp) / "custom.json"
            metadata.write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")
            if cancel.is_set():
                raise Cancelled("Model yükleme iptal edildi.")
            os.replace(staged, target / name)
            os.replace(metadata, target / "custom.json")
        progress(100, "Özel model eklendi. İlk kullanımda 2 saniyelik örnek hazırla.")
        return "custom:" + name[:-5]
    finally:
        LOCK.release()
