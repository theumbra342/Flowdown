"""Bounded complete-segment windows for single-Period dynamic DASH templates."""

from datetime import datetime
from fractions import Fraction
import hashlib
import math
import time
from xml.etree import ElementTree as ET
import re
import browser_streams as s

WINDOW_SECONDS = 120
MAX_WINDOW_SEGMENTS = 512


def timestamp(value):
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError()
        result = parsed.timestamp()
        if not math.isfinite(result) or not 0 <= result < 4102444800:
            raise ValueError()
        return result
    except (ValueError, OverflowError):
        raise s.Unsupported("Yayının UTC zaman bilgisi geçersiz.") from None


def parse(text, url, *, now=None):
    if (
        not isinstance(text, str)
        or len(text.encode()) > s.MAX_TEXT
        or re.search(r"<!\s*(DOCTYPE|ENTITY)", text, re.I)
    ):
        raise s.Unsupported("Dinamik MPD içeriği geçersiz veya çok büyük.")
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        raise s.Unsupported("Dinamik MPD XML ayrıştırılamadı.") from None
    nodes = list(root.iter())
    if s.local(root) != "MPD" or len(nodes) > 30000:
        raise s.Unsupported("Dinamik MPD düğüm sınırı aşıldı.")
    if any(
        s.local(n) in ("ContentProtection", "SegmentBase", "SegmentList")
        or any("xlink" in k for k in n.attrib)
        for n in nodes
    ):
        raise s.Unsupported(
            "Canlı DASH için korumasız SegmentTemplate gerekli; DRM/harici XML desteklenmiyor."
        )
    if any(
        n.get("availabilityTimeComplete") == "false"
        or n.get("availabilityTimeOffset", "0") not in ("0", "0.0")
        for n in nodes
    ):
        raise s.Unsupported("Düşük gecikmeli/kısmi DASH parçaları desteklenmiyor.")
    now = time.time() if now is None else now
    for utc in s.children(root, "UTCTiming"):
        if utc.get("schemeIdUri") not in (
            "urn:mpeg:dash:utc:direct:2014",
            "urn:mpeg:dash:utc:direct:2012",
        ):
            raise s.Unsupported("Bu DASH saat eşitleme yöntemi desteklenmiyor; UTC direct gerekli.")
        now = timestamp(utc.get("value"))
    start = timestamp(root.get("availabilityStartTime"))
    periods = s.children(root, "Period")
    if len(periods) != 1:
        raise s.Unsupported(
            "Canlı DASH ilk sürümde tek Period destekliyor; dönem değişince yeniden yakala."
        )
    period = periods[0]
    pstart = s.duration(period.get("start")) or Fraction(0)
    ended = root.get("type", "static") == "static"
    span = s.duration(root.get("timeShiftBufferDepth")) or Fraction(WINDOW_SECONDS)
    window = min(span, Fraction(WINDOW_SECONDS))
    elapsed = max(Fraction(0), Fraction(str(now)) - Fraction(str(start)) - pstart)
    declared = s.duration(period.get("duration"))
    if declared is None and root.get("mediaPresentationDuration"):
        declared = s.duration(root.get("mediaPresentationDuration")) - pstart
    if ended and declared is None:
        raise s.Unsupported("Biten DASH kaydında süre eksik.")
    end = min(elapsed, declared) if declared is not None else elapsed
    left = max(Fraction(0), end - window)
    formats = []
    seen = set()

    def inherit(node, base, props, spec):
        bases = s.children(node, "BaseURL")
        if len(bases) > 1:
            raise s.Unsupported("Canlı DASH çoklu BaseURL geçişi desteklenmiyor.")
        if bases:
            base = s.address((bases[0].text or "").strip(), base)
        part = s.first(node, "SegmentTemplate")
        if part is not None:
            timeline = s.first(part, "SegmentTimeline")
            spec = {
                "attrs": {**spec.get("attrs", {}), **part.attrib},
                "timeline": timeline if timeline is not None else spec.get("timeline"),
            }
        return base, {**props, **node.attrib}, spec

    rb, rp, rs = inherit(root, url, {}, {})
    pb, pp, ps = inherit(period, rb, rp, rs)
    for adaptation in s.children(period, "AdaptationSet"):
        ab, ap, asp = inherit(adaptation, pb, pp, ps)
        for rep in s.children(adaptation, "Representation"):
            base, props, spec = inherit(rep, ab, ap, asp)
            kind = props.get("contentType") or props.get("mimeType", "").split("/")[0]
            if kind not in ("audio", "video"):
                continue
            rid = rep.get("id")
            if not rid or rid in seen:
                raise s.Unsupported("Canlı DASH temsil kimlikleri eksik veya belirsiz.")
            seen.add(rid)
            attrs = spec.get("attrs") or {}
            if not attrs.get("media") or not attrs.get("initialization"):
                raise s.Unsupported("Canlı DASH media/init şablonu eksik.")
            if s.integer(attrs.get("eptDelta"), default=0, lo=-(2**63 - 1)):
                raise s.Unsupported("Canlı DASH eptDelta kırpması desteklenmiyor.")
            scale = s.integer(attrs.get("timescale"), default=1, lo=1, hi=10**12)
            pto = s.integer(attrs.get("presentationTimeOffset"), default=0)
            number = s.integer(attrs.get("startNumber"), default=1)
            bandwidth = s.integer(props.get("bandwidth"), lo=1, hi=10**12)
            runs = []
            timeline = spec.get("timeline")
            if timeline is None:
                step = s.integer(attrs.get("duration"), lo=1)
                runs = [[pto, step, max(0, math.floor(end * scale / step))]]
            else:
                entries = s.children(timeline, "S")
                current = 0
                for index, entry in enumerate(entries):
                    point = s.integer(entry.get("t"), default=current)
                    step = s.integer(entry.get("d"), lo=1)
                    repeat = s.integer(entry.get("r"), default=0, lo=-1)
                    if point < current:
                        raise s.Unsupported("Canlı DASH zaman çizelgesi geriye gidiyor.")
                    if repeat == -1:
                        next_point = (
                            entries[index + 1].get("t") if index + 1 < len(entries) else None
                        )
                        if index + 1 < len(entries) and next_point is None:
                            raise s.Unsupported(
                                "DASH negatif tekrarı için açık sonraki zaman gerekli."
                            )
                        boundary = (
                            s.integer(next_point) if next_point is not None else end * scale + pto
                        )
                        count = max(0, math.floor((boundary - point) / step))
                        if next_point is not None and point + count * step != boundary:
                            raise s.Unsupported("DASH tekrar sınırı hizalı değil.")
                    else:
                        count = repeat + 1
                    runs.append([point, step, count])
                    current = point + step * count
            segments = []
            initialization = {
                "url": s.address(s.template(attrs["initialization"], rid, bandwidth), base)
            }
            for point, step, count in runs:
                first = max(0, math.ceil((left * scale + pto - point) / step))
                last = min(count, math.floor((end * scale + pto - point) / step))
                if last - first > MAX_WINDOW_SEGMENTS - len(segments):
                    raise s.Unsupported("Canlı DASH pencere parça sınırı aşıldı.")
                for offset in range(first, max(first, last)):
                    tick = s.integer(point + offset * step)
                    s.integer(number + offset)
                    segments.append(
                        {
                            "sequence": tick,
                            "nextSequence": tick + step,
                            "url": s.address(
                                s.template(attrs["media"], rid, bandwidth, number + offset, tick),
                                base,
                            ),
                            "start": float(
                                Fraction(str(start)) + pstart + Fraction(tick - pto, scale)
                            ),
                            "duration": float(Fraction(step, scale)),
                            "initialization": initialization,
                            "discontinuity": 0,
                        }
                    )
                number += count
            formats.append(
                {
                    "id": "live-" + hashlib.sha256((kind + ":" + rid).encode()).hexdigest()[:16],
                    "type": kind,
                    "representation": rid,
                    "url": url,
                    "protocol": "akis_live",
                    "codecs": props.get("codecs", ""),
                    "language": props.get("lang", ""),
                    "bandwidth": bandwidth,
                    "width": s.integer(props.get("width"), default=0, hi=16384),
                    "height": s.integer(props.get("height"), default=0, hi=16384),
                    "ext": "mp4",
                    "separateAudio": kind == "video",
                    "segments": segments,
                }
            )
            if len(formats) > s.MAX_FORMATS:
                raise s.Unsupported("Canlı DASH kalite sınırı aşıldı.")
    if not formats or not any(f["segments"] for f in formats):
        raise s.Unsupported(
            "Henüz tamamlanmış DASH parçası yok; birkaç saniye sonra yeniden incele."
        )
    return {
        "kind": "DASH",
        "formats": formats,
        "ended": ended,
        "interval": max(0.25, min(10, float(s.duration(root.get("minimumUpdatePeriod")) or 2))),
        "epoch": [start, str(pstart), period.get("id", "")],
        "publishTime": timestamp(root.get("publishTime")) if root.get("publishTime") else None,
    }
