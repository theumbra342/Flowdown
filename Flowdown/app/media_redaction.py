"""Redact transport secrets before an error crosses into persistent logs/UI."""

import re
import urllib.parse


def redact(value):
    text = str(value)

    def address(match):
        try:
            parsed = urllib.parse.urlsplit(match.group())
            return parsed.scheme + "://" + (parsed.hostname or "adres") + "/[adres gizlendi]"
        except ValueError:
            return "[adres gizlendi]"

    text = re.sub(r"https?://[^\s\"'<>]+", address, text, flags=re.I)
    return re.sub(
        r"(?im)\b(cookie|set-cookie|authorization|proxy-authorization)\s*:\s*[^\r\n]+",
        r"\1: [gizlendi]",
        text,
    )
