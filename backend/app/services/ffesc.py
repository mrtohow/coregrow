"""Paths inside FFmpeg filter options (file=, fontfile=, textfile=, lut3d=...).

FFmpeg parses a filter graph twice: once for the graph (quotes stripped there) and once for the filter's own
options, where ':' separates options. A Windows path like C:/Users/... is therefore cut at the drive letter
unless the colon is escaped. Use it as  file='{filter_path(p)}'  (keep the single quotes)."""
from pathlib import Path
from typing import Union


def filter_path(path: Union[str, Path]) -> str:
    return str(path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'").replace(",", "\\,")
