"""Bounded local AI video pipeline: decode → tiled Real-ESRGAN → encode → audio mux."""

import collections
import json
import math
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
import time
from fractions import Fraction
import core
import ai_install
import video_edit
import ai_models
import backend_install
import sys

Cancelled = video_edit.Cancelled
JOBS = threading.Lock()


def probe(path):
    path = pathlib.Path(path).resolve(strict=True)
    p = subprocess.run(
        [
            core.tool("ffprobe"),
            "-v",
            "error",
            "-show_format",
            "-show_streams",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        **core.process_options(),
    )
    if p.returncode:
        raise ValueError("Video bilgisi okunamadı: " + p.stderr[-800:])
    data = json.loads(p.stdout)
    streams = data.get("streams", [])
    v = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        None,
    )
    if not v:
        raise ValueError("Bu dosyada işlenebilir video yok.")
    if v.get("color_transfer") in ("smpte2084", "arib-std-b67"):
        raise ValueError("Bu ilk AI sürümü HDR video desteklemiyor. SDR video seç.")
    duration = float(data.get("format", {}).get("duration", 0))
    fps = Fraction(v.get("avg_frame_rate") or v.get("r_frame_rate") or "0/1")
    if not math.isfinite(duration) or duration <= 0 or not 1 <= float(fps) <= 120:
        raise ValueError("Video süresi veya kare hızı desteklenmiyor (1–120 FPS).")
    w, h = int(v["width"]), int(v["height"])
    sar = v.get("sample_aspect_ratio", "1:1")
    if sar not in ("1:1", "N/A", "0:1"):
        raise ValueError(
            "Bu sürüm kare pikselli videoları destekler; videoyu önce standart MP4 biçimine dönüştür."
        )
    rotation = float(v.get("tags", {}).get("rotate", 0))
    for side in v.get("side_data_list", []):
        if "rotation" in side:
            rotation = float(side["rotation"])
    if round(rotation) % 90:
        raise ValueError("Bu video yönü ilk AI sürümünde desteklenmiyor.")
    if round(rotation) % 180:
        w, h = h, w
    if w < 8 or h < 8 or w * h > 9_000_000:
        raise ValueError("Kaynak video boyutları desteklenmiyor.")
    return dict(
        duration=duration,
        width=w,
        height=h,
        fps=float(fps),
        rate=str(fps),
        video_index=v["index"],
        audio=any(s.get("codec_type") == "audio" for s in streams),
    )


def settings(info, scale, start=0, seconds=None):
    if scale not in (2, 4):
        raise ValueError("Büyütme oranı 2 veya 4 olmalı.")
    if not math.isfinite(start) or not 0 <= start < info["duration"]:
        raise ValueError("Önizleme başlangıcı video dışında.")
    length = (
        info["duration"] - start
        if seconds is None
        else min(float(seconds), info["duration"] - start)
    )
    if not math.isfinite(length) or length <= 0:
        raise ValueError("İşlenecek süre geçersiz.")
    w, h = info["width"] * scale, info["height"] * scale
    if max(w, h) > 4096 or w * h > 9_000_000:
        raise ValueError(
            "Çıktı en fazla 4096 piksel ve 9 milyon piksel olabilir. Daha düşük büyütme oranı seç."
        )
    estimate = int(w * h * info["fps"] * length * 0.06) + int(length * 24000)
    return dict(
        width=w, height=h, length=length, space=max(512 * 1024**2, estimate * 2 + 100 * 1024**2)
    )


def stop(p):
    if p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def run(cmd, cancel, progress=lambda: None, timeout=None):
    if cancel.is_set():
        raise Cancelled("İşlem iptal edildi.")
    with tempfile.TemporaryFile() as log:
        p = subprocess.Popen(cmd, stdout=log, stderr=log, **core.process_options())
        started = time.monotonic()
        try:
            while p.poll() is None:
                if cancel.wait(0.1):
                    raise Cancelled("İşlem iptal edildi.")
                if timeout and time.monotonic() - started > timeout:
                    raise RuntimeError("AI motoru yanıt vermedi; işlem durduruldu.")
                progress()
            if cancel.is_set():
                raise Cancelled("İşlem iptal edildi.")
            if p.returncode:
                log.seek(0, 2)
                end = log.tell()
                log.seek(max(0, end - 2000))
                error = log.read().decode("utf-8", "replace")
                raise RuntimeError(
                    "AI/video motoru çalışamadı. Vulkan destekli ekran kartı sürücüsünü kontrol et.\n"
                    + error
                )
        finally:
            stop(p)


def publish(output, target, cancel):
    if cancel.is_set():
        raise Cancelled("İşlem iptal edildi.")
    try:
        os.link(output, target)
    except FileExistsError:
        raise ValueError("Bu adla dosya var; yeni bir ad seç.")
    except OSError:
        made = False
        try:
            with target.open("xb") as dst:
                made = True
                with output.open("rb") as src:
                    while block := src.read(1024 * 1024):
                        if cancel.is_set():
                            raise Cancelled("İşlem iptal edildi.")
                        dst.write(block)
        except BaseException:
            if made:
                target.unlink(missing_ok=True)
            raise


def export(
    source,
    target,
    module,
    scale=2,
    model="general",
    gpu="auto",
    tile=128,
    parallel=0,
    start=0,
    seconds=None,
    cancel=None,
    progress=lambda value, message: None,
    backend="vulkan",
    encoder="cpu",
):
    cancel = cancel or threading.Event()
    if not JOBS.acquire(blocking=False):
        raise ValueError("Aynı anda yalnızca bir AI işlemi çalıştırılabilir.")
    try:
        return _export(
            source,
            target,
            module,
            scale,
            model,
            gpu,
            tile,
            parallel,
            start,
            seconds,
            cancel,
            progress,
            backend,
            encoder,
        )
    finally:
        JOBS.release()


def _export(
    source,
    target,
    module,
    scale,
    model,
    gpu,
    tile,
    parallel,
    start,
    seconds,
    cancel,
    progress,
    backend,
    encoder,
):
    source = pathlib.Path(source).resolve(strict=True)
    target = pathlib.Path(target).resolve()
    module = pathlib.Path(module).resolve()
    state = module.parent.parent
    if target == source or target.exists():
        raise ValueError("Orijinal veya mevcut dosyanın üzerine yazılamaz.")
    if target.suffix.lower() != ".mp4":
        raise ValueError("Çıktı MP4 olmalı.")
    if (
        (model not in ("general", "anime", "fast") and not model.startswith("custom:"))
        or gpu not in ("auto", "0", "1", "2")
        or tile not in (64, 128, 256)
        or parallel not in range(11)
    ):
        raise ValueError("Geçersiz AI ayarı.")
    if encoder not in ("cpu", "nvenc", "amf"):
        raise ValueError("Geçersiz video kodlayıcısı.")
    if (
        backend not in ("vulkan", "cuda", "dml", "cpu-test")
        or backend == "cpu-test"
        and os.name == "nt"
    ):
        raise ValueError("Geçersiz AI motoru.")
    info = probe(source)
    cfg = settings(info, scale, start, seconds)
    target.parent.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(target.parent).free < cfg["space"]:
        raise ValueError(
            "Çıktı ve geçici parçalar için yaklaşık "
            + core.human_bytes(cfg["space"])
            + " boş alan gerekli."
        )
    ai_scale = scale
    pixels = "bgr24" if os.name == "nt" and backend == "vulkan" else "rgb24"
    if backend == "vulkan":
        if model == "general" and scale == 2:
            raise ValueError(
                "Gerçek genel 2× model için AMD / DirectML veya NVIDIA / CUDA motorunu seç. 4× üretip küçültme kaldırıldı."
            )
        if model not in ("general", "anime"):
            raise ValueError(
                "Vulkan yalnızca eski genel 4× ve anime modellerini destekler. ONNX için DirectML / CUDA seç."
            )
        ai_install.verify(module, cancel)
        engine = pathlib.Path(core.tool("akis-ai-stream"))
        spec = json.loads(
            pathlib.Path(__file__).with_name("stream_release.json").read_text(encoding="utf-8")
        )
        if (
            not engine.is_file()
            or ai_install.digest(engine, cancel) != spec[ai_install.platform_name()]["sha256"]
        ):
            raise ValueError("Vulkan motoru doğrulanamadı. tools klasörünü yeniden kopyala.")
        model_file = (
            "realesrgan-x4plus" if model == "general" else "realesr-animevideov3-x" + str(scale)
        )
        width, height = info["width"], info["height"]
        command = [
            str(engine),
            str(width),
            str(height),
            str(scale),
            str(tile),
            "-1" if gpu == "auto" else gpu,
            str(min(parallel, 4)),
            str(module / "models" / (model_file + ".param")),
            str(module / "models" / (model_file + ".bin")),
        ]
    else:
        model_path = ai_models.verify(state, model, scale, cancel)
        if backend != "cpu-test":
            backend_install.repair_numpy(state, backend, cancel, progress)
        deps = backend_install.verify(state, backend, cancel) if backend != "cpu-test" else ""
        python = (
            core.ROOT / "runtime" / "python.exe"
            if os.name == "nt"
            else pathlib.Path(sys.executable)
        )
        width, height = info["width"] + (info["width"] % 2), info["height"] + (info["height"] % 2)
        command = [
            str(python),
            str(pathlib.Path(__file__).with_name("onnx_worker.py")),
            str(width),
            str(height),
            str(scale),
            str(tile),
            gpu,
            str(parallel),
            str(model_path),
            backend,
            str(deps),
        ]
    filters = f"fps={info['rate']}:start_time=0,setsar=1"
    if (width, height) != (info["width"], info["height"]):
        filters += f",pad={width}:{height}:0:0:color=black"
    decode = [
        core.tool("ffmpeg"),
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-ss",
        f"{start:.6f}",
        "-i",
        str(source),
        "-t",
        f"{cfg['length']:.6f}",
        "-map",
        f"0:{info['video_index']}",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        filters,
        "-pix_fmt",
        pixels,
        "-fps_mode",
        "passthrough",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    with (
        tempfile.TemporaryDirectory(prefix=".akis-ai-", dir=target.parent) as directory,
        tempfile.TemporaryFile() as decoder_log,
        tempfile.TemporaryFile() as encoder_log,
    ):
        directory = pathlib.Path(directory)
        silent = directory / "video.mp4"
        processes = []
        messages = collections.deque(maxlen=40)
        stats = {"frames": 0, "gpu": "Model GPU’ya yükleniyor…", "ready": None}
        reader = None
        codec = {
            "cpu": ["-c:v", "libx264", "-preset", "fast", "-crf", "18"],
            "nvenc": ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "constqp", "-qp", "18"],
            "amf": [
                "-c:v",
                "h264_amf",
                "-quality",
                "balanced",
                "-rc",
                "cqp",
                "-qp_i",
                "18",
                "-qp_p",
                "18",
            ],
        }[encoder]
        encode = [
            core.tool("ffmpeg"),
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            pixels,
            "-s",
            f"{width * ai_scale}x{height * ai_scale}",
            "-framerate",
            info["rate"],
            "-i",
            "pipe:0",
            "-vf",
            f"crop={cfg['width']}:{cfg['height']}:0:0,setsar=1",
            *codec,
            "-pix_fmt",
            "yuv420p",
            "-an",
            "-map_metadata",
            "-1",
            "-n",
            str(silent),
        ]

        def tail(log):
            log.seek(0, 2)
            log.seek(max(0, log.tell() - 1500))
            return log.read().decode("utf-8", "replace")

        def error():
            detail = "\n".join(messages) + "\n" + tail(decoder_log) + "\n" + tail(encoder_log)
            log = state / "ai" / "last-error.log"
            try:
                log.parent.mkdir(parents=True, exist_ok=True)
                log.write_text(detail, encoding="utf-8-sig")
            except OSError:
                pass
            return "Video/AI akışı başarısız. Ayrıntı: " + str(log) + "\n" + detail[:4500]

        began = time.monotonic()
        estimated = max(1, math.ceil(cfg["length"] * info["fps"]))
        previous = 0
        last_frame = began
        try:
            if cancel.is_set():
                raise Cancelled("İşlem iptal edildi.")
            decoder = subprocess.Popen(
                decode, stdout=subprocess.PIPE, stderr=decoder_log, **core.process_options()
            )
            processes.append(decoder)
            try:
                ai = subprocess.Popen(
                    command,
                    stdin=decoder.stdout,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    **core.process_options(),
                )
                processes.append(ai)
            finally:
                decoder.stdout.close()
            try:
                encoder = subprocess.Popen(
                    encode,
                    stdin=ai.stdout,
                    stdout=encoder_log,
                    stderr=encoder_log,
                    **core.process_options(),
                )
                processes.append(encoder)
            finally:
                ai.stdout.close()

            def read_status():
                for line in iter(ai.stderr.readline, b""):
                    text = re.sub(
                        r"\x1b\[[0-?]*[ -/]*[@-~]", "", line.decode("utf-8", "replace")
                    ).strip()
                    messages.append(text)
                    if text.startswith("FRAME "):
                        try:
                            stats["frames"] = int(text.split()[1])
                        except (ValueError, IndexError):
                            pass
                    elif text.startswith("READY "):
                        stats["gpu"] = text.removeprefix("READY ")
                        stats["ready"] = time.monotonic()

            reader = threading.Thread(target=read_status, daemon=True)
            reader.start()
            while encoder.poll() is None:
                if cancel.wait(0.2):
                    raise Cancelled("İşlem iptal edildi.")
                if decoder.poll() not in (None, 0) or ai.poll() not in (None, 0):
                    raise RuntimeError(error())
                now = time.monotonic()
                frames = stats["frames"]
                if frames != previous:
                    previous = frames
                    last_frame = now
                if now - last_frame > 1800:
                    raise RuntimeError(
                        "AI motoru 30 dakika boyunca kare üretemedi; işlem durduruldu."
                    )
                fps = frames / max(0.1, now - (stats["ready"] or began))
                progress(
                    min(92, int(92 * frames / estimated)),
                    f"{frames} / yaklaşık {estimated} kare • {fps:.2f} kare/sn • {stats['gpu']}",
                )
                if shutil.disk_usage(target.parent).free < 100 * 1024**2:
                    raise ValueError("Disk alanı azaldı; işlem durduruldu.")
            for process in processes:
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    raise RuntimeError("Video akışı kapanamadı.")
            if reader:
                reader.join(timeout=2)
            if cancel.is_set():
                raise Cancelled("İşlem iptal edildi.")
            if any(process.returncode for process in processes):
                raise RuntimeError(error())
            frames = stats["frames"]
            if not frames:
                raise ValueError("AI motoru video karesi üretmedi.")
        finally:
            for process in reversed(processes):
                stop(process)
            if reader:
                reader.join(timeout=2)
            for process in processes:
                if process.stderr and hasattr(process.stderr, "close"):
                    process.stderr.close()
        result = directory / "result.mp4"
        rendered = frames / info["fps"]
        progress(94, "Ses ekleniyor ve video tamamlanıyor…")
        cmd = [
            core.tool("ffmpeg"),
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(silent),
            "-ss",
            f"{start:.6f}",
            "-i",
            str(source),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0?",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-t",
            f"{rendered:.6f}",
            "-map_metadata",
            "-1",
            "-movflags",
            "+faststart",
            "-n",
            str(result),
        ]
        run(cmd, cancel)
        verify = probe(result)
        if (verify["width"], verify["height"]) != (cfg["width"], cfg["height"]) or abs(
            verify["duration"] - rendered
        ) > max(0.2, 2 / info["fps"]):
            raise RuntimeError("Çıktı boyutu veya süresi doğrulanamadı.")
        publish(result, target, cancel)
    progress(100, "Tamamlandı. Orijinal dosya korundu.")
    return str(target)
