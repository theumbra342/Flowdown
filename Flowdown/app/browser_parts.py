"""Normalize discontinuous periods independently, then concatenate compatible tracks."""

import json
import math
from pathlib import Path
from types import SimpleNamespace
import browser_streams as s
from browser_tracks import run_tool

MAX_PARTS = 64


def hls_groups(parsed):
    groups = []
    previous = None
    for segment in parsed["segments"]:
        identity = (segment["discontinuity"], segment.get("initialization"))
        if identity != previous:
            groups.append([])
            if len(groups) > MAX_PARTS:
                raise s.Unsupported("HLS süreksizlik/init grubu sınırı aşıldı.")
        groups[-1].append(segment)
        previous = identity
    return groups


def quote(value):
    if '"' in value or any(ord(char) < 32 for char in value):
        raise s.Unsupported("HLS kaynak adresi öznitelik olarak güvenle yazılamıyor.")
    return '"' + value + '"'


def key_line(key):
    return (
        "#EXT-X-KEY:METHOD=AES-128,URI=" + quote(key["url"]) + ",IV=0x" + key["iv"]
        if key
        else "#EXT-X-KEY:METHOD=NONE"
    )


def playlist(segments):
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:3600",
        "#EXT-X-MEDIA-SEQUENCE:" + str(segments[0]["sequence"]),
    ]
    init = segments[0].get("initialization")
    if init:
        lines.append(key_line(init.get("key")))
        line = "#EXT-X-MAP:URI=" + quote(init["url"])
        if init.get("byte_range"):
            span = init["byte_range"]
            line += ",BYTERANGE=" + quote(f"{span['end'] - span['start']}@{span['start']}")
        lines.append(line)
    for segment in segments:
        lines.extend([key_line(segment.get("key")), "#EXTINF:" + str(segment["duration"]) + ","])
        if segment.get("byte_range"):
            span = segment["byte_range"]
            lines.append(f"#EXT-X-BYTERANGE:{span['end'] - span['start']}@{span['start']}")
        lines.append(segment["url"])
    return "\n".join(lines + ["#EXT-X-ENDLIST", ""])


def hls_parts(fmt, parsed):
    groups = hls_groups(parsed)
    if len(groups) == 1:
        return None
    return [
        {
            "format": {
                **fmt,
                "format_id": fmt["format_id"] + "-p" + str(index),
                "hls_media_playlist_data": playlist(group),
            },
            "duration": sum(segment["duration"] for segment in group),
        }
        for index, group in enumerate(groups)
    ]


def probe(path):
    import core

    return json.loads(
        run_tool(
            [
                core.tool("ffprobe"),
                "-v",
                "error",
                "-show_streams",
                "-show_format",
                "-show_data_hash",
                "sha256",
                "-of",
                "json",
                str(path),
            ],
            SimpleNamespace(request=""),
        )
    )


def stream_signature(info):
    fields = (
        "codec_type",
        "codec_name",
        "profile",
        "width",
        "height",
        "sample_rate",
        "channels",
        "extradata_hash",
    )
    return sorted(
        tuple(str(stream.get(field, "")) for field in fields) for stream in info.get("streams", [])
    )


def duration_check(info, expected):
    try:
        actual = float(info["format"]["duration"])
    except (KeyError, TypeError, ValueError):
        raise s.Unsupported("Birleştirilen dönemin süresi doğrulanamadı.") from None
    if not math.isfinite(actual) or abs(actual - expected) > 0.35:
        raise s.Unsupported(
            "Dönemin medya süresi manifestle uyuşmuyor; eksik çıktı tamamlandı sayılmadı."
        )
    for stream in info.get("streams", []):
        if stream.get("codec_type") not in ("video", "audio"):
            continue
        value = stream.get("duration")
        if value is None:
            duration_tag = stream.get("tags", {}).get("DURATION", "")
            try:
                hours, minutes, seconds = duration_tag.split(":")
                value = (
                    int(hours) * 3600
                    + int(minutes) * 60
                    + float(seconds)
                    - float(stream.get("start_time") or 0)
                )
            except (ValueError, TypeError):
                raise s.Unsupported(
                    "Birleştirilen ses/görüntü izinin süresi doğrulanamadı."
                ) from None
        value = float(value)
        if not math.isfinite(value) or abs(value - expected) > 0.35:
            raise s.Unsupported(
                "Ses veya görüntü izi manifest süresini tamamlamıyor; eksik çıktı yayımlanmadı."
            )


def download(request, parts, download_one, emit):
    import core

    if not 0 < len(parts) <= MAX_PARTS:
        raise s.Unsupported("Birleştirme dönem sayısı sınırı aşıldı.")
    output = Path(request["output"])
    folder = output.with_name(output.name + ".pieces")
    if folder.is_symlink() or folder.resolve().parent != output.parent.resolve():
        raise s.Unsupported("Dönem klasörü geçersiz.")
    folder.mkdir(exist_ok=True)
    offset = 0
    signature = None
    lines = ["ffconcat version 1.0"]
    expected = 0
    for index, part in enumerate(parts):
        fmt = part["format"]
        length = s.seconds(part.get("duration"))
        if not length:
            raise s.Unsupported("Birleştirme dönem süresi geçersiz.")
        expected += length
        raw = folder / ("raw-" + str(index) + ".bin")
        normalized = folder / ("piece-" + str(index) + ".mkv")
        info = {**request["info"], "duration": length, "formats": [fmt]}

        def progress(value):
            value = {
                **value,
                "status": "downloading",
                "downloaded_bytes": offset + (value.get("downloaded_bytes") or 0),
            }
            value.pop("total_bytes", None)
            value.pop("total_bytes_estimate", None)
            emit(value)

        download_one({**request, "info": info, "output": str(raw)}, progress)
        offset += raw.stat().st_size
        metadata = probe(raw)
        current = stream_signature(metadata)
        if not current or signature is not None and current != signature:
            raise s.Unsupported(
                "Dönemler arasında codec/init uyumsuzluğu var; bozuk çıktı birleştirilmedi. yt-dlp yöntemini seç."
            )
        signature = current
        run_tool(
            [
                core.tool("ffmpeg"),
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-y",
                "-fflags",
                "+genpts",
                "-i",
                str(raw),
                "-map",
                "0",
                "-c",
                "copy",
                "-t",
                str(length),
                "-avoid_negative_ts",
                "make_zero",
                str(normalized),
            ],
            SimpleNamespace(request=""),
        )
        duration_check(probe(normalized), length)
        lines.extend(["file '" + normalized.name + "'", "duration " + format(length, ".9f")])
    listing = folder / "join.ffconcat"
    listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
    temporary = folder / "joined.mkv"
    run_tool(
        [
            core.tool("ffmpeg"),
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "concat",
            "-safe",
            "1",
            "-i",
            listing.name,
            "-map",
            "0",
            "-c",
            "copy",
            str(temporary),
        ],
        SimpleNamespace(request=""),
        cwd=folder,
    )
    duration_check(probe(temporary), expected)
    temporary.replace(output)
    emit({"status": "complete", "downloaded_bytes": output.stat().st_size, "path": str(output)})
