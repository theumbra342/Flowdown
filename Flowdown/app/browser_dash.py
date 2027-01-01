"""Static DASH periods and byte addressing; no network and no fragment expansion."""

from fractions import Fraction
import re
from xml.etree import ElementTree as ET
import browser_streams as s

MAX_PERIODS = 32


def span(value):
    match = re.fullmatch(r"(\d+)-(\d+)", value or "")
    if not match:
        raise s.Unsupported("DASH byte aralığı geçersiz.")
    start, end = (s.integer(v) for v in match.groups())
    if end < start or end >= 2**63 - 1:
        raise s.Unsupported("DASH byte aralığı ters veya çok büyük.")
    return {"start": start, "end": end + 1}


def range_spec(item, spec, base):
    init = spec["init"]
    if init is not None:
        item["initialization"] = s.address(init.get("sourceURL") or base, base)
        if init.get("range"):
            item["initializationRange"] = span(init.get("range"))
    if spec["kind"] == "SegmentBase":
        if not spec["attrs"].get("indexRange"):
            raise s.Unsupported("DASH SegmentBase için sonlu indexRange/SIDX gerekli.")
        item["indexRange"] = span(spec["attrs"]["indexRange"])
        if item["indexRange"]["end"] - item["indexRange"]["start"] > 2 * 1024 * 1024:
            raise s.Unsupported("DASH SIDX boyut sınırı aşıldı.")
        return
    urls = spec["urls"] or []
    if not 0 < len(urls) <= s.MAX_SEGMENTS:
        raise s.Unsupported("DASH SegmentList parça sayısı geçersiz.")
    if any(node.get("indexRange") or node.get("index") for node in urls):
        raise s.Unsupported("SegmentList içindeki ayrı parça indeksleri desteklenmiyor.")
    item["segments"] = [s.address(node.get("media") or base, base) for node in urls]
    item["segmentRanges"] = [
        span(node.get("mediaRange")) if node.get("mediaRange") else None for node in urls
    ]


def period_bounds(periods, presentation):
    starts = [s.duration(p.get("start")) for p in periods]
    lengths = [s.duration(p.get("duration")) for p in periods]
    starts[0] = starts[0] if starts[0] is not None else Fraction(0)
    for index in range(len(periods)):
        if starts[index] is None:
            if index == 0 or lengths[index - 1] is None:
                raise s.Unsupported("DASH dönem başlangıcı belirsiz.")
            starts[index] = starts[index - 1] + lengths[index - 1]
        if lengths[index] is None:
            end = starts[index + 1] if index + 1 < len(periods) else presentation
            if end is None:
                raise s.Unsupported("DASH son döneminin süresi belirsiz.")
            lengths[index] = end - starts[index]
        if lengths[index] <= 0:
            raise s.Unsupported("DASH dönem süresi geçersiz.")
        if index and starts[index] != starts[index - 1] + lengths[index - 1]:
            raise s.Unsupported(
                "DASH dönemleri arasında boşluk veya örtüşme var; eksik yayın birleştirilmedi."
            )
    if starts[0] != 0 or presentation is not None and starts[-1] + lengths[-1] != presentation:
        raise s.Unsupported("DASH dönemleri sunum süresini tam kapsamıyor.")
    return lengths


def signature(track):
    return tuple(
        track.get(key, "")
        for key in ("type", "language", "codecs", "width", "height", "bandwidth", "ext")
    )


def parse(text, url):
    # The single-period parser remains the common validation gate (XML, DRM, type, sizes).
    if (
        not isinstance(text, str)
        or len(text.encode("utf-8")) > s.MAX_TEXT
        or re.search(r"<!\s*(DOCTYPE|ENTITY)", text, re.I)
    ):
        return s._dash_single(text, url)
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return s._dash_single(text, url)
    periods = s.children(root, "Period")
    if len(periods) <= 1:
        return s._dash_single(text, url)
    if len(periods) > MAX_PERIODS or sum(1 for _ in root.iter()) > 30000:
        raise s.Unsupported("DASH dönem veya düğüm sınırı aşıldı.")
    lengths = period_bounds(periods, s.duration(root.get("mediaPresentationDuration")))
    tracks = None
    total_segments = {}
    for period, length in zip(periods, lengths):
        document = ET.Element(root.tag, root.attrib)
        document.extend(node for node in root if s.local(node) != "Period")
        document.append(period)
        parsed = s._dash_single(ET.tostring(document, encoding="unicode"), url, period_total=length)
        current = {}
        for track in parsed["formats"]:
            key = signature(track)
            if key in current:
                raise s.Unsupported(
                    "DASH dönemlerinde aynı özellikte birden fazla iz var; eşleştirme belirsiz."
                )
            if track.get("runs"):
                runs = track["runs"]
                first, last = runs[0][0], runs[-1][0] + runs[-1][1] * runs[-1][2]
                if (
                    first != track["pto"]
                    or Fraction(last - first, track["timescale"]) < length
                    or any(a[0] + a[1] * a[2] != b[0] for a, b in zip(runs, runs[1:]))
                ):
                    raise s.Unsupported(
                        "DASH döneminin zaman aralığı kesintisiz ve hizalı değil; yt-dlp yöntemini seç."
                    )
            current[key] = {**track, "duration": float(length)}
            total_segments[key] = (
                total_segments.get(key, 0)
                + sum(run[2] for run in track.get("runs", []))
                + len(track.get("segments", []))
            )
            if total_segments[key] > s.MAX_SEGMENTS:
                raise s.Unsupported("DASH dönemlerinin toplam parça sınırı aşıldı.")
        if tracks is None:
            tracks = {
                key: {**track, "protocol": "akis_parts", "parts": []}
                for key, track in current.items()
            }
        if set(current) != set(tracks):
            raise s.Unsupported(
                "DASH dönemlerinde kalite, dil veya codec değişiyor; eksik iz birleştirilmedi."
            )
        for key, track in current.items():
            tracks[key]["parts"].append(track)
    return {
        "kind": "DASH",
        "url": s.address(url),
        "duration": float(sum(lengths)),
        "formats": list(tracks.values()),
    }
