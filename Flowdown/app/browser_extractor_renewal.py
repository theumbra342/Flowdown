"""Explicit recapture of a verified site extraction; always restart in a new namespace."""

import uuid
import auth
import browser_extractor as extractor
import browser_sites


def renew(manager, job, metadata, choice, session):
    if not metadata.get("extractorPlan") or metadata.get("nativeManifest"):
        raise ValueError("Bu indirme için aynı videoyu yt-dlp yöntemiyle yeniden incele.")
    old_path = extractor.path(manager.directory, job.extractor_plan)
    old_bytes = old_path.read_bytes()
    old = extractor.unseal(old_bytes.decode("ascii"))
    new = extractor.unseal(metadata["extractorPlan"])
    if (
        old["proof"]["kind"] != "site"
        or new["proof"]["kind"] != "site"
        or old["proof"]["identity"] != new["proof"]["identity"]
        or browser_sites.identity(metadata["url"]) != old["proof"]["identity"]
        or choice.get("format") != job.format
    ):
        raise ValueError("Seçilen site, video veya kalite eski indirmeyle eşleşmiyor.")
    fresh, _ = extractor.renewed(old, new["info"])
    if session:
        auth.read_session(manager.directory, session, metadata["url"])
    before = {
        key: getattr(job, key)
        for key in (
            "url",
            "auth_id",
            "referer",
            "user_agent",
            "status",
            "error",
            "request",
            "diagnostic",
            "path",
            "downloaded",
            "percent",
            "total",
        )
    }
    plan = {**old, "info": fresh, "generation": uuid.uuid4().hex}
    extractor.save_plan(manager.directory, job.extractor_plan, plan)
    try:
        job.url, job.auth_id = metadata["url"], session
        job.referer, job.user_agent = metadata["referer"], metadata.get("user_agent", "")
        job.status, job.error, job.request, job.path = "paused", "", "", ""
        job.downloaded, job.percent, job.total = 0, 0, None
        job.diagnostic = (
            "Kaynak yenilendi. Devam yeni aktarımı baştan başlatır; eski parçalar eklenmez."
        )
        manager.persist(True)
    except Exception:
        for key, value in before.items():
            setattr(job, key, value)
        extractor.save_plan(manager.directory, job.extractor_plan, old)
        raise
    if before["auth_id"] != session:
        auth.discard_transfer_session(manager.directory, before["auth_id"])
    manager.changed.set()
    return {"id": job.id, "renewed": True, "restart": True}
