"""aria2 console telemetry; never used to decide download completion."""
import re

_AMOUNT = r"(\d+(?:\.\d+)?)([KMGT]?i?B)?"
_PROGRESS = re.compile(
    r"\[#[0-9a-f]+\s+" + _AMOUNT + "/" + _AMOUNT
    + r"\((\d+)%\)\s+CN:(\d+)\s+DL:" + _AMOUNT + r"(?=[\s\]])"
)


def aria_progress(line):
    match = _PROGRESS.search(line)
    if not match:
        return None

    def amount(value, unit):
        power = 'KMGT'.find(unit[0]) + 1 if unit and unit[0] in 'KMGT' else 0
        return int(float(value) * 1024**power)

    done = amount(match[1], match[2])
    total = amount(match[3], match[4])
    speed = amount(match[7], match[8])
    if total and done > total:
        return None
    values = {'downloaded': done, 'speed': speed,
              'percent': min(100, int(match[5])), 'active_connections': int(match[6]),
              'eta': (total - done) / speed if total and speed else None}
    if total:
        values['total'] = total
    return values
