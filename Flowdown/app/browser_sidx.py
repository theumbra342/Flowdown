"""Bounded ISO BMFF SIDX v0/v1 and strict HTTP byte-range responses."""

from fractions import Fraction
import re
import struct
from yt_dlp.networking import Request
import browser_streams as s

MAX_INDEX = 2 * 1024 * 1024


def checked_response(response, headers):
    value = next((v for k, v in headers.items() if k.lower() == "range"), None)
    if not value:
        return response
    wanted = re.fullmatch(r"bytes=(\d+)-(\d*)", value)
    received = re.fullmatch(
        r"bytes (\d+)-(\d+)/(\d+|\*)", response.headers.get("Content-Range", "")
    )
    if (
        not wanted
        or response.status != 206
        or not received
        or int(wanted[1]) != int(received[1])
        or wanted[2]
        and int(wanted[2]) != int(received[2])
    ):
        response.close()
        raise s.Unsupported(
            "Sunucu istenen byte aralığını doğru döndürmedi; tam dosya parça yerine kullanılmadı."
        )
    expected = int(received[2]) - int(received[1]) + 1
    if expected <= 0 or received[3] != "*" and int(received[2]) >= int(received[3]):
        response.close()
        raise s.Unsupported("Byte aralığının toplam dosya boyutu geçersiz.")
    if response.headers.get("Content-Length") is not None and response.headers[
        "Content-Length"
    ] != str(expected):
        response.close()
        raise s.Unsupported("Byte aralığı yanıt uzunluğu uyuşmuyor.")
    return response


def parse(data, *, offset=0):
    if not isinstance(data, bytes) or len(data) > MAX_INDEX:
        raise s.Unsupported("SIDX indeksi çok büyük veya geçersiz.")
    position = 0
    found = None
    while position + 8 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, position)
        header = 8
        if size == 1:
            if position + 16 > len(data):
                raise s.Unsupported("SIDX kutu başlığı eksik.")
            size = struct.unpack_from(">Q", data, position + 8)[0]
            header = 16
        elif size == 0:
            size = len(data) - position
        end = position + size
        if size < header or end > len(data):
            raise s.Unsupported("SIDX kutu sınırı geçersiz.")
        if kind == b"sidx":
            if found is not None:
                raise s.Unsupported("Aynı indexRange içinde birden fazla SIDX belirsiz.")
            payload = data[position + header : end]
            if len(payload) < 24 or payload[0] not in (0, 1):
                raise s.Unsupported("SIDX sürümü veya başlığı desteklenmiyor.")
            timescale = struct.unpack_from(">I", payload, 8)[0]
            version = payload[0]
            prefix = 20 if version == 0 else 28
            if len(payload) < prefix + 4 or not timescale:
                raise s.Unsupported("SIDX zaman ölçeği veya başlığı geçersiz.")
            earliest, first_offset = struct.unpack_from(
                ">II" if version == 0 else ">QQ", payload, 12
            )
            count = struct.unpack_from(">H", payload, prefix + 2)[0]
            if not count or len(payload) != prefix + 4 + count * 12:
                raise s.Unsupported("SIDX referans listesi eksik veya boş.")
            cursor, point = offset + end + first_offset, earliest
            references = []
            for index in range(count):
                reference, duration, _sap = struct.unpack_from(
                    ">III", payload, prefix + 4 + index * 12
                )
                if reference >> 31:
                    raise s.Unsupported(
                        "İç içe SIDX indeksleri bu sürümde desteklenmiyor; yt-dlp yöntemini seç."
                    )
                length = reference & 0x7FFFFFFF
                if not length or not duration or cursor + length >= 2**63:
                    raise s.Unsupported("SIDX parça uzunluğu veya zamanı geçersiz.")
                references.append(
                    {
                        "byte_range": {"start": cursor, "end": cursor + length},
                        "time": point,
                        "duration": duration,
                    }
                )
                cursor += length
                point += duration
            found = {"timescale": timescale, "references": references}
        position = end
    if position != len(data) or found is None:
        raise s.Unsupported("indexRange içinde tam bir SIDX bulunamadı.")
    return found


def resolve(downloader, fmt):
    spec = fmt["akis_index"]
    span = spec["indexRange"]
    expected = span["end"] - span["start"]
    if not 0 < expected <= MAX_INDEX:
        raise s.Unsupported("SIDX istek sınırı aşıldı.")
    headers = {
        **downloader.params.get("http_headers", {}),
        "Range": f"bytes={span['start']}-{span['end'] - 1}",
    }
    with downloader.urlopen(Request(spec["url"], headers=headers)) as response:
        checked_response(response, headers)
        data = response.read(expected + 1)
    if len(data) != expected:
        raise s.Unsupported("SIDX yanıtı eksik.")
    index = parse(data, offset=span["start"])
    scale = index["timescale"]
    start = Fraction(spec.get("pto", 0), spec.get("timescale", 1))
    end = start + Fraction(str(fmt["akis_duration"]))
    references = [
        ref
        for ref in index["references"]
        if Fraction(ref["time"] + ref["duration"], scale) > start
        and Fraction(ref["time"], scale) < end
    ]
    if (
        not references
        or Fraction(references[0]["time"], scale) != start
        or Fraction(references[-1]["time"] + references[-1]["duration"], scale) < end
    ):
        raise s.Unsupported(
            "SIDX dönem başlangıcına hizalı değil veya sürenin tamamını kapsamıyor."
        )
    fragments = []
    if spec.get("initialization"):
        fragments.append(
            {
                "url": spec["initialization"],
                **(
                    {"byte_range": spec["initializationRange"]}
                    if spec.get("initializationRange")
                    else {}
                ),
            }
        )
    fragments.extend({"url": spec["url"], "byte_range": ref["byte_range"]} for ref in references)
    return {**fmt, "fragments": fragments}
