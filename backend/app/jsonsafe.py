"""JSON can't carry NaN or ±Infinity, and FFmpeg / statistics produce them for silent audio, black frames or
single-frame clips. One bad number would make a whole API response fail, so they become None (unknown)."""
import math
from typing import Any


def finite(x: Any) -> Any:
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {k: finite(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [finite(v) for v in x]
    return x
