"""Restricted browser interface to the shared queue; no credentials in replies."""

import re
import urllib.parse
import auth
import core
import download_service


def public_job(value, details=False):
    fields = (
        "id",
        "title",
        "filename",
        "kind",
        "folder",
        "path",
        "status",
        "downloaded",
        "total",
        "speed",
        "percent",
        "eta",
        "active_connections",
        "connections",
        "rate_kib",
        "container",
        "audio",
        "start_at",
        "auto_share",
        "diagnostic",
        "recovery_attempts",
        "direct_engine",
        "video_engine",
        "source",
        "live",
        "live_finish",
        "recorded_seconds",
        "created_at",
    )
    result = {key: value.get(key) for key in fields}
    result["extractorRenewable"] = (
        bool(value.get("extractor_plan"))
        and value.get("source") == "browser"
        and not value.get("live")
        and not value.get("generic")
    )
    result["nativeRenewable"] = (
        (bool(value.get("native_manifest")) or result["extractorRenewable"])
        and not value.get("live")
        and value.get("native_protocol") != "SABR"
    )
    result["host"] = urllib.parse.urlsplit(value["url"]).hostname or ""
    result["method"] = (
        "Tarayıcı · " + value["native_protocol"]
        if value.get("native_protocol")
        else "yt-dlp"
        if value.get("kind") == "video"
        else "Doğrudan dosya"
    )
    result["error"] = scrub(value.get("error", ""))
    if details:
        result["log"] = [scrub(line) for line in value.get("log", [])]
    return result


def scrub(text):
    def clean(match):
        try:
            p = urllib.parse.urlsplit(match.group(0))
            return urllib.parse.urlunsplit((p.scheme, p.hostname or "", p.path, "", ""))
        except ValueError:
            return "[bağlantı]"

    return re.sub(r"https?://[^\s]+", clean, str(text))[-6000:]


def handle(message, directory):
    client = download_service.Client(directory)
    op = message["op"]
    data = message.get("data", {})
    if not isinstance(data, dict):
        raise ValueError("Geçersiz indirme isteği.")
    if op == "downloads-state":
        value = client.status()
        return {
            "ok": True,
            "jobs": [public_job(j) for j in value["jobs"]],
            "settings": value["settings"],
            "settingsRevision": value["settingsRevision"],
            "power": value["power"],
            "maintenance": value["maintenance"],
        }
    if op == "downloads-settings":
        return {"ok": True, "settings": client.call("settings", data)}
    if op == "downloads-action":
        client.call("action", data)
        return {"ok": True}
    if op == "downloads-bulk-action":
        client.call("bulk_action", data)
        return {"ok": True}
    if op == "downloads-clear-history":
        return {"ok": True, **client.call("clear_history", data)}
    if op == "downloads-job-settings":
        client.call("job_settings", data)
        return {"ok": True}
    if op == "downloads-job":
        return {"ok": True, "job": public_job(client.call("job", data), True)}
    if op == "downloads-power":
        client.call("power", data)
        return {"ok": True}
    if op == "downloads-renew":
        job = client.call("job", {"id": data["id"]})
        url = core.valid_url(data["url"])
        if job["kind"] != "direct":
            raise ValueError(
                "Video sayfası indirmesinde Devam düğmesini kullan; motor bağlantıyı yeniden çözümler."
            )
        with auth.cookie_file(directory, job["auth_id"], url) as (cookies, agent):
            metadata = core.analyze(
                url,
                "direct",
                cookie_path=cookies,
                user_agent=agent or job["user_agent"],
                referer=job["referer"],
            )
        client.call(
            "replace",
            {
                "id": job["id"],
                "metadata": metadata,
                "expected_url": job["url"],
                "auth_id": job["auth_id"],
            },
        )
        return {"ok": True, "message": "Bağlantı doğrulandı. Devam düğmesine basabilirsin."}
    if op == "downloads-engine":
        client.call("begin_update")
        try:
            if data.get("action") == "update":
                version = core.updater.update()
                text = "Video motoru güncellendi: " + version
            elif data.get("action") == "reset":
                core.updater.reset()
                text = "Paketli video motoruna dönüldü."
            else:
                raise ValueError("Geçersiz motor işlemi.")
            return {"ok": True, "message": text}
        finally:
            client.call("end_update")
    raise ValueError("Geçersiz indirme komutu.")
