"""Validate an owned byte journal, normalize accepted parts and reuse the existing muxer."""

import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import tempfile
from types import SimpleNamespace
import browser_tracks
import core


def probe(file, job):
    return json.loads(
        browser_tracks.run_tool(
            [
                core.tool("ffprobe"),
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-f",
                "mov" if file.suffix == ".mp4" else "matroska",
                "-show_data_hash",
                "sha256",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                str(file),
            ],
            job,
        )
    )


def finite(value):
    return type(value) in (int, float) and math.isfinite(value) and abs(value) < 1e12


def normalize(folder, plan, temporary):
    entries = plan.get("entries")
    if not isinstance(entries, list) or not 1 <= len(entries) <= 4096:
        raise ValueError("Kayıt parça listesi geçersiz.")
    files, offsets, timelines, seen = {}, {}, {}, {}
    expected_types = set(plan.get("expectedTypes", []))
    total, duplicate = 0, 0
    for sequence, entry in enumerate(entries, 1):
        name = entry.get("file", "")
        size, offset = entry.get("bytes"), entry.get("offset")
        if (
            entry.get("sequence") != sequence
            or not re.fullmatch(r"track-\d{1,2}\.(mp4|webm)", name)
            or type(size) is not int
            or not 0 < size <= 4194304
            or type(offset) is not int
            or offset != offsets.get(name, 0)
        ):
            raise ValueError("Kayıt sırası, dosyası veya bayt aralığı geçersiz.")
        settings = entry.get("settings", {})
        if settings != {
            "timestampOffset": 0,
            "appendWindowStart": 0,
            "appendWindowEnd": None,
            "mode": "segments",
        }:
            raise ValueError(
                "Ofset, sequence modu veya kırpma penceresi içeren ham kayıt henüz birleştirilemiyor."
            )
        if name not in files:
            if len(files) >= 32 or not entry.get("init"):
                raise ValueError(
                    "Eksik başlangıç veya birden fazla init/codec nesli var; çıktı tamamlanmadı."
                )
            source = folder / name
            if source.is_symlink() or not source.is_file():
                raise ValueError("Kayıt dosyası bulunamadı.")
            files[name] = temporary / name
        total += size
        if total > 536870912:
            raise ValueError("Kayıt boyut sınırı aşıldı.")
        with (folder / name).open("rb") as stream:
            stream.seek(offset)
            data = stream.read(size)
        if len(data) != size:
            raise ValueError("Kayıt dosyasında eksik baytlar var.")
        if plan.get("version", 1) >= 2 and hashlib.sha256(data).hexdigest() != entry.get("sha256"):
            raise ValueError("Kayıt parçasının bayt özeti değişti; çıktı yayımlanmadı.")
        offsets[name] = offset + size
        expected_types.update(entry.get("types", []))
        fragments = entry.get("fragments", [])
        if not isinstance(fragments, list) or len(fragments) > 32:
            raise ValueError("Kayıt zaman çizgisi geçersiz.")
        signature = json.dumps(fragments, sort_keys=True)
        key = (name, signature)
        if fragments:
            digest = hashlib.sha256(data).hexdigest()
            if key in seen:
                if seen[key] != digest:
                    raise ValueError(
                        "Aynı zaman aralığında farklı medya var; parçalar karıştırılmadı."
                    )
                duplicate += 1
                continue
            seen[key] = digest
        for fragment in fragments:
            start, end, identifier = fragment.get("start"), fragment.get("end"), fragment.get("id")
            if (
                type(identifier) is not int
                or identifier <= 0
                or not finite(start)
                or not finite(end)
                or end <= start
                or fragment.get("clock") != "decode"
            ):
                raise ValueError("Parçanın zaman bilgisi doğrulanamadı.")
            track = (entry.get("bufferId", name), fragment.get("type") or identifier)
            previous = timelines.get(track)
            if previous and abs(start - previous[1]) > 0.08:
                raise ValueError(
                    "Kayıtta eksik, sıra dışı veya çakışan parça var; tam dosya üretilmedi."
                )
            timelines[track] = (previous[0] if previous else start, end)
        with files[name].open("ab") as stream:
            stream.write(data)
    for name, offset in offsets.items():
        if (folder / name).stat().st_size != offset:
            raise ValueError("Kayıt dosyasının uzunluğu günlüğe uymuyor.")
    if not expected_types <= {"audio", "video"}:
        raise ValueError("Kayıt iz türü geçersiz.")
    if not plan.get("complete") and not timelines and len(entries) != 1:
        raise ValueError("Bu ham kaydın zaman çizgisi eksiksiz doğrulanamadı.")
    duration = None
    if timelines:
        first = (max if plan.get("interrupted") else min)(v[0] for v in timelines.values())
        last = (min if plan.get("interrupted") else max)(v[1] for v in timelines.values())
        duration = last - first
    paths = list(files.values())
    if plan.get("kind") == "mse":
        # A gap can arrive immediately after a new init. Keep the validated prior clip;
        # an init without accepted media is never an extra playable generation.
        playable = {e["file"] for e in entries if e.get("fragments")}
        paths = [p for name, p in files.items() if name in playable]
        if not paths:
            raise ValueError("Başlangıcıyla kaydedilmiş oynatılabilir aralık yok.")
    return paths, expected_types, duration, duplicate


def handle(message, directory):
    base = Path(directory).resolve() / "capture-staging"
    folder = Path(message.get("folder", "")).absolute()
    if (
        folder.parent != base
        or folder.is_symlink()
        or folder.resolve().parent != base
        or not re.fullmatch(r"capture-[A-Za-z0-9]{6}", folder.name)
    ):
        raise ValueError("Kayıt klasörü bu uygulamaya ait değil.")
    owner = folder / "owner.json"
    if (
        owner.is_symlink()
        or owner.stat().st_size > 128
        or json.loads(owner.read_text()) != {"kind": "akis-byte-journal", "schema": 1}
    ):
        raise ValueError("Kayıt sahipliği doğrulanamadı.")
    listing = folder / "plan.json"
    if listing.is_symlink() or listing.stat().st_size > 2097152:
        raise ValueError("Kayıt planı çok büyük veya geçersiz.")
    plan = json.loads(listing.read_text(encoding="utf-8"))
    output = Path(message["output"]).expanduser().resolve()
    if (
        output.suffix.lower() not in (".mkv", ".mp4")
        or not output.parent.is_dir()
        or output == folder
        or output.is_relative_to(base)
    ):
        raise ValueError("MKV veya MP4 çıktı dosyası seç.")
    size = sum(e.get("bytes", 0) for e in plan.get("entries", []))
    if not 0 < size <= 536870912 or shutil.disk_usage(folder).free < size * 2 + 16777216:
        raise ValueError("Birleştirme için yeterli geçici disk alanı yok.")
    job = SimpleNamespace(request="", audio=False, container=output.suffix.lower()[1:])
    with tempfile.TemporaryDirectory(prefix="mux-", dir=folder) as temporary_name:
        temporary = Path(temporary_name)
        paths, expected, duration, duplicates = normalize(folder, plan, temporary)
        from recording_generations import assemble

        paths, reencoded = assemble(paths, plan, temporary, job, probe)
        metadata = [probe(p, job) for p in paths]
        types = [
            {s.get("codec_type") for s in m.get("streams", [])} & {"video", "audio"}
            for m in metadata
        ]
        if any(not t for t in types) or not expected <= set.union(*types):
            raise ValueError("Beklenen görüntü veya ses kayıtta eksik; çıktı tamamlanmadı.")
        if len(types) == 2 and (
            any(len(t) != 1 for t in types) or set.union(*types) != {"video", "audio"}
        ):
            raise ValueError("İz/codec nesilleri belirsiz; ses ile görüntü karıştırılmadı.")
        tracks = [{"type": "video" if "video" in t else "audio"} for t in types]
        starts = [float(m.get("format", {}).get("start_time", 0)) for m in metadata]
        if not all(finite(v) for v in starts):
            raise ValueError("İz başlangıcı doğrulanamadı.")
        if duration is None:
            duration = max(
                float(m["format"]["duration"]) + starts[i] - min(starts)
                for i, m in enumerate(metadata)
            )
        if not finite(duration) or duration <= 0:
            raise ValueError("Kayıt süresi doğrulanamadı.")
        final = temporary / ("final" + output.suffix.lower())
        command = browser_tracks.mux_command(job, tracks, paths, final)
        # Each input is normalized by FFmpeg; restore its measured offset relative to its sibling.
        for index in reversed(range(len(paths))):
            at = command.index(str(paths[index])) - 1
            command[at:at] = [
                "-protocol_whitelist",
                "file",
                "-f",
                "mov" if paths[index].suffix == ".mp4" else "matroska",
                "-itsoffset",
                str(starts[index] - min(starts)),
            ]
        command[-1:-1] = ["-fs", "629145600"]
        if plan.get("interrupted"):
            # Trim only an explicitly interrupted clip to its common playable interval.
            # Both inputs retain their measured offset; FFmpeg stream-copies the interval.
            delta = max(starts) - min(starts)
            # A sub-frame audio offset must not discard the first video keyframe in copy mode.
            command[-1:-1] = (["-ss", str(delta)] if delta > 0.08 else []) + ["-t", str(duration)]
        browser_tracks.run_tool(command, job)
        result = probe(final, job)
        logical_tracks = [{"type": kind} for kind in set.union(*types)]
        plan_check = (
            {"version": 3, "duration": duration} if duration is not None else {"version": 1}
        )
        browser_tracks.validate_output(result, job, plan_check, logical_tracks)
        if len(types) == 2:
            source_starts = {
                s["codec_type"]: float(s.get("start_time") or m["format"].get("start_time") or 0)
                for m in metadata
                for s in m.get("streams", [])
                if s.get("codec_type") in ("audio", "video")
            }
            final_starts = {
                s["codec_type"]: float(s.get("start_time") or 0)
                for s in result.get("streams", [])
                if s.get("codec_type") in ("audio", "video")
            }
            if (
                abs(
                    (source_starts["audio"] - source_starts["video"])
                    - (final_starts["audio"] - final_starts["video"])
                )
                > 0.1
            ):
                raise ValueError("Ses/görüntü başlangıç senkronu doğrulanamadı.")
        if not final.stat().st_size:
            raise ValueError("Birleştirilmiş dosya boş.")
        seconds = float(result["format"]["duration"])
        if not finite(seconds) or seconds <= 0:
            raise ValueError("Çıktı süresi doğrulanamadı.")
        # Copy atomically in the destination filesystem, including a different drive.
        fd, pending = tempfile.mkstemp(
            prefix=".akis-recording-", suffix=output.suffix, dir=output.parent
        )
        os.close(fd)
        try:
            shutil.copyfile(final, pending)
            os.replace(pending, output)
        finally:
            Path(pending).unlink(missing_ok=True)
    import download_service

    client = download_service.Client(directory)
    registered = client.call(
        "register_recording",
        {"path": str(output), "duration": seconds, "complete": plan.get("complete") is True},
    )
    return {
        "ok": True,
        "id": registered["id"],
        "path": str(output),
        "duration": seconds,
        "duplicates": duplicates,
        "reencoded": reencoded,
        "message": "Oynatma kaydı doğrulandı ve kaydedildi.",
    }
