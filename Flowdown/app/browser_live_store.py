"""Crash-safe live recording journal. Committed byte offsets bound append/resume."""

from collections import OrderedDict
import hashlib
import json
import os
from pathlib import Path
import re
import threading
from file_retry import retry_locked
import auth
import browser_streams as s

MAX_GROUPS = 64
MAX_RECORD_SECONDS = 86400
MAX_SEGMENTS = 100000


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def identity(segment):
    # KEY tag ordinals restart in every rolling playlist; sequence-derived IV remains stable.
    def key(value):
        return {k: v for k, v in (value or {}).items() if k != "epoch"}

    init = segment.get("initialization") or {}
    return digest(
        {
            **segment,
            **({"start": round(segment["start"], 3)} if segment.get("start") is not None else {}),
            "key": key(segment.get("key")),
            "initialization": {**init, "key": key(init.get("key"))},
        }
    )


class Journal:
    def __init__(self, folder, job, plan):
        parent = Path(folder).resolve()
        self.folder = parent / (job.filename + ".akis-live")
        if (
            self.folder.is_symlink()
            or self.folder.is_junction()
            or self.folder.resolve().parent != parent
        ):
            raise s.Unsupported("Canlı kayıt klasörü geçersiz.")
        self.folder.mkdir(exist_ok=True)
        self.file = self.folder / "record.plan"
        self.lock = threading.RLock()
        fingerprint = digest(plan)
        if self.file.exists():
            data = self.file.read_bytes()
            if not data.startswith(auth.MAGIC):
                raise s.Unsupported("Canlı kayıt günlüğü doğrulanamadı.")
            self.state = json.loads(auth.unprotect(data[len(auth.MAGIC) :]))
            if self.state.get("job") != job.id or self.state.get("plan") != fingerprint:
                raise s.Unsupported("Canlı kayıt planı değişti; eski parçalar korunuyor.")
        else:
            if any(self.folder.iterdir()):
                raise s.Unsupported("Canlı kayıt klasöründe tanınmayan dosyalar var.")
            self.state = {
                "job": job.id,
                "plan": fingerprint,
                "epoch": plan.get("epoch"),
                "tracks": [
                    {"groups": [], "duration": 0, "count": 0, "recent": {}} for _ in plan["formats"]
                ],
            }
            self.save()
        for track in self.state["tracks"]:
            for group in track["groups"]:
                path = self.raw(group["name"])
                if not path.is_file() or path.stat().st_size < group["size"]:
                    raise s.Unsupported("Kaydedilen canlı parça eksik; bozuk kayıt tamamlanmadı.")
                if path.stat().st_size > group["size"]:
                    with path.open("r+b") as out:
                        out.truncate(group["size"])

    def raw(self, name):
        if not re.fullmatch(r"track-\d+-group-\d+\.bin", name):
            raise s.Unsupported("Canlı kayıt parça yolu geçersiz.")
        path = self.folder / name
        if path.is_symlink() or path.resolve().parent != self.folder.resolve():
            raise s.Unsupported("Canlı kayıt parça yolu geçersiz.")
        return path

    def save(self):
        data = json.dumps(self.state, ensure_ascii=False, allow_nan=False).encode()
        if len(data) > 1024 * 1024:
            raise s.Unsupported("Canlı kayıt günlüğü sınırı aşıldı.")
        temporary = self.file.with_suffix(".tmp")
        with temporary.open("wb") as out:
            out.write(auth.MAGIC + auth.protect(data))
            out.flush()
            os.fsync(out.fileno())
        retry_locked(os.replace, temporary, self.file)

    def pending(self, index, snapshot):
        from browser_live_manifest import candidates

        state = self.state["tracks"][index]
        for segment in snapshot["segments"]:
            previous = state["recent"].get(str(segment["sequence"]))
            if previous and previous != identity(segment):
                raise s.Unsupported(
                    "Aynı canlı parça kimliği farklı içerik adresi/zamanı döndürdü; eski kayıtla karıştırılmadı."
                )
        if snapshot.get("ended") and state.get("next") is not None and snapshot["segments"]:
            last = snapshot["segments"][-1]
            if last.get("nextSequence", last["sequence"] + 1) < state["next"]:
                raise s.Unsupported(
                    "Biten canlı liste geriye gitti; farklı yayınla karıştırılmadı."
                )
        publish = snapshot.get("publishTime")
        if publish is not None:
            old = state.get("publishTime")
            if old is not None and publish < old:
                raise s.Unsupported(
                    "DASH publishTime geriye gitti; kayıt kaynağı değişmiş olabilir."
                )
            state["publishTime"] = publish
        pending = candidates(snapshot, state)
        if pending and state.get("next") is not None and pending[0]["sequence"] != state["next"]:
            raise s.Unsupported("Canlı yayında sıra/zaman boşluğu var; eksik parça atlanmadı.")
        return pending

    def append(self, index, segment, initialization, data):
        with self.lock:
            track = self.state["tracks"][index]
            if track.get("next") is not None and segment["sequence"] != track["next"]:
                raise s.Unsupported("Canlı parça sırası değişti.")
            if (
                track.get("start") is not None
                and segment.get("start") is not None
                and abs(segment["start"] - (track["start"] + track["duration"])) > 0.1
            ):
                raise s.Unsupported(
                    "Canlı yayın zamanında boşluk/örtüşme var; bozuk bölüm eklenmedi."
                )
            if not 0 < segment["duration"] <= 60:
                raise s.Unsupported("Canlı parça süresi desteklenen 0–60 saniye aralığında değil.")
            if (
                track["duration"] + segment["duration"] > MAX_RECORD_SECONDS
                or track["count"] >= MAX_SEGMENTS
            ):
                raise s.Unsupported(
                    "24 saat/100.000 parça kayıt sınırı doldu; mevcut bölümü bitirip yeni kayıt başlat."
                )
            group_id = digest(
                [segment.get("discontinuity", 0), hashlib.sha256(initialization).hexdigest()]
            )
            if not track["groups"] or track["groups"][-1]["identity"] != group_id:
                if len(track["groups"]) >= MAX_GROUPS:
                    raise s.Unsupported("Canlı kayıt init/süreksizlik grubu sınırı aşıldı.")
                track["groups"].append(
                    {
                        "name": f"track-{index}-group-{len(track['groups'])}.bin",
                        "identity": group_id,
                        "size": 0,
                        "duration": 0,
                    }
                )
            group = track["groups"][-1]
            path = self.raw(group["name"])
            # Bytes after this committed offset belong to an interrupted transaction.
            with path.open("r+b" if path.exists() else "w+b") as out:
                out.truncate(group["size"])
                out.seek(group["size"])
                if not group["size"]:
                    out.write(initialization)
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
                group["size"] = out.tell()
            if track.get("start") is None:
                track["start"] = segment.get("start")
            group["duration"] += segment["duration"]
            track["duration"] += segment["duration"]
            track["count"] += 1
            track["next"] = segment.get("nextSequence", segment["sequence"] + 1)
            recent = OrderedDict(track["recent"])
            recent[str(segment["sequence"])] = identity(segment)
            while len(recent) > 512:
                recent.popitem(last=False)
            track["recent"] = dict(recent)
            self.save()

    def stats(self):
        with self.lock:
            return (
                min(t["duration"] for t in self.state["tracks"]),
                sum(g["size"] for t in self.state["tracks"] for g in t["groups"]),
            )
