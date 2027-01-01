"""Ordered export of downloaded images to CBZ and PDF."""

import os
import re
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile

from PySide6.QtCore import QRect, QSize, Qt
from PySide6.QtGui import QImage, QImageReader, QPainter, QPdfWriter

from core import process_options, tool


def image_order(path):
    return tuple(
        int(part) if part.isdigit() and part.isascii() else part
        for part in re.split(r"([0-9]+)", path.name.casefold())
    )


def read_scaled_image(path, limit):
    reader = QImageReader(str(path))
    reader.setAutoTransform(True)
    size = reader.size()
    if size.isValid() and (size.width() > limit or size.height() > limit):
        reader.setScaledSize(size.scaled(QSize(limit, limit), Qt.AspectRatioMode.KeepAspectRatio))
    image = reader.read()
    demuxer = {".avif": "mov", ".jxl": "jpegxl_pipe"}.get(path.suffix.lower())
    if not image.isNull() or not demuxer:
        return image
    try:
        result = subprocess.run(
            [
                tool("ffmpeg"),
                "-v",
                "error",
                "-nostdin",
                "-protocol_whitelist",
                "file,pipe",
                "-max_pixels",
                "67108864",
                "-f",
                demuxer,
                "-i",
                str(path),
                "-frames:v",
                "1",
                "-vf",
                f"scale='min(iw,{limit})':'min(ih,{limit})':force_original_aspect_ratio=decrease",
                "-c:v",
                "png",
                "-f",
                "image2pipe",
                "pipe:1",
            ],
            capture_output=True,
            timeout=6,
            **process_options(),
        )
        if result.returncode == 0:
            return QImage.fromData(result.stdout, "PNG")
    except (OSError, subprocess.TimeoutExpired):
        pass
    return image


def write_pdf(paths, destination):
    writer = QPdfWriter(str(destination))
    writer.setResolution(200)
    painter = QPainter(writer)
    if not painter.isActive():
        raise OSError("PDF dosyası yazılamadı.")
    try:
        painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform)
        for number, path in enumerate(paths):
            image = read_scaled_image(path, 2400)
            if image.isNull():
                raise OSError(f"PDF için görsel okunamadı. {path.name}")
            if number and not writer.newPage():
                raise OSError("PDF sayfası eklenemedi.")
            page = painter.viewport()
            size = image.size().scaled(page.size(), Qt.AspectRatioMode.KeepAspectRatio)
            target = QRect(page.topLeft(), size)
            target.moveCenter(page.center())
            painter.drawImage(target, image)
    finally:
        painter.end()


def export_images(paths, destination):
    destination = Path(destination)
    kind = destination.suffix.lower()
    if not paths or kind not in {".cbz", ".pdf"}:
        raise ValueError("En az bir görsel ve CBZ veya PDF dosya adı seç.")
    descriptor, filename = tempfile.mkstemp(dir=destination.parent, suffix=".part")
    os.close(descriptor)
    partial = Path(filename)
    try:
        if kind == ".cbz":
            with ZipFile(partial, "w", compression=ZIP_STORED) as archive:
                for number, path in enumerate(paths, 1):
                    archive.write(path, f"{number:04d}_{path.name}")
        else:
            write_pdf(paths, partial)
        partial.replace(destination)
        return destination
    finally:
        partial.unlink(missing_ok=True)
