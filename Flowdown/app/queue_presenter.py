"""Pure queue presentation; testable without Qt, processes or network."""

from dataclasses import dataclass
from datetime import datetime
import time
from download_model import human_bytes

STATUS = {
    "queued": "Sırada",
    "active": "İndiriliyor",
    "paused": "Duraklatıldı",
    "pausing": "Duraklatılıyor",
    "cancelling": "İptal ediliyor",
    "cancelled": "İptal edildi",
    "complete": "Tamamlandı",
    "error": "Hata",
    "merging": "İşleniyor",
}


@dataclass(frozen=True)
class JobPresentation:
    values: list[str]
    tooltip: str
    color: str
    progress_label: str
    progress_value: int


def present_job(job, *, now=None):
    now = time.time() if now is None else now
    status = job["status"]
    label = STATUS.get(status, status)
    if status == "queued" and job.get("start_at", 0) > now:
        label = "Planlandı " + datetime.fromtimestamp(job["start_at"]).strftime("%H:%M")
    if job.get("diagnostic") and status == "active":
        label += " • oto"
    if job.get("live") and status == "active":
        seconds = int(job.get("recorded_seconds", 0))
        label = f"● Canlı kayıt • {seconds // 60}:{seconds % 60:02d}"
    eta = job["eta"]
    remaining = f"{int(eta) // 60}:{int(eta) % 60:02d}" if eta is not None and eta >= 0 else "—"
    percent = min(job["percent"], 100)
    values = [
        job["title"],
        label,
        f"{percent:.1f}%",
        f"{human_bytes(job['downloaded'])} / {human_bytes(job['total'])}",
        human_bytes(job["speed"]) + "/sn" if job["speed"] else "—",
        remaining,
        str(job["active_connections"]) if job["active_connections"] else "—",
    ]
    tooltip = job["title"] + ("\n" + job["diagnostic"] if job.get("diagnostic") else "")
    color = "text"
    if status == "error":
        tooltip, color = job["error"], "error"
    elif status == "complete":
        color = "success"
    progress_label = "CANLI" if job.get("live") and status == "active" else f"{percent:.0f}%"
    if progress_label == "CANLI":
        values[2] = progress_label
    return JobPresentation(values, tooltip, color, progress_label, int(max(0, percent) * 10))
