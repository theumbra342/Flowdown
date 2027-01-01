"""One isolated track transport. Each process owns its own fragment thread pool."""

import hashlib
import json
import pathlib
import sys
import browser_streams
import browser_aes
import auth
import yt_dlp
from yt_dlp.downloader.hls import HlsFD
from yt_dlp.downloader.fragment import FragmentFD
from yt_dlp.downloader.dash import DashSegmentsFD
from yt_dlp.networking import Request
import browser_sidx
import browser_parts
from browser_fragment_pool import FragmentPool
from browser_renewal import read as renewal_state, verify_prefix
from browser_resume import FragmentCheckpoint, atomic
from media_redaction import redact

_append_fragments = FragmentFD.download_and_append_fragments
_append_fragment = FragmentFD._append_fragment


def committed_fragment(self, ctx, data):
    checkpoint = getattr(self.ydl, "akis_checkpoint", None)
    index = checkpoint.next_index() if checkpoint is not None else None
    if checkpoint is not None:
        checkpoint.begin_append()
    result = _append_fragment(self, ctx, data)
    if checkpoint is not None:
        checkpoint.commit(ctx, index)
    return result


FragmentFD._append_fragment = committed_fragment


def bounded_fragments(self, ctx, fragments, info_dict, **options):
    if info_dict.get("protocol") == "m3u8_native":
        # HlsFD skips resumed media pieces, but still emits EXT-X-MAP at index 1.
        # Appending that init again would corrupt a partially downloaded fMP4.
        completed = ctx.get("fragment_index", 0)
        fragments = (fragment for fragment in fragments if fragment["frag_index"] > completed)
    prefix = getattr(self.ydl, "akis_prefix_limit", None)
    if prefix:
        from itertools import takewhile

        fragments = takewhile(lambda fragment: fragment["frag_index"] <= prefix, fragments)
    checkpoint = getattr(self.ydl, "akis_checkpoint", None)
    if checkpoint is not None:

        def ordered(source):
            for fragment in source:
                checkpoint.schedule(fragment["frag_index"])
                yield fragment

        fragments = ordered(fragments)
    existing = options.pop("tpe", None)
    if existing is not None:
        return _append_fragments(self, ctx, fragments, info_dict, **options, tpe=existing)
    workers = max(1, int(self.params.get("concurrent_fragment_downloads", 1)))
    with FragmentPool(max_workers=workers, thread_name_prefix="akis-fragment") as pool:
        return _append_fragments(self, ctx, fragments, info_dict, **options, tpe=pool)


FragmentFD.download_and_append_fragments = bounded_fragments
_original_dash_fragments = DashSegmentsFD._get_fragments


def ranged_dash_fragments(self, fmt, ctx, extra_query):
    for fragment in _original_dash_fragments(self, fmt, ctx, extra_query):
        source = fmt["fragments"][fragment["frag_index"] - 1]
        if source.get("byte_range"):
            fragment["byte_range"] = source["byte_range"]
        yield fragment


DashSegmentsFD._get_fragments = ranged_dash_fragments


def emit(value):
    print("AKIS_TRACK:" + json.dumps(value, ensure_ascii=False), flush=True)


class Logger:
    def debug(self, text):
        pass

    def warning(self, text):
        pass

    def error(self, text):
        print(redact(text), file=sys.stderr, flush=True)


def run(request, emit_progress=emit):
    output = pathlib.Path(request["output"])
    output.parent.mkdir(parents=True, exist_ok=True)
    info = request["info"]
    fmt = info["formats"][0]
    # Fingerprints contain no keys and prevent stitching a changed VOD onto old pieces.
    identity_data = {"format": fmt, "duration": info.get("duration")}

    def hook(progress):
        if (
            request.get("verifyBytes")
            and (progress.get("downloaded_bytes") or 0) > request["verifyBytes"] + 1048576
        ):
            raise ValueError("Yenilenen kaynağın kayıtlı bayt aralığı eşleşmiyor.")
        if progress.get("status") in ("downloading", "finished"):
            emit_progress(
                {
                    k: progress.get(k)
                    for k in (
                        "status",
                        "downloaded_bytes",
                        "total_bytes",
                        "total_bytes_estimate",
                        "speed",
                        "eta",
                        "fragment_index",
                        "fragment_count",
                    )
                }
            )

    options = {
        "quiet": True,
        "no_warnings": True,
        "logger": Logger(),
        "noplaylist": True,
        "cachedir": False,
        "outtmpl": str(output),
        "format": fmt["format_id"],
        "continuedl": True,
        "overwrites": False,
        "fixup": "never",
        "hls_prefer_native": True,
        "skip_unavailable_fragments": False,
        "concurrent_fragment_downloads": request["connections"],
        "ratelimit": request.get("rate") or None,
        "socket_timeout": 20,
        "retries": 5,
        "fragment_retries": 5,
        "file_access_retries": 3,
        "cookiefile": request.get("cookies") or None,
        "http_headers": info.get("http_headers", {}),
        "source_address": "0.0.0.0" if request.get("ipv4") else None,
        "progress_hooks": [hook],
    }
    with yt_dlp.YoutubeDL(options) as downloader:
        downloader.cookiejar.set_policy(auth.cookie_policy())
        downloader.akis_prefix_limit = request.get("verifyPrefix")
        original_open = downloader.urlopen
        strict_ranges = {
            Request(fragment["url"]).url
            for fragment in fmt.get("fragments", [])
            if fragment.get("byte_range")
        }

        def open_checked(request):
            response = original_open(request)
            # A normal partial-file resume may restart from HTTP 200 safely in yt-dlp.
            # Manifest-defined subranges must never accept a whole-file response.
            if getattr(request, "url", None) in strict_ranges:
                return browser_sidx.checked_response(response, getattr(request, "headers", {}))
            return response

        downloader.urlopen = open_checked
        if fmt.get("akis_index"):
            strict_ranges.add(Request(fmt["akis_index"]["url"]).url)
            fmt = browser_sidx.resolve(downloader, fmt)
            strict_ranges.update(
                Request(fragment["url"]).url
                for fragment in fmt["fragments"]
                if fragment.get("byte_range")
            )
            info = {**info, "formats": [fmt]}
            identity_data = {"format": fmt, "duration": info.get("duration")}
        parts = fmt.get("akis_parts")
        if fmt["protocol"] == "m3u8_native":
            text = fmt.get("hls_media_playlist_data")
            url = fmt["url"]
            if text is None:
                with downloader.urlopen(url) as response:
                    text = response.read(browser_streams.MAX_TEXT + 1).decode("utf-8-sig")
                    url = response.url
            parsed = browser_streams.hls(text, url)
            for segment in parsed["segments"]:
                for fragment in (segment, segment.get("initialization") or {}):
                    if fragment.get("byte_range"):
                        strict_ranges.add(Request(fragment["url"]).url)
            if parsed["variants"] or parsed["live"]:
                raise ValueError("Seçilen HLS kaynağı sonlu bir medya listesi olmalı.")
            parts = browser_parts.hls_parts(fmt, parsed)
            if not parts and text.count("#EXT-X-MAP:") > 1:
                text = browser_parts.playlist(parsed["segments"])
            if any(part.get("key") for part in parsed["segments"]) and any(
                tag in text for tag in ("#ANVATO-SEGMENT-INFO", "#UPLYNK-SEGMENT")
            ):
                raise ValueError("Bu özel şifreli HLS listesi için yt-dlp yöntemini seç.")
            keys = browser_aes.fragment_keys(parsed) if not parts else {}

            def decryptor(fd, track_info):
                def fetch_key(url):
                    with fd.ydl.urlopen(fd._prepare_url(track_info, url)) as response:
                        return response.read(17)

                return browser_aes.SegmentDecryptor(keys, fetch_key)

            # Adapt only this private worker process; normal yt-dlp remains untouched.
            HlsFD.decrypter = decryptor
            fmt["url"] = url
            fmt["hls_media_playlist_data"] = text
            identity_data = {
                "format": {k: v for k, v in fmt.items() if k != "hls_media_playlist_data"},
                "playlist": text,
                "duration": info.get("duration"),
            }
        fingerprint = hashlib.sha256(
            json.dumps(identity_data, sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()
        checkpoint = output.with_suffix(output.suffix + ".identity.json")
        if checkpoint.exists():
            if renewal_state(checkpoint).get("sha256") != fingerprint:
                verify_prefix(
                    request,
                    info,
                    fmt,
                    parsed if fmt["protocol"] == "m3u8_native" else None,
                    output,
                    fingerprint,
                    checkpoint,
                    parts,
                    run,
                    emit_progress,
                )
        else:
            if output.exists() or pathlib.Path(str(output) + ".part").exists():
                raise ValueError("Parça kimliği bulunamadı; yeni bir indirme başlat.")
            atomic(checkpoint, {"sha256": fingerprint})
        if parts:
            return browser_parts.download(request, parts, run, emit_progress)
        integrity = (
            FragmentCheckpoint(output, fingerprint)
            if fmt["protocol"] in ("m3u8_native", "http_dash_segments")
            else None
        )
        downloader.akis_checkpoint = integrity
        result = downloader.process_ie_result(info, download=True)
        if not output.is_file() or not output.stat().st_size:
            raise ValueError("İndirilen iz doğrulanamadı.")
        if integrity is not None:
            integrity.complete()
        emit_progress(
            {"status": "complete", "path": str(output), "downloaded_bytes": output.stat().st_size}
        )


if __name__ == "__main__":
    try:
        payload = sys.stdin.buffer.read(24 * 1024 * 1024 + 1)
        if len(payload) > 24 * 1024 * 1024:
            raise ValueError("İz planı çok büyük.")
        run(json.loads(payload))
    except Exception as error:
        print("AKIS_TRACK_ERROR:" + redact(error)[-1500:], file=sys.stderr, flush=True)
        sys.exit(1)
