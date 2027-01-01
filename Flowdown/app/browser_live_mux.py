"""Normalize recorded groups and publish a verified, explicitly bounded recording."""

import os
from pathlib import Path
import shutil
import browser_parts
import browser_tracks
import browser_streams as s
from browser_live_io import Interrupted


def finish(manager, job, plan, journal):
    import core

    tracks = journal.state["tracks"]
    if not all(t["duration"] > 0 and t["groups"] for t in tracks):
        raise s.Unsupported("Kaydedilmiş tam ses/görüntü parçası yok; boş kayıt kaydedilmedi.")
    expected = min(t["duration"] for t in tracks)
    if not job.live_finish and any(abs(t["duration"] - expected) > 0.35 for t in tracks):
        raise s.Unsupported(
            "Yayın sonunda ses/görüntü süreleri uyuşmuyor; eksik kayıt tamamlanmadı."
        )
    starts = [t.get("start") for t in tracks]
    if all(v is not None for v in starts) and max(starts) - min(starts) > 0.1:
        raise s.Unsupported(
            "Canlı ses/görüntü başlangıçları hizalı değil; bozuk kayıt yayımlanmadı."
        )
    manager._update(job, status="merging", speed=0, eta=None, total=None)
    inputs = []
    media_starts = []
    for index, track in enumerate(tracks):
        lines = ["ffconcat version 1.0"]
        signature = None
        for number, group in enumerate(track["groups"]):
            raw = journal.raw(group["name"])
            info = browser_parts.probe(raw)
            current = browser_parts.stream_signature(info)
            if not current or signature is not None and signature != current:
                raise s.Unsupported(
                    "Canlı yayında codec/init uyumsuzluğu var; kayıt grupları birleştirilmedi."
                )
            signature = current
            if number == 0:
                media_starts.append(float(info.get("format", {}).get("start_time") or 0))
            out = journal.folder / f"normalized-{index}-{number}.mkv"
            browser_tracks.run_tool(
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
                    str(group["duration"]),
                    "-avoid_negative_ts",
                    "make_zero",
                    str(out),
                ],
                job,
            )
            if job.request:
                raise Interrupted()
            browser_parts.duration_check(browser_parts.probe(out), group["duration"])
            lines.extend(
                ["file '" + out.name + "'", "duration " + format(group["duration"], ".9f")]
            )
        listing = journal.folder / f"join-{index}.ffconcat"
        listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
        inputs.append(listing)
    if len(media_starts) > 1 and max(media_starts) - min(media_starts) > 0.35:
        raise s.Unsupported("Ses/görüntü gerçek zaman damgaları uyuşmuyor; kayıt yayımlanmadı.")
    extension = "mp3" if job.audio else job.container
    temporary = journal.folder / ("final." + extension)
    cmd = [core.tool("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    for item in inputs:
        cmd += ["-f", "concat", "-safe", "1", "-i", item.name]
    if job.audio:
        audio = next((i for i, t in enumerate(plan["formats"]) if t["type"] == "audio"), 0)
        cmd += ["-map", f"{audio}:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "192k"]
    elif len(inputs) == 2:
        video = next(i for i, t in enumerate(plan["formats"]) if t["type"] == "video")
        audio = next(i for i, t in enumerate(plan["formats"]) if t["type"] == "audio")
        cmd += ["-map", f"{video}:v:0", "-map", f"{audio}:a:0", "-c", "copy"]
    else:
        cmd += ["-map", "0:v?", "-map", "0:a?", "-c", "copy"]
    cmd += ["-t", str(expected), str(temporary)]
    browser_tracks.run_tool(cmd, job, cwd=journal.folder)
    if job.request:
        raise Interrupted()
    info = browser_parts.probe(temporary)
    kinds = {v["codec_type"] for v in info.get("streams", [])}
    want_video = not job.audio and any(t["type"] == "video" for t in plan["formats"])
    want_audio = job.audio or any(
        t["type"] == "audio"
        or any(c in t.get("codecs", "") for c in ("mp4a", "opus", "ac-3", "ec-3"))
        for t in plan["formats"]
    )
    if want_video and "video" not in kinds or want_audio and "audio" not in kinds:
        raise s.Unsupported("Kaydın gerekli ses/görüntü izi eksik; çıktı yayımlanmadı.")
    browser_parts.duration_check(info, expected)
    final = Path(job.folder) / (job.filename + "." + extension)
    os.replace(temporary, final)
    manager._update(
        job,
        path=str(final),
        recorded_seconds=expected,
        downloaded=final.stat().st_size,
        total=final.stat().st_size,
    )
    if (
        journal.folder.resolve().parent == Path(job.folder).resolve()
        and journal.state["job"] == job.id
    ):
        try:
            shutil.rmtree(journal.folder)
        except OSError:
            manager._log(job, "Canlı kayıt doğrulandı; geçici kayıt klasörü şu anda temizlenemedi.")
