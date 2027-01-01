"""Public display details; never expose format tokens, cookies or request headers."""

import math
import re


def public_details(metadata, choices):
    duration = metadata.get("duration")
    if not isinstance(duration, (int, float)) or not math.isfinite(duration) or duration < 0:
        duration = None
    public = []
    for choice in choices[:256]:
        label = str(choice.get("label", "Orijinal"))[:300]
        match = re.search(r"\b(\d{2,4}p)\b", label)
        size = choice.get("size")
        if not isinstance(size, (int, float)) or not math.isfinite(size) or size <= 0:
            size = None
        bitrate = choice.get("bitrate")
        if (
            not isinstance(bitrate, (int, float))
            or not math.isfinite(bitrate)
            or not 0 < bitrate < 10000000
        ):
            bitrate = None
        estimated = bool(choice.get("size_estimated", False) or "~" in label)
        if size is None and duration and bitrate:
            size = int(duration * bitrate * 125)
            estimated = True
        public.append(
            {
                "label": label,
                "size": size,
                "sizeEstimated": estimated,
                "bitrate": bitrate,
                "sizeKind": "estimated"
                if size and estimated
                else "reported"
                if size
                else "unknown",
                **{
                    key: str(choice.get(key) or "")[:120]
                    for key in (
                        "language",
                        "videoCodec",
                        "audioCodec",
                        "audioMode",
                        "qualitySource",
                    )
                },
                "quality": match.group(1)
                if match
                else "Yalnız ses"
                if choice.get("audio")
                else "En iyi"
                if "En iyi" in label
                else "Çözünürlük bilinmiyor"
                if metadata.get("capturedManifest")
                else "Orijinal",
            }
        )
    return {
        "outputKind": metadata.get("kind", "video"),
        "duration": duration,
        "choices": public,
        **({"live": True} if metadata.get("live") else {}),
    }
