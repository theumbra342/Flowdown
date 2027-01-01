"""Join verified, continuous init generations by logical track, with bounded work."""

import math
import shutil
import browser_tracks
import core


def signature(stream):
    return tuple(
        stream.get(k)
        for k in (
            "codec_type",
            "codec_name",
            "profile",
            "width",
            "height",
            "pix_fmt",
            "sample_rate",
            "channels",
            "channel_layout",
            "extradata_hash",
            "time_base",
        )
    )


def assemble(paths, plan, temporary, job, probe):
    groups = {}
    for file in paths:
        entries = [e for e in plan["entries"] if e["file"] == file.name]
        owner = entries[0].get("bufferId", file.name)
        meta = probe(file, job)
        streams = [s for s in meta.get("streams", []) if s.get("codec_type") in ("video", "audio")]
        kinds = tuple(sorted(s["codec_type"] for s in streams))
        if not kinds or len(kinds) != len(set(kinds)):
            raise ValueError("Kayıtta iz türü belirsiz; nesiller birleştirilmedi.")
        group = groups.setdefault(kinds, [])
        if group and group[0]["owner"] != owner:
            raise ValueError("Aynı türde farklı oynatıcı izleri birleştirilemez.")
        fragments = [f for e in entries for f in e.get("fragments", [])]
        start = min(
            (f["start"] for f in fragments),
            default=float(meta.get("format", {}).get("start_time", 0)),
        )
        end = max(
            (f["end"] for f in fragments),
            default=start + float(meta.get("format", {}).get("duration", 0)),
        )
        if not all(math.isfinite(v) for v in (start, end)) or end <= start:
            raise ValueError("Kayıt neslinin süresi doğrulanamadı.")
        group.append(
            dict(
                file=file,
                owner=owner,
                streams=streams,
                start=start,
                end=end,
                presentation=float(meta.get("format", {}).get("start_time", start)),
            )
        )
    if len(groups) > 2 or (len(groups) == 2 and set(groups) != {("video",), ("audio",)}):
        raise ValueError("Kayıt nesillerinin görüntü/ses eşlemesi belirsiz.")
    outputs, reencoded = [], False
    for number, (kinds, group) in enumerate(groups.items()):
        if len(group) == 1:
            outputs.append(group[0]["file"])
            continue
        group.sort(key=lambda row: row["start"])
        if any(abs(a["end"] - b["start"]) > 0.08 for a, b in zip(group, group[1:])):
            raise ValueError(
                "Kalite geçişinde zaman boşluğu/çakışması var; eksik kayıt birleştirilmedi."
            )
        expected = [signature(s) for s in group[0]["streams"]]
        convert = any([signature(s) for s in row["streams"]] != expected for row in group[1:])
        reencoded |= convert
        lines = ["ffconcat version 1.0"]
        for index, row in enumerate(group):
            file = row["file"]
            seconds = row["end"] - row["start"]
            if convert:
                if shutil.disk_usage(temporary).free < 67108864:
                    raise ValueError("Kalite dönüşümü için geçici disk alanı yetersiz.")
                output = temporary / f"normalized-{number}-{index}.mkv"
                command = [
                    core.tool("ffmpeg"),
                    "-hide_banner",
                    "-nostdin",
                    "-loglevel",
                    "warning",
                    "-y",
                    "-protocol_whitelist",
                    "file",
                    "-f",
                    "mov" if file.suffix == ".mp4" else "matroska",
                    "-i",
                    str(file),
                    "-t",
                    str(seconds),
                ]
                for stream in group[0]["streams"]:
                    if stream["codec_type"] == "video":
                        width, height = stream.get("width", 0), stream.get("height", 0)
                        if not (
                            0 < width <= 7680
                            and 0 < height <= 4320
                            and width % 2 == height % 2 == 0
                        ):
                            raise ValueError("Kalite dönüşümünün hedef çözünürlüğü desteklenmiyor.")
                        command += [
                            "-map",
                            "0:v:0",
                            "-vf",
                            f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1",
                            "-c:v",
                            "libx264",
                            "-preset",
                            "veryfast",
                            "-crf",
                            "18",
                            "-pix_fmt",
                            "yuv420p",
                            "-threads",
                            "2",
                            "-fps_mode",
                            "passthrough",
                        ]
                    else:
                        rate, channels = (
                            int(stream.get("sample_rate", 0)),
                            stream.get("channels", 0),
                        )
                        if not (8000 <= rate <= 192000 and 1 <= channels <= 8):
                            raise ValueError("Kalite dönüşümünün ses biçimi desteklenmiyor.")
                        command += [
                            "-map",
                            "0:a:0",
                            "-c:a",
                            "aac",
                            "-ar",
                            str(rate),
                            "-ac",
                            str(channels),
                        ]
                command += ["-fs", "629145600", str(output)]
                browser_tracks.run_tool(command, job)
                browser_tracks.validate_output(
                    probe(output, job),
                    job,
                    {"version": 3, "duration": seconds},
                    [{"type": k} for k in kinds],
                )
                file = output
            # Only application-generated basenames in the private temporary directory.
            lines += [f"file {file.name}"]
            if not convert:
                lines += [f"inpoint {row['start']}", f"outpoint {row['end']}"]
            lines += [f"duration {seconds}"]
        # FFmpeg resolves relative segments as URLs. A '#' in the Windows temp
        # path would truncate the base URL, so supply just the local manifest name.
        listing = temporary / f"concat-{number}.txt"
        listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
        output = temporary / f"joined-{number}.mkv"
        browser_tracks.run_tool(
            [
                core.tool("ffmpeg"),
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "warning",
                "-y",
                "-protocol_whitelist",
                "file",
                "-f",
                "concat",
                "-safe",
                "1",
                "-i",
                listing.name,
                "-map",
                "0:v?",
                "-map",
                "0:a?",
                "-c",
                "copy",
                "-fs",
                "629145600",
                str(output),
            ],
            job,
            cwd=temporary,
        )
        # Retain the measured initial offset so the existing final mux keeps A/V alignment.
        first = group[0]["presentation"]
        if abs(first) > 0.000001:
            shifted = temporary / f"shifted-{number}.mkv"
            browser_tracks.run_tool(
                [
                    core.tool("ffmpeg"),
                    "-hide_banner",
                    "-nostdin",
                    "-loglevel",
                    "warning",
                    "-y",
                    "-protocol_whitelist",
                    "file",
                    "-f",
                    "matroska",
                    "-itsoffset",
                    str(first),
                    "-i",
                    str(output),
                    "-map",
                    "0",
                    "-c",
                    "copy",
                    "-copyts",
                    "-avoid_negative_ts",
                    "disabled",
                    str(shifted),
                ],
                job,
            )
            output = shifted
        outputs.append(output)
    return outputs, reencoded
