"""Selective yt-dlp fallback: bound selection, encrypted plans, isolated URL generations."""

import base64
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import re
from file_retry import remove_verified_staging
import tempfile
import uuid
from urllib.parse import urljoin

import auth
import browser_sites
import download_analysis
from download_model import valid_url

MAX_BYTES = 1024 * 1024
FORMAT_FIELDS = (
    "format_id",
    "url",
    "manifest_url",
    "fragment_base_url",
    "protocol",
    "ext",
    "vcodec",
    "acodec",
    "width",
    "height",
    "fps",
    "tbr",
    "abr",
    "vbr",
    "asr",
    "filesize",
    "filesize_approx",
    "language",
    "audio_channels",
    "http_headers",
    "fragments",
    "container",
    "format_note",
    "preference",
    "quality",
    "source_preference",
    "extra_param_to_segment_url",
    "extra_param_to_key_url",
    "hls_media_playlist_data",
    "format_index",
)


def command_base():
    """Browser transport uses the bundled library, as native track workers already do."""
    import core
    import sys

    base = core.ytdlp_base()
    flags = base[base.index("--ignore-config") :]
    python = core.ROOT / "runtime/python.exe"
    if not python.is_file():
        python = Path(sys.executable)
    return [
        str(python),
        "-u",
        "-B",
        "-X",
        "utf8",
        str(core.ROOT / "app/browser_extractor_worker.py"),
        *flags,
        "--no-cache-dir",
    ]


def extract(
    url,
    cookie_path=None,
    user_agent="",
    referer="",
    cancel=None,
    generic=False,
    *,
    browser_page=None,
):
    import core

    args = ["--cookies", str(cookie_path)] if cookie_path else []
    if user_agent:
        args += ["--user-agent", user_agent]
    if referer:
        args += ["--referer", valid_url(referer)]
    if generic:
        args += ["--force-generic-extractor"]
    base, options = command_base, {}
    if browser_page is not None:
        from browser_page import validate

        validate(browser_page, url)
        base = lambda: command_base() + ["--akis-chromium-page"]
        options["stdin_data"] = json.dumps(browser_page, ensure_ascii=False).encode("utf-8")
    return download_analysis.extract_info(
        valid_url(url), args, cancel, base, core.process_options, core.stop_process, **options
    )


def clean_info(info):
    if info.get("_type", "video") != "video" or info.get("entries") is not None:
        raise ValueError("Çalma listesi yerine tek bir video seç.")
    if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming"):
        raise ValueError(
            "Canlı kayıt için Otomatik veya Tarayıcı yöntemini seç; yt-dlp yardımcı yolu tamamlanmış kayıtlar içindir."
        )
    formats = info.get("formats") or [info]
    if not 1 <= len(formats) <= 256:
        raise ValueError("yt-dlp kalite sayısı sınırı aşıldı.")
    result = {
        key: info.get(key) for key in ("id", "extractor_key", "extractor", "title", "duration")
    }
    result["formats"] = []
    for original in formats:
        if original.get("has_drm"):
            continue
        if original.get("hls_aes"):
            raise ValueError(
                "Extractor'a özel AES anahtar ayarı gerekiyor; tarayıcıyla yeniden yakala."
            )
        item = {k: original[k] for k in FORMAT_FIELDS if original.get(k) is not None}
        if not re.fullmatch(r"[\w.-]{1,128}", str(item.get("format_id", ""))):
            continue
        if item.get("protocol") not in (None, "http", "https", "m3u8_native", "http_dash_segments"):
            continue
        for key in ("extra_param_to_segment_url", "extra_param_to_key_url"):
            if key in item and (
                not isinstance(item[key], str)
                or len(item[key]) > 8192
                or any(ord(c) < 32 for c in item[key])
            ):
                raise ValueError("Geçersiz yayın sorgu parametresi.")
        if "hls_media_playlist_data" in item and not isinstance(
            item["hls_media_playlist_data"], str
        ):
            raise ValueError("Geçersiz HLS liste verisi.")
        if "format_index" in item and (
            type(item["format_index"]) is not int or not 0 <= item["format_index"] < 64
        ):
            raise ValueError("Geçersiz HLS süreksizlik seçimi.")
        item["url"] = valid_url(item.get("url"))
        for key in ("manifest_url", "fragment_base_url"):
            if item.get(key):
                valid_url(item[key])
        headers = item.get("http_headers") or info.get("http_headers") or {}
        if not isinstance(headers, dict) or len(headers) > 32:
            raise ValueError("Geçersiz yayın başlıkları.")
        item["http_headers"] = {
            str(k): str(v)
            for k, v in headers.items()
            if str(k).lower() not in ("cookie", "cookie2")
        }
        if any(
            len(k) > 128 or len(v) > 8192 or any(ord(c) < 32 for c in k + v)
            for k, v in item["http_headers"].items()
        ):
            raise ValueError("Geçersiz yayın başlıkları.")
        fragments = item.get("fragments") or []
        if not isinstance(fragments, list) or len(fragments) > 100000:
            raise ValueError("Yayın parça sınırı aşıldı.")
        if fragments:
            safe = []
            for f in fragments:
                fragment = {
                    k: f[k]
                    for k in ("url", "path", "duration", "range", "fragment_index")
                    if k in f
                }
                valid_url(
                    urljoin(
                        item.get("fragment_base_url") or item["url"],
                        f.get("url") or f.get("path") or "",
                    )
                )
                safe.append(fragment)
            item["fragments"] = safe
        result["formats"].append(item)
    if not result["formats"]:
        raise ValueError("Desteklenen, DRM içermeyen video izi bulunamadı.")
    # Without CODECS, yt-dlp treats an HLS video as possibly muxed and can discard
    # the explicitly chosen external audio. Only normalize matching master groups;
    # known muxed codecs and unrelated audio manifests retain their original meaning.
    audio_masters = {
        f.get("manifest_url")
        for f in result["formats"]
        if f.get("vcodec") == "none" and f.get("manifest_url")
    }
    for item in result["formats"]:
        if (
            item.get("protocol") == "m3u8_native"
            and item.get("height")
            and item.get("acodec") is None
            and item.get("manifest_url") in audio_masters
        ):
            item["acodec"] = "none"
    ids = [f["format_id"] for f in result["formats"]]
    if len(ids) != len(set(ids)):
        raise ValueError("Yayın kalite kimlikleri belirsiz; yeniden yakala.")
    pack(result)  # Enforce a serialized bound before crossing the worker/service boundary.
    return result


def pack(value):
    data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("yt-dlp yayın bilgisi çok büyük; tarayıcıyla yeniden yakala.")
    return data


def seal(value):
    return base64.b64encode(auth.MAGIC + auth.protect(pack(value))).decode("ascii")


def unseal(value):
    if not isinstance(value, str) or len(value) > MAX_BYTES * 2:
        raise ValueError("Geçersiz yt-dlp planı.")
    data = base64.b64decode(value, validate=True)
    if not data.startswith(auth.MAGIC):
        raise ValueError("yt-dlp planı doğrulanamadı.")
    return json.loads(auth.unprotect(data[len(auth.MAGIC) :]))


def analyze(message, cookie_path=None, user_agent=""):
    options = {}
    if message.get("browserPage") is not None:
        if message.get("withSession") is not True:
            raise ValueError("Chromium sayfasını kullanmak için oturum izni gerekiyor.")
        options["browser_page"] = message["browserPage"]
    info, generic = extract(
        message["url"], cookie_path, user_agent, message.get("referer", ""), **options
    )
    proof = browser_sites.binding(info, message)
    info = clean_info(info)
    # A generic extractor may omit the duration and return only one MPD Period.
    # Retain a duration independently verified by our captured finite manifest.
    import browser_manifest

    observed = browser_manifest.captured_manifest(message)
    if observed and not observed.get("live") and observed.get("duration"):
        expected = observed["duration"]
        if info.get("duration") and abs(info["duration"] - expected) > 0.35:
            raise ValueError(
                "yt-dlp süresi yakalanan manifestle eşleşmiyor; eksik kayıt indirilmedi."
            )
        info["duration"] = expected
    # A resource observation authorizes only matching qualities and their audio tracks.
    if proof["kind"] == "resource":
        info["formats"] = [
            f
            for f in info["formats"]
            if f["format_id"] in proof["formats"] or f.get("vcodec") == "none"
        ]
    if not info["formats"]:
        raise ValueError(
            "Seçilen kaynağa ait desteklenen kalite bulunamadı; tarayıcıyla yeniden yakala."
        )
    metadata = download_analysis.video_metadata(
        info, message["url"], message.get("referer", ""), user_agent, generic
    )
    metadata["extractorPlan"] = seal(
        {"version": 1, "url": message["url"], "generic": generic, "proof": proof, "info": info}
    )
    metadata["extractorEvidence"] = proof["kind"]
    metadata["chromiumPageUsed"] = bool(options)
    return metadata


def select(info, selector):
    """Use yt-dlp's existing selector, then freeze the resulting exact format IDs."""
    from yt_dlp import YoutubeDL

    formats = info["formats"]
    with YoutubeDL({"quiet": True, "no_warnings": True}, auto_init=False) as ydl:
        values = list(
            ydl.build_format_selector(selector)(
                {
                    "formats": formats,
                    "has_merged_format": any(
                        f.get("vcodec") != "none" and f.get("acodec") != "none" for f in formats
                    ),
                    "incomplete_formats": all(f.get("vcodec") == "none" for f in formats)
                    or all(f.get("acodec") == "none" for f in formats),
                }
            )
        )
    if len(values) != 1:
        raise ValueError("Seçilen kalite artık bulunmuyor; yeniden incele.")
    tracks = values[0].get("requested_formats") or values
    return [dict(t) for t in tracks]


def path(directory, identifier):
    if not isinstance(identifier, str) or not re.fullmatch(r"[0-9a-f]{32}", identifier):
        raise ValueError("Geçersiz yt-dlp plan kimliği.")
    return Path(directory) / "extractor-plans" / (identifier + ".plan")


def store(directory, identifier, envelope, selector):
    value = unseal(envelope)
    tracks = select(value["info"], selector)
    value["selected"] = [f["format_id"] for f in tracks]
    value["trackShape"] = [shape(f) for f in tracks]
    value["generation"] = uuid.uuid4().hex
    target = path(directory, identifier)
    target.parent.mkdir(exist_ok=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(seal(value), encoding="ascii")
    os.replace(temporary, target)
    return identifier


def discard(directory, identifier):
    if identifier:
        path(directory, identifier).unlink(missing_ok=True)


def shape(track):
    return {
        key: track.get(key)
        for key in ("format_id", "vcodec", "acodec", "width", "height", "language", "ext")
    }


def renewed(plan, info):
    """A new address may authorize a new generation, never reuse older partial bytes."""
    current = {
        "site": str(info.get("extractor_key") or info.get("extractor") or "").lower(),
        "id": str(info.get("id") or ""),
    }
    if current != plan["proof"]["identity"]:
        raise ValueError("Kaynak başka video döndürdü. Eski parçalar korundu; yeniden yakala.")
    fresh = clean_info(info)
    before, after = plan["info"].get("duration"), fresh.get("duration")
    if before is not None and (
        type(after) not in (int, float) or not math.isfinite(after) or abs(after - before) > 0.35
    ):
        raise ValueError("Videonun süresi değişti. Eski parçalar korundu; yeniden yakala.")
    by_id = {f["format_id"]: f for f in fresh["formats"]}
    tracks = [by_id.get(fid) for fid in plan["selected"]]
    if any(t is None for t in tracks) or [shape(t) for t in tracks] != plan["trackShape"]:
        raise ValueError(
            "Seçilen görüntü/ses izi değişti. Başka kaliteye geçilmedi; yeniden incele."
        )
    # Duplicate IDs are ambiguous and must never pick the last entry silently.
    if len(by_id) != len(fresh["formats"]):
        raise ValueError("Yayın kalite kimlikleri belirsiz; yeniden yakala.")
    fresh["formats"] = tracks
    return fresh, hashlib.sha256(pack(fresh)).hexdigest()


def save_plan(directory, identifier, value):
    target = path(directory, identifier)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(seal(value), encoding="ascii")
    os.replace(temporary, target)


def refresh(directory, job, cookie_path, user_agent):
    plan = unseal(path(directory, job.extractor_plan).read_text(encoding="ascii"))
    if plan["proof"]["kind"] != "site":
        raise ValueError(
            "Yayın adresinin süresi dolmuş olabilir. Videoyu tekrar oynatıp yeniden yakala; "
            "eski indirmeyi silmen gerekmez. Yeni yakalama ayrı indirme olarak başlar, parçalar karışmaz."
        )

    class Cancel:
        def is_set(self):
            return bool(job.request)

    info, _ = extract(
        plan["url"],
        cookie_path,
        user_agent or job.user_agent,
        job.referer,
        Cancel(),
        plan["generic"],
    )
    fresh, _ = renewed(plan, info)
    plan["info"] = fresh
    # Even identical URL strings can serve new bytes after expiry: always a fresh namespace.
    plan["generation"] = uuid.uuid4().hex
    save_plan(directory, job.extractor_plan, plan)


@contextlib.contextmanager
def prepared(directory, job):
    plan = unseal(path(directory, job.extractor_plan).read_text(encoding="ascii"))
    fresh, digest = renewed(plan, plan["info"])
    generation = plan["generation"]
    if not re.fullmatch(r"[0-9a-f]{32}", generation):
        raise ValueError("Geçersiz yt-dlp aktarım nesli.")
    if job.extractor_plan != job.id or not re.fullmatch(r"[0-9a-f]{32}", job.id):
        raise ValueError("İndirme planı ve aktarım kimliği eşleşmiyor.")
    owner = Path(job.folder) / (".akis-extractor-" + job.id)
    if (
        owner.is_symlink()
        or owner.is_junction()
        or owner.resolve().parent != Path(job.folder).resolve()
    ):
        raise ValueError("Geçici indirme klasörü doğrulanamadı.")
    folder = owner / (generation + "-" + digest[:16])
    if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != owner.resolve():
        raise ValueError("Geçici aktarım yolu doğrulanamadı.")
    folder.mkdir(parents=True, exist_ok=True)
    marker = owner / "owner.json"
    if marker.exists() and json.loads(marker.read_text()).get("job") != job.id:
        raise ValueError("Geçici klasör başka indirmeye ait.")
    marker.write_text(json.dumps({"job": job.id}), encoding="utf-8")
    temporary = Path(directory) / "temporary-sessions"
    temporary.mkdir(exist_ok=True)
    fd, filename = tempfile.mkstemp(prefix="manifest-extractor-", suffix=".json", dir=temporary)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(fresh, out, ensure_ascii=False, allow_nan=False)
        yield (
            {
                "info_path": filename,
                "selector": "+".join(plan["selected"]),
                "output_template": str(folder).replace("%", "%%") + os.sep + "media.%(ext)s",
            },
            fresh,
        )
    finally:
        Path(filename).unlink(missing_ok=True)


def download(manager, job, cookie_path, user_agent):
    for attempt in range(2):
        try:
            return download_snapshot(manager, job, cookie_path, user_agent)
        except (ValueError, RuntimeError) as error:
            manager._update(job, path="")
            if (
                job.request
                or attempt
                or not re.search(r"HTTP(?: Error)?[ :]*(?:403|410)\b", str(error), re.I)
            ):
                raise
            manager._log(
                job,
                "Kaynak adresi yenileniyor; video/iz kimliği doğrulanacak ve yeni parçalar ayrı tutulacak.",
            )
            try:
                refresh(manager.directory, job, cookie_path, user_agent)
            except (ValueError, RuntimeError) as renewal_error:
                from browser_page import ChromiumPageRequired
                from download_model import friendly_error

                if (
                    not isinstance(renewal_error, ChromiumPageRequired)
                    and "phantomjs" not in str(renewal_error).lower()
                ):
                    raise
                raise ValueError(
                    "İlk aktarım başarısız oldu; eski yayın adresi yenilenemedi. "
                    + friendly_error(renewal_error)
                    + " İndirilenler’de Tarayıcıdan yeniden yakala seçeneğini kullan."
                ) from None
            manager._update(job, path="", downloaded=0, percent=0)


def download_snapshot(manager, job, cookie_path, user_agent):
    import browser_tracks
    from browser_parts import duration_check

    with prepared(manager.directory, job) as (options, info):
        manager._video_process(job, cookie_path, user_agent, **options)
        if job.request:
            return
        temporary = Path(job.path)
        owner = Path(job.folder) / (".akis-extractor-" + job.id)
        if not temporary.resolve().is_relative_to(owner.resolve()):
            raise ValueError("yt-dlp çıktı yolu doğrulanamadı.")
        probe = json.loads(
            browser_tracks.run_tool(
                [
                    __import__("core").tool("ffprobe"),
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,start_time,duration:stream_tags=DURATION:format=duration",
                    "-of",
                    "json",
                    str(temporary),
                ],
                job,
            )
        )
        if job.request:
            return
        types = {s["codec_type"] for s in probe.get("streams", [])}
        tracks = info["formats"]
        want_video = not job.audio and any(f.get("vcodec") != "none" for f in tracks)
        want_audio = job.audio or any(f.get("acodec") != "none" for f in tracks)
        if want_video and "video" not in types or want_audio and "audio" not in types:
            raise ValueError(
                "yt-dlp çıktısında gerekli görüntü veya ses eksik; dosya yayınlanmadı."
            )
        if info.get("duration"):
            duration_check(probe, info["duration"])
        final = Path(job.folder) / (job.filename + "." + ("mp3" if job.audio else job.container))
        os.replace(temporary, final)
        manager._update(
            job, path=str(final), downloaded=final.stat().st_size, total=final.stat().st_size
        )
    # Cleanup after publishing must not turn a verified final file into a failed job.
    try:
        discard(manager.directory, job.extractor_plan)
        if (
            not owner.is_symlink()
            and not owner.is_junction()
            and owner.resolve().parent == Path(job.folder).resolve()
            and json.loads((owner / "owner.json").read_text()).get("job") == job.id
        ):
            remove_verified_staging(owner)
    except (OSError, ValueError):
        manager._log(job, "Doğrulanmış dosya hazır; geçici aktarım verileri şu anda silinemedi.")
