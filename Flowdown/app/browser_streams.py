"""Bounded HLS/DASH parsing. No HTTP, player scripts or site extractor.

DASH repetitions stay as arithmetic runs until the selected download is exported.
The existing fragment downloader remains responsible for retry/resume/remux.
"""

from __future__ import annotations
import copy
import json
import math
import re
import urllib.parse
from fractions import Fraction
from xml.etree import ElementTree as ET

MAX_TEXT = 512 * 1024
MAX_SEGMENTS = 100000
MAX_FORMATS = 128


class Unsupported(ValueError):
    pass


def address(raw, base=""):
    if not isinstance(raw, str) or not raw or len(raw) > 16384 or any(ord(c) < 32 for c in raw):
        raise Unsupported("Yayın adresi geçersiz.")
    result = urllib.parse.urljoin(base, raw)
    parsed = urllib.parse.urlsplit(result)
    try:
        parsed.port
    except ValueError:
        raise Unsupported("Yayın portu geçersiz.") from None
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise Unsupported("Yalnız HTTP/HTTPS yayınları destekleniyor.")
    return result


def integer(value, default=None, lo=0, hi=2**63 - 1):
    if value is None and default is not None:
        return default
    if type(value) is int:
        result = value
    elif isinstance(value, str) and re.fullmatch(r"-?\d{1,20}", value):
        result = int(value)
    else:
        raise Unsupported("Yayın sayısal alanı geçersiz.")
    if not lo <= result <= hi:
        raise Unsupported("Yayın sayısal sınırı aşıldı.")
    return result


def seconds(value):
    if value is None:
        return None
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 < value < 10**9:
        return None
    return float(value)


def duration(value):
    if not value:
        return None
    match = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?", value)
    if not match or not any(match.groups()):
        raise Unsupported("DASH süresi çözülemedi.")
    days, hours, minutes, secs = (Fraction(v or "0") for v in match.groups())
    result = days * 86400 + hours * 3600 + minutes * 60 + secs
    if not 0 <= result < 10**9:
        raise Unsupported("DASH süresi sınırı aşıldı.")
    return result


def attributes(text):
    """HLS quoted-string values can contain commas; reject partial parses."""
    result = {}
    while text:
        match = re.match(r'([A-Z0-9-]+)=("[^"\r\n]*"|[^,"\s]+)(?:,|$)', text)
        if not match or match[1] in result:
            raise Unsupported("HLS öznitelik listesi geçersiz.")
        result[match[1]] = match[2][1:-1] if match[2].startswith('"') else match[2]
        text = text[match.end() :]
    return result


def hls_key(fields, url, epoch):
    method = fields.get("METHOD")
    if method == "NONE":
        if set(fields) != {"METHOD"}:
            raise Unsupported("METHOD=NONE yanında anahtar alanı olamaz.")
        return None
    if method != "AES-128" or fields.get("KEYFORMAT", "identity") != "identity":
        raise Unsupported("Bu HLS şifreleme biçimi desteklenmiyor; DRM desteklenmiyor.")
    if fields.get("KEYFORMATVERSIONS", "1") != "1":
        raise Unsupported("HLS anahtar sürümü desteklenmiyor.")
    result = {"method": "AES-128", "url": address(fields.get("URI"), url), "epoch": epoch}
    if "IV" in fields:
        if not re.fullmatch(r"0[xX][0-9a-fA-F]{1,32}", fields["IV"]):
            raise Unsupported("HLS AES-128 IV değeri geçersiz.")
        result["iv"] = fields["IV"][2:].lower().zfill(32)
    return result


def hls(text, url):
    if not isinstance(text, str):
        raise Unsupported(
            "HLS listesi okunamadı; oturumla yeniden incele veya yt-dlp yöntemini seç."
        )
    if len(text.encode("utf-8")) > MAX_TEXT:
        raise Unsupported("HLS listesi çok büyük.")
    lines = [line.strip() for line in text.lstrip("\ufeff").splitlines() if line.strip()]
    if not lines or lines[0] != "#EXTM3U":
        raise Unsupported("Geçerli bir M3U8 listesi bulunamadı.")
    result = dict(
        url=address(url),
        kind="HLS",
        variants=[],
        audio=[],
        subtitles=[],
        segments=[],
        duration=0.0,
        live=True,
        targetDuration=None,
    )
    pending = None
    pending_duration = None
    pending_range = None
    last_range = None
    discontinuity = 0
    initialization = None
    key = None
    key_epoch = 0
    media_sequence = 0
    sequence_seen = False
    program_time = None
    for line in lines[1:]:
        if line.startswith("#EXT-X-TARGETDURATION:"):
            result["targetDuration"] = integer(line.split(":", 1)[1], lo=1, hi=86400)
        elif line.startswith("#EXT-X-DISCONTINUITY-SEQUENCE:"):
            if result["segments"] or discontinuity:
                raise Unsupported("HLS süreksizlik sırası yanlış yerde.")
            discontinuity = integer(line.split(":", 1)[1])
        elif line.startswith("#EXT-X-PROGRAM-DATE-TIME:"):
            from browser_live_dash import timestamp

            program_time = timestamp(line.split(":", 1)[1])
        elif line.startswith("#EXT-X-SKIP:"):
            raise Unsupported(
                "HLS delta/atlanan liste güncellemesi desteklenmiyor; tam liste gerekli."
            )
        elif line.startswith("#EXT-X-SESSION-KEY:"):
            hls_key(attributes(line.split(":", 1)[1]), url, 0)
        elif line.startswith("#EXT-X-KEY:"):
            key_epoch += 1
            key = hls_key(attributes(line.split(":", 1)[1]), url, key_epoch)
        elif line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            if sequence_seen or result["segments"]:
                raise Unsupported("HLS medya sıra numarası yanlış yerde.")
            media_sequence = integer(line.split(":", 1)[1], hi=2**64 - 1)
            sequence_seen = True
        elif line.startswith(("#EXT-X-DEFINE:", "#EXT-X-I-FRAMES-ONLY", "#EXT-X-GAP")):
            raise Unsupported("Bu HLS özelliği için yt-dlp yöntemi gerekiyor.")
        elif line.startswith("#EXT-X-STREAM-INF:"):
            if pending is not None:
                raise Unsupported("HLS kalite adresi eksik.")
            pending = attributes(line.split(":", 1)[1])
        elif line.startswith("#EXT-X-MEDIA:"):
            item = attributes(line.split(":", 1)[1])
            if item.get("TYPE") in ("AUDIO", "SUBTITLES"):
                if item.get("URI"):
                    item["url"] = address(item["URI"], url)
                result["audio" if item["TYPE"] == "AUDIO" else "subtitles"].append(item)
        elif line.startswith("#EXT-X-MAP:"):
            item = attributes(line.split(":", 1)[1])
            initialization = {"url": address(item.get("URI"), url)}
            if key:
                if "iv" not in key:
                    raise Unsupported("Şifreli HLS init parçası için açık IV gerekli.")
                initialization["key"] = dict(key)
            if item.get("BYTERANGE"):
                initialization["byte_range"] = byte_range(item["BYTERANGE"], None)
        elif line.startswith("#EXTINF:"):
            if pending_duration is not None:
                raise Unsupported("HLS parça adresi eksik.")
            try:
                pending_duration = float(line.split(":", 1)[1].split(",", 1)[0])
            except ValueError:
                raise Unsupported("HLS parça süresi geçersiz.") from None
            if not math.isfinite(pending_duration) or not 0 <= pending_duration < 10**9:
                raise Unsupported("HLS parça süresi geçersiz.")
        elif line.startswith("#EXT-X-BYTERANGE:"):
            pending_range = line.split(":", 1)[1]
        elif line == "#EXT-X-DISCONTINUITY":
            discontinuity += 1
        elif line == "#EXT-X-ENDLIST":
            result["live"] = False
        elif not line.startswith("#"):
            target = address(line, url)
            if pending is not None:
                item = {**pending, "url": target}
                item["bandwidth"] = integer(
                    pending.get("AVERAGE-BANDWIDTH", pending.get("BANDWIDTH")), lo=1, hi=10**12
                )
                if "RESOLUTION" in pending:
                    resolution = re.fullmatch(r"(\d+)x(\d+)", pending["RESOLUTION"])
                    if not resolution:
                        raise Unsupported("HLS çözünürlüğü geçersiz.")
                    item["width"], item["height"] = (
                        integer(v, lo=1, hi=16384) for v in resolution.groups()
                    )
                result["variants"].append(item)
                pending = None
            elif pending_duration is not None:
                item = dict(
                    url=target,
                    duration=pending_duration,
                    discontinuity=discontinuity,
                    sequence=media_sequence,
                )
                if program_time is not None:
                    item["start"] = program_time
                    program_time += pending_duration
                if key:
                    item["key"] = {
                        **key,
                        "iv": key.get("iv") or media_sequence.to_bytes(16, "big").hex(),
                    }
                media_sequence += 1
                if initialization:
                    item["initialization"] = initialization
                if pending_range:
                    previous = last_range[1] if last_range and last_range[0] == target else None
                    item["byte_range"] = byte_range(pending_range, previous)
                    last_range = (target, item["byte_range"]["end"])
                else:
                    last_range = None
                result["segments"].append(item)
                result["duration"] += pending_duration
                pending_duration = pending_range = None
            else:
                raise Unsupported("HLS parçasında EXTINF eksik.")
        if (
            len(result["segments"]) > MAX_SEGMENTS
            or len(result["variants"]) + len(result["audio"]) > MAX_FORMATS
        ):
            raise Unsupported("HLS liste sınırı aşıldı.")
    if pending is not None or pending_duration is not None or pending_range is not None:
        raise Unsupported("HLS listesi tamamlanmamış.")
    if result["variants"] and result["segments"]:
        raise Unsupported("HLS ana listesi ve parça listesi karışmış.")
    if not result["variants"] and not result["segments"]:
        raise Unsupported("HLS içinde indirilebilir parça yok.")
    return result


def byte_range(value, previous):
    match = re.fullmatch(r"(\d+)(?:@(\d+))?", value)
    if not match:
        raise Unsupported("Parça byte aralığı geçersiz.")
    size = integer(match[1], lo=1)
    start = integer(match[2]) if match[2] else previous
    if start is None or start + size > 2**63 - 1:
        raise Unsupported("Parça byte aralığı başlangıcı eksik.")
    return {"start": start, "end": start + size}


TOKEN = re.compile(r"\$(RepresentationID|Number|Bandwidth|Time)(%0(\d{1,2})d)?\$")


def template(raw, representation, bandwidth, number=None, time=None):
    if not isinstance(raw, str) or len(raw) > 16384:
        raise Unsupported("DASH şablonu geçersiz.")
    # Split $$ first so escaped tokens remain literal, never recursively substituted.
    chunks = raw.split("$$")
    result = []
    for chunk in chunks:
        cursor = 0
        parts = []
        for match in TOKEN.finditer(chunk):
            literal = chunk[cursor : match.start()]
            if "$" in literal:
                raise Unsupported("DASH şablon değişkeni desteklenmiyor.")
            parts.append(literal)
            value = {
                "RepresentationID": representation,
                "Bandwidth": bandwidth,
                "Number": number,
                "Time": time,
            }[match[1]]
            if value is None or match[2] and match[1] == "RepresentationID":
                raise Unsupported("DASH şablon değeri eksik.")
            rendered = str(value)
            if match[2]:
                width = integer(match[3], lo=1, hi=20)
                rendered = str(integer(value)).zfill(width)
            parts.append(rendered)
            cursor = match.end()
        if "$" in chunk[cursor:]:
            raise Unsupported("DASH şablonu tamamlanmamış.")
        parts.append(chunk[cursor:])
        result.append("".join(parts))
    return "$".join(result)


def local(node):
    return node.tag.rsplit("}", 1)[-1]


def children(node, name):
    return [child for child in node if local(child) == name]


def first(node, name):
    return next(iter(children(node, name)), None)


def _dash_inherit(node, base, props, spec):
    bases = children(node, "BaseURL")
    if bases:
        base = address((bases[0].text or "").strip(), base)
    props = {**props, **node.attrib}
    # A different addressing type replaces the inherited type completely.
    for name in ("SegmentTemplate", "SegmentList", "SegmentBase"):
        part = first(node, name)
        if part is not None:
            previous = (
                spec
                if spec and spec["kind"] == name
                else {"attrs": {}, "timeline": None, "urls": None, "init": None}
            )
            timeline = first(part, "SegmentTimeline")
            init = first(part, "Initialization")
            urls = children(part, "SegmentURL")
            spec = dict(
                kind=name,
                attrs={**previous["attrs"], **part.attrib},
                timeline=timeline if timeline is not None else previous["timeline"],
                urls=urls if urls else previous["urls"],
                init=init if init is not None else previous["init"],
            )
    return base, props, spec


def _dash_runs(timeline, attrs, total, timescale, pto):
    runs = []
    count = 0
    if timeline is not None:
        entries = children(timeline, "S")
        current = 0
        for index, entry in enumerate(entries):
            step = integer(entry.get("d"), lo=1)
            point = integer(entry.get("t"), default=current)
            if point < current:
                raise Unsupported("DASH zaman çizelgesi geriye gidiyor.")
            repeat = integer(entry.get("r"), default=0, lo=-1)
            if repeat == -1:
                next_time = entries[index + 1].get("t") if index + 1 < len(entries) else None
                if index + 1 < len(entries) and next_time is None:
                    raise Unsupported("DASH negatif tekrarından sonra açık zaman gerekli.")
                end = (
                    Fraction(integer(next_time))
                    if next_time is not None
                    else total * timescale + pto
                    if total is not None
                    else None
                )
                if end is None or end <= point:
                    raise Unsupported("DASH sınırsız tekrarının bitişi bulunamadı.")
                n = math.ceil((end - point) / step)
                if next_time is not None and point + n * step != end:
                    raise Unsupported("DASH tekrar sınırı hizalı değil.")
            else:
                n = repeat + 1
            count += n
            if count > MAX_SEGMENTS:
                raise Unsupported("DASH parça sınırı aşıldı.")
            runs.append([point, step, n])
            current = point + n * step
        if not runs:
            raise Unsupported("DASH zaman çizelgesi boş.")
        if total is None:
            total = Fraction(current - pto, timescale)
    else:
        step = integer(attrs.get("duration"), lo=1)
        if total is None:
            raise Unsupported("DASH parça sayısı için süre eksik.")
        count = math.ceil(total * timescale / step)
        if not 0 < count <= MAX_SEGMENTS:
            raise Unsupported("DASH parça sınırı aşıldı.")
        # Simple addressing starts at PTO; startNumber stays unchanged.
        # Nonzero eptDelta needs sample-accurate clipping, which copy mux cannot promise.
        if integer(attrs.get("eptDelta"), default=0, lo=-(2**63 - 1)):
            raise Unsupported(
                "DASH eptDelta için örnek hassasiyetinde kırpma gerekiyor; yt-dlp yöntemini seç."
            )
        runs = [[pto, step, count]]
    return runs, count, total


def _dash_template(item, spec, base, total):
    attrs = spec["attrs"]
    rep_id, bandwidth = item["representation"], item["bandwidth"]
    timescale, pto, start = item["timescale"], item["pto"], item["startNumber"]
    raw = attrs.get("media")
    if not raw:
        raise Unsupported("DASH media şablonu eksik.")
    item["media"] = raw
    if attrs.get("initialization"):
        item["initialization"] = address(template(attrs["initialization"], rep_id, bandwidth), base)
    runs, count, total = _dash_runs(spec["timeline"], attrs, total, timescale, pto)
    item["runs"] = runs
    # Check both endpoints, without materializing the segment loop.
    address(template(raw, rep_id, bandwidth, start, runs[0][0]), base)
    last = runs[-1]
    address(
        template(
            raw,
            rep_id,
            bandwidth,
            start + count - 1,
            last[0] + (last[2] - 1) * last[1],
        ),
        base,
    )
    return total


def _dash_representation(rep, base, props, spec, index, total, manifest_url):
    mime = props.get("mimeType", "")
    content = props.get("contentType") or mime.split("/")[0]
    codecs = props.get("codecs", "")
    if content not in ("video", "audio"):
        if re.search(r"avc|hev|hvc|vp0?9|av01", codecs):
            content = "video"
        elif re.search(r"mp4a|opus|vorbis|ac-3|ec-3", codecs):
            content = "audio"
        else:
            return None, total
    rep_id = str(rep.get("id", ""))
    bandwidth = integer(props.get("bandwidth"), lo=1, hi=10**12)
    item = dict(
        id="dash-" + str(index),
        representation=rep_id,
        bandwidth=bandwidth,
        type=content,
        url=base,
        codecs=codecs,
        language=props.get("lang", ""),
        ext="webm" if "webm" in mime else "mp4" if content == "video" else "m4a",
        height=integer(props.get("height"), default=0, hi=16384),
        width=integer(props.get("width"), default=0, hi=16384),
    )
    if spec is None:
        if base == manifest_url or urllib.parse.urlsplit(base).path.endswith("/"):
            raise Unsupported("DASH parça adresleme bilgisi eksik.")
        item["protocol"] = "https" if base.startswith("https:") else "http"
    else:
        attrs = spec["attrs"]
        timescale = integer(attrs.get("timescale"), default=1, lo=1, hi=10**12)
        pto = integer(attrs.get("presentationTimeOffset"), default=0)
        start = integer(attrs.get("startNumber"), default=1)
        item.update(protocol="http_dash_segments", timescale=timescale, pto=pto, startNumber=start)
        if spec["kind"] in ("SegmentList", "SegmentBase"):
            from browser_dash import range_spec

            range_spec(item, spec, base)
        else:
            total = _dash_template(item, spec, base, total)
    return item, total


def _dash_single(text, url, *, period_total=None):
    if not isinstance(text, str):
        raise Unsupported(
            "MPD listesi okunamadı; oturumla yeniden incele veya yt-dlp yöntemini seç."
        )
    if len(text.encode("utf-8")) > MAX_TEXT or re.search(r"<!\s*(DOCTYPE|ENTITY)", text, re.I):
        raise Unsupported("MPD XML içeriği geçersiz veya çok büyük.")
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        raise Unsupported("MPD XML ayrıştırılamadı.") from None
    if local(root) != "MPD" or root.get("type", "static") != "static":
        raise Unsupported("Canlı/dinamik MPD için yt-dlp yöntemi gerekiyor.")
    nodes = list(root.iter())
    if len(nodes) > 30000:
        raise Unsupported("MPD düğüm sınırı aşıldı.")
    if any(
        local(node) == "ContentProtection" or any("xlink" in k for k in node.attrib)
        for node in nodes
    ):
        raise Unsupported("Korumalı, SegmentBase veya harici bağlı MPD bu yöntemde desteklenmiyor.")
    periods = children(root, "Period")
    if len(periods) != 1:
        raise Unsupported("Çok dönemli MPD için yt-dlp yöntemi gerekiyor.")
    period = periods[0]
    period_start = duration(period.get("start")) or Fraction(0)
    total = duration(period.get("duration"))
    if total is None:
        presentation = duration(root.get("mediaPresentationDuration"))
        if presentation is not None:
            total = presentation - period_start
    if total is not None and total <= 0:
        raise Unsupported("MPD dönem süresi geçersiz.")
    if period_total is not None:
        total = period_total
    formats = []

    root_base, root_props, root_spec = _dash_inherit(root, address(url), {}, None)
    period_base, period_props, period_spec = _dash_inherit(period, root_base, root_props, root_spec)
    for adaptation in children(period, "AdaptationSet"):
        abase, aprops, aspec = _dash_inherit(adaptation, period_base, period_props, period_spec)
        for rep in children(adaptation, "Representation"):
            base, props, spec = _dash_inherit(rep, abase, aprops, aspec)
            item, total = _dash_representation(rep, base, props, spec, len(formats), total, url)
            if item is None:
                continue
            formats.append(item)
            if len(formats) > MAX_FORMATS:
                raise Unsupported("DASH kalite sınırı aşıldı.")
    if not formats or total is None or total <= 0:
        raise Unsupported("DASH içinde sonlu süreli medya bulunamadı.")
    return {"kind": "DASH", "url": url, "duration": float(total), "formats": formats}


def dash(text, url):
    from browser_dash import parse

    return parse(text, url)


def fragments(item):
    """Lazy expansion; integer Number/Time arithmetic never accumulates float error."""
    if item.get("initialization"):
        yield {
            "url": address(item["initialization"]),
            **(
                {"byte_range": item["initializationRange"]}
                if item.get("initializationRange")
                else {}
            ),
        }
    if "segments" in item:
        for index, segment in enumerate(item["segments"]):
            span = item["segmentRanges"][index] if item.get("segmentRanges") else None
            yield {"url": address(segment), **({"byte_range": span} if span else {})}
        return
    number = item["startNumber"]
    for point, step, count in item["runs"]:
        for offset in range(count):
            yield {
                "url": address(
                    template(
                        item["media"],
                        item["representation"],
                        item["bandwidth"],
                        number,
                        point + offset * step,
                    ),
                    item["url"],
                )
            }
            number += 1


def info_dict(plan, title, selector, referer="", user_agent=""):
    """Export only the selected native formats into yt-dlp's transport interface."""
    if not isinstance(plan, dict) or plan.get("version") not in (1, 2, 3):
        raise Unsupported("Yayın planı geçersiz; yeniden yakala.")
    ids = selector.split("+")
    if not 1 <= len(ids) <= 2 or any(not re.fullmatch(r"[\w.-]{1,80}", value) for value in ids):
        raise Unsupported("Yayın kalite seçimi geçersiz.")
    formats = []
    for identifier in ids:
        source = next((v for v in plan["formats"] if v["id"] == identifier), None)
        if source is None:
            raise Unsupported("Seçilen kalite yayın planında yok.")
        audio = source["type"] == "audio"
        item = dict(
            format_id=identifier,
            url=address(source["url"]),
            protocol=source["protocol"],
            ext=source.get("ext", "m4a" if audio else "mp4"),
            vcodec="none" if audio else source.get("codecs") or "unknown",
            acodec=source.get("codecs") or "unknown"
            if audio
            else "none"
            if source.get("separateAudio")
            else "unknown",
            tbr=source.get("bandwidth", 0) / 1000,
            height=source.get("height") or None,
            language=source.get("language") or None,
        )
        if source.get("parts"):
            parts = []
            for part in source["parts"]:
                subplan = {**plan, "formats": [part], "duration": part["duration"]}
                exported = info_dict(subplan, title, part["id"], referer, user_agent)["formats"][0]
                parts.append({"format": exported, "duration": part["duration"]})
            item["akis_parts"] = parts
            item["protocol"] = "http_dash_segments"
        elif source.get("indexRange"):
            item["akis_index"] = {
                key: source[key]
                for key in (
                    "url",
                    "indexRange",
                    "initialization",
                    "initializationRange",
                    "pto",
                    "timescale",
                )
                if key in source
            }
            item["akis_duration"] = plan["duration"]
        elif item["protocol"] == "http_dash_segments":
            expanded = []
            size = 0
            for fragment in fragments(source):
                size += len(fragment["url"].encode("utf-8"))
                if size > 16 * 1024 * 1024 or len(expanded) > MAX_SEGMENTS:
                    raise Unsupported("DASH parça adreslerinin bellek sınırı aşıldı.")
                expanded.append(fragment)
            item["fragments"] = expanded
        if item["protocol"] == "m3u8_native" and source.get("hls_media_playlist_data"):
            item["hls_media_playlist_data"] = source["hls_media_playlist_data"]
        formats.append(item)
    headers = {}
    if referer:
        headers["Referer"] = address(referer)
    if user_agent:
        headers["User-Agent"] = user_agent
    if plan.get("origin"):
        origin = urllib.parse.urlsplit(address(plan["origin"]))
        if origin.path not in ("", "/") or origin.query or origin.fragment:
            raise Unsupported("Geçersiz yayın kökeni.")
        headers["Origin"] = origin.scheme + "://" + origin.netloc
    if len(json.dumps(formats, ensure_ascii=False).encode("utf-8")) > 16 * 1024 * 1024:
        raise Unsupported("Seçilen yayın parçalarının toplam bellek sınırı aşıldı.")
    return dict(
        id="akis-native",
        title=title,
        webpage_url=address(plan["url"]),
        duration=plan.get("duration"),
        extractor="AkisManifest",
        extractor_key="AkisManifest",
        formats=formats,
        http_headers=headers,
    )


def selected_plan(plan, selector):
    """Retain only chosen tracks in the queue; no giant unselected manifests."""
    ids = selector.split("+")
    selected = [copy.deepcopy(item) for item in plan["formats"] if item["id"] in ids]
    if len(selected) != len(ids):
        raise Unsupported("Seçilen kalite yayın planında yok.")
    return {**plan, "formats": selected}
