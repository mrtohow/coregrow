"""Layered, editable graphic designs rendered with Pillow.

A design is JSON (stored on the content item) so the owner can change any text, colour
or image later and re-export; the PNG is only an output.
"""
import io
from pathlib import Path
from typing import Any, Dict, List, Optional

from PIL import Image, ImageColor, ImageDraw, ImageFont

FORMATS = {
    "youtube_thumbnail": (1280, 720),
    "instagram_square": (1080, 1080),
    "instagram_portrait": (1080, 1350),
    "story_vertical": (1080, 1920),
    "linkedin_post": (1200, 627),
    "facebook_post": (1200, 630),
}

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/inter/Inter-Bold.ttf", "/usr/share/fonts/opentype/inter/Inter-Bold.otf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc",
]


def _font(size: int, path: Optional[str] = None):
    for p in ([path] if path else []) + FONT_CANDIDATES:
        if p and Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


def _rgba(c: str):
    c = c.strip()
    if c.startswith("#") and len(c) == 9:
        r, g, b = ImageColor.getrgb(c[:7])
        return (r, g, b, int(c[7:], 16))
    return ImageColor.getrgb(c) + ((255,) if len(ImageColor.getrgb(c)) == 3 else ())


def _wrap(draw, text: str, font, max_w: int) -> List[str]:
    lines: List[str] = []
    for para in text.split("\n"):
        words, cur = para.split(), ""
        for w in words:
            trial = f"{cur} {w}".strip()
            if draw.textlength(trial, font=font) <= max_w or not cur:
                cur = trial
            else:
                lines.append(cur)
                cur = w
        lines.append(cur)
    return lines


def render(design: Dict[str, Any], images: Dict[str, bytes]) -> bytes:
    """design = {"width","height","layers":[...]} ; images maps layer image refs to bytes."""
    W, H = int(design["width"]), int(design["height"])
    canvas = Image.new("RGBA", (W, H), _rgba(design.get("background", "#0B0F17")))
    for layer in design.get("layers", []):
        if not layer.get("visible", True):
            continue
        t = layer["type"]
        if t == "image" and layer.get("ref") in images:
            img = Image.open(io.BytesIO(images[layer["ref"]])).convert("RGBA")
            box_w = int(layer.get("w", W)); box_h = int(layer.get("h", H))
            if layer.get("fit", "cover") == "cover":
                s = max(box_w / img.width, box_h / img.height)
            else:
                s = min(box_w / img.width, box_h / img.height)
            img = img.resize((max(1, int(img.width * s)), max(1, int(img.height * s))), Image.LANCZOS)
            if layer.get("fit", "cover") == "cover":
                l = (img.width - box_w) // 2; tp = (img.height - box_h) // 2
                img = img.crop((l, tp, l + box_w, tp + box_h))
            if layer.get("opacity", 1) < 1:
                a = img.getchannel("A").point(lambda p: int(p * layer["opacity"]))
                img.putalpha(a)
            canvas.alpha_composite(img, (int(layer.get("x", 0)), int(layer.get("y", 0))))
        elif t == "rect":
            over = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            d = ImageDraw.Draw(over)
            x, y = int(layer.get("x", 0)), int(layer.get("y", 0))
            d.rounded_rectangle([x, y, x + int(layer["w"]), y + int(layer["h"])], radius=int(layer.get("radius", 0)),
                                fill=_rgba(layer.get("fill", "#000000AA")))
            canvas.alpha_composite(over)
        elif t == "gradient":
            over = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            c = _rgba(layer.get("color", "#000000"))
            start = float(layer.get("from", 0.4))
            for yy in range(H):
                f = max(0.0, (yy / H - start) / max(1 - start, 1e-3))
                ImageDraw.Draw(over).line([(0, yy), (W, yy)], fill=(c[0], c[1], c[2], int(min(f, 1) * c[3])))
            canvas.alpha_composite(over)
        elif t == "text":
            d = ImageDraw.Draw(canvas)
            font = _font(int(layer.get("size", 72)), layer.get("font_path"))
            max_w = int(layer.get("max_width", W - 2 * int(layer.get("x", 60))))
            lines = _wrap(d, layer.get("text", ""), font, max_w)
            y = int(layer.get("y", 60))
            lh = int(layer.get("size", 72) * float(layer.get("line_height", 1.1)))
            for line in lines:
                x = int(layer.get("x", 60))
                if layer.get("align") == "center":
                    x = int((W - d.textlength(line, font=font)) / 2)
                d.text((x, y), line, font=font, fill=_rgba(layer.get("color", "#FFFFFF")),
                       stroke_width=int(layer.get("stroke", 0)), stroke_fill=_rgba(layer.get("stroke_color", "#000000")))
                y += lh
    out = io.BytesIO()
    canvas.convert("RGB").save(out, "PNG", optimize=True)
    return out.getvalue()


def thumbnail_template(fmt: str, headline: str, sub: str, brand: Dict[str, Any], has_background: bool,
                       has_logo: bool) -> Dict[str, Any]:
    W, H = FORMATS.get(fmt, FORMATS["youtube_thumbnail"])
    primary = brand.get("primary", "#1688FF")
    layers: List[Dict[str, Any]] = []
    if has_background:
        layers.append({"id": "bg", "type": "image", "ref": "background", "x": 0, "y": 0, "w": W, "h": H, "fit": "cover"})
    layers.append({"id": "shade", "type": "gradient", "color": "#000000E6", "from": 0.25})
    big = int(min(W, H) * (0.13 if W > H else 0.09))
    layers.append({"id": "accent", "type": "rect", "x": int(W * 0.05), "y": int(H * 0.56) - 18, "w": int(W * 0.08), "h": 10,
                   "fill": primary})
    layers.append({"id": "headline", "type": "text", "text": headline.upper(), "x": int(W * 0.05), "y": int(H * 0.56),
                   "size": big, "color": "#FFFFFF", "stroke": 3, "stroke_color": "#000000", "max_width": int(W * 0.85)})
    if sub:
        layers.append({"id": "sub", "type": "text", "text": sub, "x": int(W * 0.05), "y": int(H * 0.86),
                       "size": int(big * 0.36), "color": primary})
    if has_logo:
        s = int(min(W, H) * 0.12)
        layers.append({"id": "logo", "type": "image", "ref": "logo", "x": W - s - int(W * 0.04), "y": int(H * 0.05),
                       "w": s, "h": s, "fit": "contain"})
    return {"width": W, "height": H, "background": brand.get("background", "#0B0F17"), "layers": layers, "format": fmt}
