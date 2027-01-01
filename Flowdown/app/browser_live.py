"""Live playlist polling with independent ordered audio/video pools and safe checkpoints."""

from concurrent.futures import ThreadPoolExecutor
import time
import threading
import browser_live_dash
import browser_live_manifest
import browser_streams as s
from browser_fragment_pool import FragmentPool
from browser_live_io import Fetcher, Interrupted
from browser_live_store import Journal


def align(snapshots, journal, kind):
    if any(t["count"] for t in journal.state["tracks"]) or len(snapshots) == 1:
        return
    lists = [snap["segments"] for snap in snapshots]
    if any(not segments for segments in lists):
        raise s.Unsupported("Canlı kaydın ses/görüntü penceresi henüz hazır değil.")
    dated = all(all(seg.get("start") is not None for seg in segments) for segments in lists)
    if dated:
        for first in lists[0]:
            matches = [
                next((seg for seg in entries if abs(seg["start"] - first["start"]) <= 0.05), None)
                for entries in lists[1:]
            ]
            if all(matches):
                for snap, beginning in zip(snapshots, [first, *matches]):
                    snap["segments"] = [
                        seg for seg in snap["segments"] if seg["sequence"] >= beginning["sequence"]
                    ]
                return
        raise s.Unsupported("Canlı ses/görüntü için ortak başlangıç bulunamadı.")
    if kind != "HLS":
        raise s.Unsupported("Canlı DASH zamanları belirlenemedi.")
    first = max(entries[0]["sequence"] for entries in lists)
    for snap in snapshots:
        snap["segments"] = [seg for seg in snap["segments"] if seg["sequence"] >= first]
    if any(not snap["segments"] or snap["segments"][0]["sequence"] != first for snap in snapshots):
        raise s.Unsupported(
            "HLS ses/görüntü sıra numaraları hizalı değil; PROGRAM-DATE-TIME gerekli."
        )
    for pair in zip(*(snap["segments"] for snap in snapshots)):
        if max(seg["duration"] for seg in pair) - min(seg["duration"] for seg in pair) > 0.1:
            raise s.Unsupported(
                "Farklı HLS ses/görüntü parçalarında ortak UTC zaman bilgisi gerekli."
            )


def shape(item):
    return {
        k: item.get(k)
        for k in ("id", "type", "representation", "codecs", "width", "height", "language")
    }


def snapshots(plan, fetcher):
    if plan["kind"] == "HLS":
        result = []
        for track in plan["formats"]:
            text, url = fetcher.get(track["url"], s.MAX_TEXT)
            result.append(browser_live_manifest.hls_snapshot(text.decode("utf-8-sig"), url))
        return result
    text, url = fetcher.get(plan["url"], s.MAX_TEXT)
    parsed = browser_live_dash.parse(text.decode("utf-8-sig"), url)
    if parsed["epoch"] != plan["epoch"]:
        raise s.Unsupported("Canlı DASH dönemi/başlangıcı değişti; eski kayıtla birleştirilmedi.")
    result = []
    for old in plan["formats"]:
        current = next((f for f in parsed["formats"] if f["id"] == old["id"]), None)
        if current is None or shape(old) != shape(current):
            raise s.Unsupported("Canlı DASH seçilen kalite/codec değişti; başka iz seçilmedi.")
        result.append(
            {
                "segments": current["segments"],
                "ended": parsed["ended"],
                "interval": parsed["interval"],
                "epoch": parsed["epoch"],
                "publishTime": parsed.get("publishTime"),
            }
        )
    return result


def check_stalled(current, last_progress, now):
    longest = max((seg["duration"] for snap in current for seg in snap["segments"]), default=10)
    limit = max(30, min(300, longest * 3))
    if now - last_progress > limit:
        raise s.Unsupported(
            "Canlı yayın yeni parça göndermiyor. Kayıt korunuyor; mevcut bölümü kaydetmek için Kaydı bitir'i kullan."
        )


def download(manager, job, plan, cookie_path=None, user_agent=""):
    import browser_live_mux
    from browser_tracks import allocation

    journal = Journal(job.folder, job, plan)
    fetcher = Fetcher(job, cookie_path, user_agent, plan.get("origin", ""))
    budgets, _, parallel = allocation(min(4, job.connections), job.rate_kib, plan["formats"])
    last_progress = time.monotonic()
    previous_bytes = journal.stats()[1]
    manager._log(
        job,
        "Canlı kayıt başladı: mevcut pencerenin ortak başlangıcından, tam parçalarla. Bitirmek için ■ Kaydı bitir ve kaydet.",
    )
    update_lock = threading.Lock()

    def update():
        nonlocal last_progress, previous_bytes
        with update_lock:
            duration, done = journal.stats()
            now = time.monotonic()
            speed = max(0, done - previous_bytes) / max(0.05, now - last_progress)
            manager._update(
                job,
                recorded_seconds=duration,
                downloaded=done,
                total=None,
                eta=None,
                percent=0,
                speed=speed,
                status="active",
            )
            if done != previous_bytes:
                previous_bytes, last_progress = done, now

    def transfer(index, segments):
        try:
            with FragmentPool(
                max_workers=budgets[index], thread_name_prefix="akis-live-part"
            ) as pool:
                for segment, (init, data) in zip(segments, pool.map(fetcher.segment, segments)):
                    fetcher.check()
                    journal.append(index, segment, init, data)
                    update()
        except Exception:
            fetcher.abort.set()
            raise

    try:
        while not job.live_finish:
            fetcher.check()
            fetcher.reset_cache()
            current = snapshots(plan, fetcher)
            align(current, journal, plan["kind"])
            pending = [journal.pending(i, snap) for i, snap in enumerate(current)]
            if any(pending):
                with ThreadPoolExecutor(
                    max_workers=parallel, thread_name_prefix="akis-live-track"
                ) as pool:
                    futures = [
                        pool.submit(transfer, i, segments) for i, segments in enumerate(pending)
                    ]
                    failures = []
                    for future in futures:
                        try:
                            future.result()
                        except Exception as error:
                            failures.append(error)
                    real = next((e for e in failures if not isinstance(e, Interrupted)), None)
                    if real:
                        raise real
                    if failures:
                        raise failures[0]
                last_progress = time.monotonic()
            if all(snap["ended"] for snap in current):
                break
            check_stalled(current, last_progress, time.monotonic())
            manager._update(job, speed=0, active_connections=0)
            until = time.monotonic() + min(snap["interval"] for snap in current)
            while time.monotonic() < until and not job.live_finish:
                fetcher.wait(min(0.1, max(0, until - time.monotonic())))
        if not job.request:
            browser_live_mux.finish(manager, job, plan, journal)
    except Interrupted:
        if not job.request:
            raise s.Unsupported("Canlı kayıt aktarımı kesildi; mevcut parçalar korundu.") from None
