"""Private browser -> download engine worker. JSON over inherited pipes only."""

import json
import os
import pathlib
import re
import sys
import time
import uuid
import tempfile
import urllib.parse
import auth
import browser_quality
import core
import media_details
import browser_metadata
import browser_manifest
import session_scope

MAX = 2 * 1024 * 1024


def handle(message, directory):
    if isinstance(message, dict) and message.get("op") == "error-report":
        import error_reports

        return {
            "ok": True,
            "reportId": error_reports.record(
                "browser", str(message.get("error", ""))[:8000], {"method": message.get("method")}
            ),
        }
    if isinstance(message, dict) and message.get("op") == "capture-mux":
        import browser_recording

        return browser_recording.handle(message, directory)
    if isinstance(message, dict) and str(message.get("op", "")).startswith("downloads-"):
        import download_bridge

        return download_bridge.handle(message, directory)
    if not isinstance(message, dict) or message.get("op") not in (
        "analyze",
        "send",
        "private-send",
        "page",
    ):
        raise ValueError("Geçersiz tarayıcı işlemi.")
    if message.get("private") is True and message["op"] == "analyze":
        with tempfile.TemporaryDirectory(
            prefix="analysis-", dir=message.get("privateTempRoot")
        ) as temporary:
            return handle({**message, "private": False, "memoryQuality": True}, temporary)
    url = core.valid_url(message.get("url", ""))
    host = auth.normalized_host(url)
    referer = message.get("referer", "")
    if referer:
        core.valid_url(referer)
    agent = message.get("userAgent", "")
    origin = message.get("origin", "")
    if origin:
        parsed_origin = urllib.parse.urlsplit(core.valid_url(origin))
        if parsed_origin.path not in ("", "/") or parsed_origin.query or parsed_origin.fragment:
            raise ValueError("Geçersiz kaynak kökeni.")
    if not isinstance(agent, str) or len(agent) > 1024 or any(ord(c) < 32 for c in agent):
        raise ValueError("Geçersiz tarayıcı bilgisi.")
    directory = pathlib.Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    session = ""
    if (
        message.get("op") in ("analyze", "page", "private-send")
        and message.get("withSession") is True
        and message["op"] != "private-send"
    ):
        cookies = message.get("cookies", [])
        if cookies:
            session = auth.store_session(directory, url, cookies, agent)
    if message["op"] == "analyze":
        return analyze_media(message, directory, url, host, referer, agent, session)
    if message["op"] in ("send", "private-send"):
        return enqueue_media(message, directory, url, referer, agent, session)
    return send_page(directory, url, host, referer, agent, session)


def analyze_media(message, directory, url, host, referer, agent, session):
    """Analyze one source; private quality results remain in memory."""
    method = message.get("analysisMethod", "auto")
    if method not in ("auto", "browser", "ytdlp"):
        raise ValueError("Geçersiz tespit yöntemi.")
    started = time.monotonic()
    reason = None
    import browser_sabr_metadata

    metadata = browser_sabr_metadata.captured(message) if method != "ytdlp" else None
    if metadata is None and method != "ytdlp":
        metadata = browser_metadata.captured_metadata(message)
    if metadata is None and method != "ytdlp":
        try:
            native = browser_manifest.captured_manifest(message, explain=True)
            if isinstance(native, tuple):
                metadata, reason = native
                if method == "browser":
                    raise ValueError(reason)
            else:
                metadata = native
        except (ValueError, TypeError, OverflowError):
            metadata = None
    if metadata is None:
        if method == "browser":
            raise ValueError(
                reason
                or "Bu yayın henüz tarayıcı yöntemiyle çözülemiyor. Videoyu oynatıp yeniden yakala veya yt-dlp yöntemini seç."
            )
        import browser_extractor

        with auth.cookie_file(directory, session, url) as (cookie, stored_agent):
            metadata = browser_extractor.analyze(message, cookie, stored_agent or agent)
    choices = (
        metadata.get("choices")
        if metadata["kind"] == "video"
        else [
            {
                "label": "Orijinal dosya"
                + (" • " + str(metadata["height"]) + "p" if metadata.get("height") else ""),
                "size": metadata.get("size"),
                "qualitySource": "observed" if metadata.get("captured") else "site",
                "audioMode": "Kaynak içindeki ses (varsa)",
            }
        ]
    )
    if not choices:
        raise ValueError("İndirilebilir kalite bulunamadı.")
    if metadata.get("nativeManifest") and message.get("origin"):
        metadata["nativeManifest"]["origin"] = message["origin"]
    targets = session_scope.targets(metadata, message.get("mediaHint"))
    transfer = {
        "chromiumFallback": metadata.get("chromiumPageUsed") is True,
        "sessionTargets": targets,
        **session_scope.transfer_choices(
            metadata, choices[: browser_quality.MAX_CHOICES], message.get("mediaHint")
        ),
    }
    if message.get("memoryQuality"):
        return {
            "ok": True,
            "token": uuid.uuid4().hex,
            "privateChoices": choices[: browser_quality.MAX_CHOICES],
            "privateMetadata": metadata,
            **transfer,
            "title": str(metadata.get("title", "Video"))[:300],
            "elapsedMs": round((time.monotonic() - started) * 1000),
            "metadataSource": "browser" if metadata.get("captured") else "yt-dlp",
            **media_details.public_details(metadata, choices),
        }
    token = browser_quality.store(
        {"url": url, "referer": referer, "userAgent": agent, "origin": message.get("origin", "")},
        directory,
        choices,
        metadata=metadata,
        session_id=session,
        session_targets=targets,
    )
    return {
        "ok": True,
        "token": token,
        "title": str(metadata.get("title", "Video"))[:300],
        "elapsedMs": round((time.monotonic() - started) * 1000),
        "metadataSource": "browser" if metadata.get("captured") else "yt-dlp",
        **transfer,
        **media_details.public_details(metadata, choices),
    }


def enqueue_media(message, directory, url, referer, agent, session):
    """Queue the exact validated selection without a second quality-file read."""
    if message["op"] == "private-send":
        choice = message.get("choice")
        if (
            not isinstance(choice, dict)
            or not isinstance(choice.get("format", ""), str)
            or not re.fullmatch(r"[\w.*+/-]{0,256}", choice.get("format", ""))
        ):
            raise ValueError("Geçersiz kalite seçimi.")
        selected = {"format": choice.get("format", ""), "audio": choice.get("audio") is True}
        metadata = message.get("metadata")
    else:
        record, selected = browser_quality.load_selection(message, directory)
        session = record.get("local_session", "") if "withSession" not in message else ""
        if session:
            auth.read_session(directory, session, url)
        metadata = record.get("metadata")
    if not isinstance(metadata, dict) or metadata.get("url") != url:
        raise ValueError("Video bilgilerini yeniden incele.")
    import download_service

    # Keep the browser's analyzed selection; do not re-open the Qt preview.
    choice = {
        **(
            choice
            if message["op"] == "private-send"
            else record["choices"][message["qualityIndex"]]
        ),
        **selected,
    }
    if metadata.get("nativeManifest"):
        import browser_streams

        # The immutable quality record binds track IDs and CDN URLs to the selected manifest.
        metadata = {
            **metadata,
            "nativeManifest": browser_streams.selected_plan(
                metadata["nativeManifest"], choice["format"]
            ),
        }
    elif metadata.get("capturedManifest") and choice.get("source_url"):
        source = core.valid_url(choice["source_url"])
        source_origin = urllib.parse.urlsplit(source)
        original_origin = urllib.parse.urlsplit(url)
        if (source_origin.scheme, source_origin.netloc) != (
            original_origin.scheme,
            original_origin.netloc,
        ):
            raise ValueError("Yayın kaynağı değişti; kaliteyi yeniden incele.")
        metadata = {**metadata, "url": source}
    metadata = {**metadata, "referer": referer, "user_agent": agent}
    client = download_service.Client(directory)
    if metadata.get("extractorPlan"):
        client = client.native_ready(extractor_guard=True)
    if metadata.get("nativeManifest"):
        client = client.native_ready(required=metadata["nativeManifest"].get("version", 1))
    renewal = message.get("renewJobId", "")
    if renewal:
        if (
            not isinstance(renewal, str)
            or not re.fullmatch(r"[0-9a-f]{32}", renewal)
            or not (metadata.get("nativeManifest") or metadata.get("extractorPlan"))
        ):
            raise ValueError("Yenilemek için aynı videonun sonlu yayın kalitesini seç.")
        client = client.native_ready(
            native_renewal=True, extractor_renewal=bool(metadata.get("extractorPlan"))
        )
    # New browser messages explicitly carry the choice's consent. Older callers retain their
    # already validated local session; there is no automatic lookup by site.
    if "withSession" in message:
        session = ""
        if message.get("withSession") is True and message.get("cookies"):
            client = client.native_ready(session_chain=True)
            scope = message.get("sessionTargets") or session_scope.targets(metadata)
            session = auth.store_session(
                directory,
                url,
                message["cookies"],
                agent,
                scope_urls=scope,
                transient=message["op"] == "private-send",
            )
    try:
        queued = client.call(
            "renew_native" if renewal else "enqueue",
            {
                "id": renewal,
                "metadata": metadata,
                "choice": choice,
                "auth_id": session,
                "source": "browser",
                "request_id": str(message.get("qualityToken", ""))
                + ":"
                + str(message.get("qualityIndex", 0)),
            },
        )
        identifier = queued["id"]
        if queued.get("duplicate") and message["op"] == "private-send":
            auth.discard_transfer_session(directory, session)
    except Exception:
        if message["op"] == "private-send":
            auth.discard_transfer_session(directory, session)
        raise
    return {
        "ok": True,
        "id": identifier,
        "renewed": bool(renewal),
        "message": "Bağlantı yenilendi. Devam yeni aktarımı baştan başlatır; eski parçalar eklenmez."
        if queued.get("restart")
        else "Bağlantı yenilendi. Devam düğmesi kayıtlı kısmı yeniden doğrular; eşleşirse kaldığı yerden sürdürür."
        if renewal
        else "Canlı kayıt başladı. İndirmeler sayfasından ■ ile bitirip kaydedebilirsin."
        if metadata.get("live")
        else "İndirme tarayıcıda başlatıldı.",
    }


def send_page(directory, url, host, referer, agent, session):
    """Only plain page links enter the Qt inbox."""
    request = {
        "id": uuid.uuid4().hex,
        "url": url,
        "host": host,
        "created": time.time(),
        "auth_id": session,
        "media": False,
        "quick_download": False,
        "referer": referer,
        "user_agent": agent,
        "source": "internal",
    }
    inbox = directory / "browser-inbox"
    inbox.mkdir(exist_ok=True)
    temp = inbox / (request["id"] + ".tmp")
    temp.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, inbox / (request["id"] + ".json"))
    return {
        "ok": True,
        "message": "Sayfa Flowdown’a gönderildi; kaliteyi programda seç.",
    }


def main():
    message = {}
    try:
        data = sys.stdin.buffer.read(MAX + 1)
        if len(data) > MAX:
            raise ValueError("Tarayıcı mesajı çok büyük.")
        message = json.loads(data)
        result = handle(
            message,
            pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else auth.state_directory(),
        )
    except Exception as e:
        import error_reports

        report_id = error_reports.record(
            "analysis"
            if isinstance(message, dict) and message.get("op") == "analyze"
            else "capture",
            e,
            {"method": message.get("analysisMethod", "auto")}
            if isinstance(message, dict) and message.get("op") == "analyze"
            else None,
        )
        from media_redaction import redact

        text = redact(core.friendly_error(e))[-800:]
        from browser_access import failure

        result = failure(e, isinstance(message, dict) and message.get("withSession") is True) or {
            "ok": False,
            "error": text,
        }
        result["reportId"] = report_id
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
