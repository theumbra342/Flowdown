"""Link analysis: direct probe, extractor fallback, cancellation and metadata."""

from __future__ import annotations
import json
import re
import subprocess
import time
from download_model import valid_url, friendly_error, video_choices, tls_reset


def analyze(
    url: str,
    mode="auto",
    cancel=None,
    cookie_path=None,
    user_agent="",
    referer="",
    *,
    probe_file,
    ytdlp_base,
    process_options,
    stop_process,
) -> dict:
    url = valid_url(url)
    if mode != "video":
        try:
            direct = probe_file(url, cookie_path, user_agent, referer)
            if mode == "direct" or direct["looks_file"]:
                if direct["mime"] in ("text/html", "application/xhtml+xml"):
                    raise ValueError(
                        "Bu link bir web sayfası. Türü “Video sayfası” seç veya doğrudan dosya linkini kullan."
                    )
                direct.update(referer=referer, user_agent=user_agent)
                return direct
        except Exception as e:
            if mode == "direct":
                raise ValueError(friendly_error(e)) from None
    args = (
        (["--cookies", cookie_path] if cookie_path else [])
        + (["--user-agent", user_agent] if user_agent else [])
        + (["--referer", valid_url(referer)] if referer else [])
    )
    info, generic = extract_info(url, args, cancel, ytdlp_base, process_options, stop_process)
    return video_metadata(info, url, referer, user_agent, generic)


def extract_info(url, args, cancel, ytdlp_base, process_options, stop_process, *, stdin_data=None):
    """Try the site extractor, then generic only for extraction failures."""
    started = time.monotonic()
    for fallback in (False, True):
        if cancel and cancel.is_set():
            raise ValueError("Analiz iptal edildi.")
        cmd = (
            ytdlp_base()
            + args
            + (["--force-generic-extractor"] if fallback else [])
            + ["--dump-single-json", "--skip-download", "--no-warnings", "--", url]
        )
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **({"stdin": subprocess.PIPE} if stdin_data is not None else {}),
            **process_options(),
        )
        out, err = wait_output(proc, cancel, started, stop_process, stdin_data=stdin_data)
        if not proc.returncode:
            return json.loads(out), fallback
        message = err.decode("utf-8", "replace").strip()
        if "phantomjs not found" in message.lower():
            from browser_page import ChromiumPageRequired

            raise ChromiumPageRequired()
        if stdin_data is None and "unable to download webpage" in message.lower():
            from browser_page import ChromiumPageRequired, same_video

            reason = (
                "TLS_RESET"
                if tls_reset(message)
                else "PAGE_GONE"
                if re.search(r"HTTP(?: Error)?[ :]*410\b", message, re.I)
                else None
            )
            if reason and same_video(url, url):
                raise ChromiumPageRequired(reason)
        if (
            stdin_data is not None
            or fallback
            or not any(
                x in message.lower() for x in ("unsupported url", "unable to extract", "no video")
            )
        ):
            raise ValueError(friendly_error(message))


def wait_output(proc, cancel, started, stop_process, *, stdin_data=None):
    """Share one deadline across both attempts and terminate on cancellation."""
    while True:
        try:
            return proc.communicate(
                timeout=0.25, **({"input": stdin_data} if stdin_data is not None else {})
            )
        except subprocess.TimeoutExpired:
            stdin_data = None  # communicate retains its pending input across timeouts.
            cancelled = cancel and cancel.is_set()
            if cancelled or time.monotonic() - started > 120:
                stop_process(proc)
                message = (
                    "Analiz iptal edildi."
                    if cancelled
                    else "Analiz zaman aşımına uğradı. Linki tekrar dene."
                )
                raise ValueError(message)


def video_metadata(info, url, referer, user_agent, generic):
    """Validate extracted formats before exposing downloadable choices."""
    if info.get("is_live"):
        raise ValueError("Canlı yayın yerine tamamlanmış yayın kaydını kullan.")
    formats = info.get("formats") or [info]
    if all(f.get("has_drm") for f in formats):
        raise ValueError("Bu yayın DRM korumalı; desteklenmiyor.")
    choices = video_choices(info)
    # The automatic row is a preference, not evidence that a format exists.
    if not info.get("formats") or not any(
        choice.get("format", "") not in ("", "bv*+ba/b") for choice in choices
    ):
        raise ValueError("İndirilebilir video bulunamadı.")
    return {
        "kind": "video",
        "url": url,
        "title": info.get("title") or "Video",
        "duration": info.get("duration"),
        "thumbnail": info.get("thumbnail"),
        "choices": choices,
        "site": info.get("extractor_key", ""),
        "description": str(info.get("description") or "")[:300],
        "generic": generic,
        "referer": referer,
        "user_agent": user_agent,
    }
