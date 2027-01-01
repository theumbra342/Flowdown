"""Local, cancellable video cuts. Never overwrite the source or an existing file."""

import json
import math
import os
import pathlib
import queue
import shutil
import subprocess
import tempfile
import threading
import core
import video_encoding


class Cancelled(Exception):
    pass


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
        raise ValueError("Video bilgisi okunamadı: " + p.stderr[-1000:])
    data = json.loads(p.stdout)
    streams = data.get("streams", [])
    if not any(
        s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
        for s in streams
    ):
        raise ValueError("Bu dosyada düzenlenebilir bir video yok.")
    duration = float(data.get("format", {}).get("duration", 0))
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("Video süresi belirlenemedi.")
    return {"duration": duration, "audio": any(s.get("codec_type") == "audio" for s in streams)}


def normalize(cuts, duration):
    result = []
    for a, b in sorted(cuts):
        a, b = float(a), float(b)
        if (
            not all(math.isfinite(x) for x in (a, b))
            or a < 0
            or b > duration + 0.001
            or b - a < 0.04
        ):
            raise ValueError("Kesim aralığı geçersiz; en az 0,04 saniye seç.")
        b = min(b, duration)
        if result and a <= result[-1][1]:
            result[-1] = (result[-1][0], max(b, result[-1][1]))
        else:
            result.append((a, b))
    return result


def remaining(cuts, duration):
    kept = []
    start = 0
    for a, b in normalize(cuts, duration):
        if a - start >= 0.04:
            kept.append((start, a))
        start = b
    if duration - start >= 0.04:
        kept.append((start, duration))
    if not kept:
        raise ValueError("Videonun tamamı çıkarılamaz; en az bir bölüm bırak.")
    return kept


def run(cmd, cancel, on_progress):
    if cancel.is_set():
        raise Cancelled("İşlem iptal edildi.")
    lines = queue.Queue()
    with tempfile.TemporaryFile() as errors:
        p = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=errors,
            text=True,
            encoding="utf-8",
            errors="replace",
            **core.process_options(),
        )

        def read():
            for line in p.stdout:
                lines.put(line.strip())
            lines.put(None)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        try:
            while True:
                if cancel.is_set():
                    raise Cancelled("İşlem iptal edildi.")
                try:
                    line = lines.get(timeout=0.1)
                except queue.Empty:
                    continue
                if line is None:
                    break
                if line.startswith("out_time_us="):
                    try:
                        on_progress(max(0, int(line.split("=", 1)[1]) / 1e6))
                    except ValueError:
                        pass
            p.wait()
            if cancel.is_set():
                raise Cancelled("İşlem iptal edildi.")
            if p.returncode:
                errors.seek(0)
                raise RuntimeError(
                    "Video işlenemedi: " + errors.read().decode("utf-8", "replace")[-1800:]
                )
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()
            reader.join(timeout=2)
            p.stdout.close()


def render_parts(source, folder, segments, mode, encoder, cancel, progress):
    suffix = ".mp4" if mode == "precise" else ".mkv"
    total = sum(b - a for a, b in segments)
    done = 0
    names = []
    for i, (a, b) in enumerate(segments):
        part = folder / f"part{i:03d}{suffix}"
        names.append(part.name)
        cmd = [
            core.tool("ffmpeg"),
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-progress",
            "pipe:1",
            "-nostats",
            "-ss",
            f"{a:.6f}",
            "-i",
            str(source),
            "-t",
            f"{b - a:.6f}",
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-dn",
        ]
        if mode == "fast":
            cmd += ["-c", "copy", "-avoid_negative_ts", "make_zero"]
        else:
            cmd += [
                *video_encoding.options(encoder),
                "-vf",
                "pad=ceil(iw/2)*2:ceil(ih/2)*2",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
            ]
        run(
            cmd + ["-n", str(part)],
            cancel,
            lambda seconds: progress(min(90, int(90 * (done + min(seconds, b - a)) / total))),
        )
        done += b - a
    return names


def export(
    source,
    target,
    cuts,
    mode="precise",
    cancel=None,
    progress=lambda value: None,
    *,
    encoding="auto",
    status=lambda message: None,
):
    cancel = cancel or threading.Event()
    source = pathlib.Path(source).resolve(strict=True)
    target = pathlib.Path(target).resolve()
    if target == source or target.exists():
        raise ValueError("Orijinalin veya mevcut dosyanın üzerine yazılamaz. Yeni bir ad seç.")
    if mode not in ("precise", "fast"):
        raise ValueError("Geçersiz kesim yöntemi.")
    suffix = ".mp4" if mode == "precise" else ".mkv"
    if target.suffix.lower() != suffix:
        raise ValueError("Bu yöntem için çıktı biçimi " + suffix + " olmalı.")
    info = probe(source)
    segments = remaining(cuts, info["duration"])
    if not cuts:
        raise ValueError("Önce çıkarılacak bir bölüm ekle.")
    target.parent.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(target.parent).free < max(source.stat().st_size * 3, 100 * 1024**2):
        raise ValueError("Geçici parçalar ve çıktı için yeterli boş alan yok.")
    total = sum(b - a for a, b in segments)
    encoder = video_encoding.choose(encoding, cancel, status) if mode == "precise" else None
    with tempfile.TemporaryDirectory(prefix=".akis-kes-", dir=target.parent) as temp:
        folder = pathlib.Path(temp)
        method = video_encoding.PROFILES[encoder][0] if encoder else "Yeniden kodlamadan"
        status(method + " ile kesiliyor…")
        try:
            names = render_parts(source, folder, segments, mode, encoder, cancel, progress)
        except RuntimeError:
            if not encoder or encoder == "cpu" or cancel.is_set():
                raise
            # Never concatenate a mixture of CPU and GPU encoded parts.
            for part in folder.glob("part*.mp4"):
                part.unlink()
            status("GPU bu videoyu işleyemedi; CPU ile yeniden hazırlanıyor…")
            progress(0)
            names = render_parts(source, folder, segments, mode, "cpu", cancel, progress)
        status("Bölümler birleştiriliyor…")
        playlist = folder / "parts.txt"
        playlist.write_text("".join("file '" + n + "'\n" for n in names), encoding="utf-8")
        output = folder / ("result" + suffix)
        cmd = [
            core.tool("ffmpeg"),
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-progress",
            "pipe:1",
            "-nostats",
            "-f",
            "concat",
            "-safe",
            "1",
            "-i",
            str(playlist),
            "-c",
            "copy",
        ]
        if mode == "precise":
            cmd += ["-movflags", "+faststart"]
        run(
            cmd + ["-n", str(output)],
            cancel,
            lambda seconds: progress(90 + min(9, int(9 * seconds / total))),
        )
        if cancel.is_set():
            raise Cancelled("İşlem iptal edildi.")
        if not output.stat().st_size:
            raise RuntimeError("Çıktı dosyası boş.")
        # Hardlink publication is exclusive and atomic on NTFS. Fallback for exFAT.
        try:
            os.link(output, target)
        except FileExistsError:
            raise ValueError("Bu adla bir dosya oluşturuldu; farklı ad seç.")
        except OSError:
            created = False
            try:
                with target.open("xb") as dest:
                    created = True
                    with output.open("rb") as src:
                        while block := src.read(1024 * 1024):
                            if cancel.is_set():
                                raise Cancelled("İşlem iptal edildi.")
                            dest.write(block)
            except BaseException:
                if created:
                    target.unlink(missing_ok=True)
                raise
    progress(100)
    return str(target)
