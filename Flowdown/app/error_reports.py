"""Small, bounded local reports. Never serialize requests, jobs, headers or frame locals."""

from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import os
import re
import secrets
import sys
import threading
import time
import traceback
from build_identity import DEBUG

ROOT = Path(__file__).resolve().parents[1]
_lock = threading.Lock()
_recent = {}


def scrub(value):
    text = str(value)[:32000]
    text = re.sub(r"https?://[^\s\"'<>]+", "[adres gizlendi]", text, flags=re.I)
    text = re.sub(
        r"""(?i)(["'](?:cookies?|set-cookie|authorization|proxy-authorization|referer|user-agent|token|signature|sig|password|passwd|secret|api[_-]?key|session[_-]?id|value)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""",
        r'\1"[gizlendi]"',
        text,
    )
    text = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+", "Bearer [gizlendi]", text)
    text = re.sub(
        r"(?im)\b(cookie|set-cookie|authorization|proxy-authorization|referer|user-agent)\s*[:=]\s*[^\r\n]+",
        r"\1: [gizlendi]",
        text,
    )
    text = re.sub(
        r"(?i)\b(token|signature|sig|password|passwd|secret|api[_-]?key|session[_-]?id)\s*[:=]\s*[^\s,;]+",
        r"\1=[gizlendi]",
        text,
    )
    text = re.sub(
        r"(?i)(?:\b[a-z]:[\\/]|/Users/|/home/)[^\r\n\"<>]+", "[dosya yolu gizlendi]", text
    )
    text = re.sub(r"\b[A-Za-z0-9_-]{40,}\b", "[uzun değer gizlendi]", text)
    return text[-6000:]


def record(stage, error, details=None, *, root=None):
    if not DEBUG:
        return ""
    if "iptal edildi" in str(error).lower():
        return ""
    base = Path(root) if root else ROOT
    folder = base / "Hata-Raporlari"
    try:
        with _lock:
            if folder.resolve().parent != base.resolve():
                return ""
            folder.mkdir(parents=True, exist_ok=True)
            message = scrub(error)
            stage = (
                stage
                if stage in ("analysis", "download", "capture", "application", "browser", "merge")
                else "application"
            )
            fingerprint = hashlib.sha256((stage + message).encode()).hexdigest()[:20]
            now = time.monotonic()
            report_key = str(folder.resolve()), fingerprint
            previous = _recent.get(report_key)
            if previous is not None and now - previous < 60:
                return ""
            for old in [k for k, stamp in _recent.items() if now - stamp > 300]:
                _recent.pop(old, None)
            context = {}
            for key, values in {
                "kind": ("direct", "video"),
                "protocol": ("HLS", "DASH", "SABR", "MP4"),
                "method": ("auto", "browser", "ytdlp"),
                "engine": ("auto", "http", "aria2", "ytdlp"),
            }.items():
                if (details or {}).get(key) in values:
                    context[key] = details[key]
            frames = []
            if isinstance(error, BaseException):
                for frame in traceback.extract_tb(error.__traceback__)[-12:]:
                    frames.append(
                        {
                            "file": Path(frame.filename).name,
                            "function": frame.name[:100],
                            "line": frame.lineno,
                        }
                    )
            report = {
                "schema": 1,
                "application": "AkisIndir 1.32",
                "created": datetime.now(timezone.utc).isoformat(),
                "stage": stage,
                "error_type": type(error).__name__
                if isinstance(error, BaseException)
                else "BrowserError",
                "message": message,
                "context": context,
                "stack": frames,
                "runtime": {"python": sys.version.split()[0]},
                "privacy": "İstek, çerez ve oturum nesneleri eklenmez; hata metnindeki adresler, yollar ve bilinen gizli alanlar maskelenir.",
            }
            name = (
                datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
                + "-"
                + secrets.token_hex(5)
                + ".json"
            )
            target = folder / name
            temporary = folder / (name + ".tmp")
            temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(temporary, target)
            _recent[report_key] = now
            # Only this writer's report names are eligible for bounded retention.
            reports = sorted(folder.glob("????????-??????-??????????.json"), key=lambda p: p.name)
            for old in reports[:-100]:
                old.unlink(missing_ok=True)
            return name
    except (OSError, ValueError):
        return ""
