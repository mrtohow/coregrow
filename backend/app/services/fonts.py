"""Fonts for designs: the good Latin fonts installed on this computer, with their styles
(Regular, Bold, Italic, Light...). Fonts the owner installs themselves are included too.

Scanned once per run; each style maps to (file, face index) so .ttc collections work.
"""
import os
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from PIL import ImageFont

# curated families by category (macOS and Windows names); anything else must be user-installed
CATEGORIES: Dict[str, List[str]] = {
    "Sans serif": [
        "Inter", "Arial", "Arial Black", "Arial Narrow", "Arial Rounded MT Bold", "Helvetica", "Helvetica Neue", "Avenir",
        "Avenir Next", "Avenir Next Condensed", "Futura", "Gill Sans", "Optima", "Verdana", "Trebuchet MS", "Tahoma",
        "PT Sans", "PT Sans Narrow", "Seravek", "DIN Alternate", "DIN Condensed", "Impact", "Skia", "Lucida Grande",
        "Segoe UI", "Calibri", "Candara", "Corbel", "Bahnschrift", "Franklin Gothic Medium", "Century Gothic", "DejaVu Sans",
    ],
    "Serif": [
        "Georgia", "Times New Roman", "Times", "Baskerville", "Didot", "Bodoni 72", "Bodoni 72 Oldstyle", "Big Caslon",
        "Hoefler Text", "Palatino", "Palatino Linotype", "Cochin", "Charter", "Iowan Old Style", "PT Serif", "Rockwell",
        "Superclarendon", "Athelas", "American Typewriter", "Copperplate", "Cambria", "Constantia", "Book Antiqua", "STIX Two Text",
    ],
    "Script & handwriting": [
        "Brush Script MT", "Snell Roundhand", "Zapfino", "SignPainter", "Bradley Hand", "Savoye LET", "Apple Chancery",
        "Noteworthy", "Marker Felt", "Chalkboard SE", "Chalkduster", "Comic Sans MS", "Party LET", "Trattatello",
        "Segoe Script", "Segoe Print", "Ink Free", "Gabriola", "Lucida Handwriting",
    ],
    "Display": ["Phosphate", "Herculanum", "Luminari", "Papyrus", "Academy Engraved LET", "Silom", "Krungthep", "Stencil", "Algerian"],
    "Monospace": ["Courier New", "Courier", "Menlo", "Monaco", "Andale Mono", "PT Mono", "Consolas", "Lucida Console"],
}
_CURATED = {f: c for c, fams in CATEGORIES.items() for f in fams}

# preferred style when a design names none (or one this computer lacks)
_PREFERRED = ["Bold", "Semibold", "SemiBold", "Demi Bold", "Medium", "Regular", "Roman", "Book", "Plain"]


def _dirs() -> List[Tuple[Path, bool]]:
    """(folder, user_installed). User-installed fonts are always offered."""
    home = Path.home()
    win = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
    local_win = Path(os.environ.get("LOCALAPPDATA", str(home))) / "Microsoft" / "Windows" / "Fonts"
    return [
        (Path("/System/Library/Fonts"), False), (Path("/System/Library/Fonts/Supplemental"), False),
        (Path("/Library/Fonts"), True), (home / "Library" / "Fonts", True),
        (win, False), (local_win, True),
        (Path("/usr/share/fonts"), False), (home / ".fonts", True), (home / ".local" / "share" / "fonts", True),
    ]


@lru_cache(maxsize=1)
def catalog() -> Dict[str, Dict[str, object]]:
    """{family: {"category": str, "styles": {style: (path, index)}}}"""
    out: Dict[str, Dict[str, object]] = {}
    for folder, user in _dirs():
        if not folder.is_dir():
            continue
        files = folder.rglob("*") if str(folder).startswith("/usr/share") else folder.iterdir()
        for p in files:
            if p.suffix.lower() not in (".ttf", ".otf", ".ttc"):
                continue
            for idx in range(32 if p.suffix.lower() == ".ttc" else 1):
                try:
                    fam, style = ImageFont.truetype(str(p), 12, index=idx).getname()
                except Exception:
                    break
                if not fam or fam.startswith("."):
                    continue
                if fam not in _CURATED and not user:
                    continue
                entry = out.setdefault(fam, {"category": _CURATED.get(fam, "Your fonts"), "styles": {}})
                styles = entry["styles"]  # type: ignore[assignment]
                styles.setdefault(style or "Regular", (str(p), idx))  # type: ignore[union-attr]
    return dict(sorted(out.items(), key=lambda kv: kv[0].lower()))


def _style_rank(style: str) -> Tuple[int, str]:
    s = style.lower()
    italic = "italic" in s or "oblique" in s
    weights = ["thin", "ultralight", "ultra light", "extralight", "light", "book", "roman", "regular", "plain", "medium",
               "demi", "semibold", "semi bold", "bold", "extrabold", "heavy", "black", "ultrabold", "extrablack"]
    w = next((i for i, k in enumerate(weights) if k in s), 7)
    return (w * 2 + (1 if italic else 0), s)


def listing() -> List[Dict[str, object]]:
    """For the design editor: every family with its styles, lightest to heaviest."""
    return [{"family": fam, "category": e["category"], "styles": sorted(e["styles"].keys(), key=_style_rank)}  # type: ignore[union-attr]
            for fam, e in catalog().items()]


def resolve(family: Optional[str], style: Optional[str] = None) -> Optional[Tuple[str, int]]:
    """(file, face index) for a family and style; picks a sensible style when that one isn't installed."""
    e = catalog().get(family or "")
    if not e:
        return None
    styles: Dict[str, Tuple[str, int]] = e["styles"]  # type: ignore[assignment]
    if style and style in styles:
        return styles[style]
    for s in _PREFERRED:
        if s in styles:
            return styles[s]
    return next(iter(styles.values()))
