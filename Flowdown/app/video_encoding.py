"""Verified H.264 encoder selection for local cuts; decoding stays software based."""

import functools
import subprocess
import core

PROFILES = {
    "nvenc": (
        "NVIDIA NVENC",
        ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "constqp", "-qp", "18"],
    ),
    "qsv": ("Intel Quick Sync", ["-c:v", "h264_qsv", "-preset", "fast", "-global_quality", "18"]),
    "amf": (
        "AMD AMF",
        ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18"],
    ),
    "cpu": ("CPU", ["-c:v", "libx264", "-preset", "fast", "-crf", "18"]),
}


def options(encoder):
    return [*PROFILES[encoder][1], "-pix_fmt", "yuv420p" if encoder == "cpu" else "nv12"]


@functools.lru_cache(maxsize=4)
def available(ffmpeg, encoder):
    # A compiled-in encoder is not evidence of a compatible GPU/driver.
    try:
        result = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=size=256x144:rate=25",
                "-frames:v",
                "2",
                *options(encoder),
                "-f",
                "null",
                "-",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            **core.process_options(),
        )
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def choose(requested, cancel, status):
    if requested not in ("auto", "cpu"):
        raise ValueError("Geçersiz video işlemcisi.")
    if requested == "auto":
        status("GPU desteği kontrol ediliyor…")
        for encoder in ("nvenc", "qsv", "amf"):
            if cancel.is_set():
                return "cpu"  # The exporter checks cancellation before launching FFmpeg.
            if available(core.tool("ffmpeg"), encoder):
                return encoder
    return "cpu"
