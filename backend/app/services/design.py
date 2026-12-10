"""Layered, editable graphic designs rendered with Pillow.

A design is JSON (stored on the content item) so the owner can change any text, colour
or image later and re-export; the PNG is only an output.
"""
import io
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

from PIL import Image, ImageChops, ImageColor, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps

FORMATS = {
    "youtube_thumbnail": (1280, 720),
    "youtube_banner": (2560, 1440),
    "instagram_square": (1080, 1080),
    "instagram_portrait": (1080, 1350),
    "story_vertical": (1080, 1920),
    "tiktok_cover": (1080, 1920),
    "facebook_post": (1200, 630),
    "facebook_cover": (1640, 624),
    "linkedin_post": (1200, 627),
    "linkedin_banner": (1584, 396),
    "x_post": (1600, 900),
    "pinterest_pin": (1000, 1500),
    "presentation_16_9": (1920, 1080),
}


def format_key(v: Any, default: str = "youtube_thumbnail") -> str:
    """Map a format name or the AI's or owner's wording ("9:16", "vertical", "TikTok cover", "1:1", "16:9") to a FORMATS key."""
    t = str(v or "").strip().lower()
    if t in FORMATS:
        return t
    if any(k in t for k in ("9:16", "reel", "tiktok", "short", "vertical", "story", "stories")):
        return "story_vertical"
    if any(k in t for k in ("4:5", "portrait")):
        return "instagram_portrait"
    if any(k in t for k in ("1:1", "square", "feed")):
        return "instagram_square"
    if any(k in t for k in ("2:3", "pinterest", "pin")):
        return "pinterest_pin"
    if any(k in t for k in ("16:9", "youtube", "horizontal", "landscape", "wide")):
        return "youtube_thumbnail"
    return default


FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/inter/Inter-Bold.ttf", "/usr/share/fonts/opentype/inter/Inter-Bold.otf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc",
    os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "arialbd.ttf"),
]


def _font(size: int, path: Optional[str] = None, name: Optional[str] = None, style: Optional[str] = None):
    from app.services import fonts
    from app.services.render import FONT_FILES  # the same font list the video editor offers
    if name:
        hit = fonts.resolve(name, style)
        if hit:
            try:
                return ImageFont.truetype(hit[0], size, index=hit[1])
            except OSError:
                pass
    named = FONT_FILES.get(name or "", []) if name else []
    for p in ([path] if path else []) + named + FONT_CANDIDATES:
        if p and Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


def _rgba(c: str):
    c = (c or "#000000").strip()
    if c.startswith("#") and len(c) == 9:
        r, g, b = ImageColor.getrgb(c[:7])
        return (r, g, b, int(c[7:], 16))
    rgb = ImageColor.getrgb(c)
    return rgb + ((255,) if len(rgb) == 3 else ())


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


def _num(layer: Dict[str, Any], k: str, default: float) -> float:
    try:
        return float(layer.get(k, default))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------- picture filters for image layers
def _skin_mask(rgb: Image.Image) -> Image.Image:
    """Soft mask of skin-coloured areas (YCbCr skin range), feathered so edits blend in."""
    _, cb, cr = rgb.convert("YCbCr").split()
    m = ImageChops.multiply(cb.point(lambda v: 255 if 77 <= v <= 127 else 0), cr.point(lambda v: 255 if 133 <= v <= 173 else 0))
    m = m.filter(ImageFilter.MedianFilter(5))
    return m.filter(ImageFilter.GaussianBlur(max(2, min(rgb.size) / 120)))


def _protect(rgb: Image.Image, r: float, threshold: int = 10, grow: int = 5) -> Image.Image:
    """Where NOT to soften: strong outlines (eyes, lips, brows, hair, the face edge)."""
    e = ImageOps.grayscale(rgb).filter(ImageFilter.FIND_EDGES)
    e = e.point(lambda v, t=threshold: 0 if v < t else min(255, (v - t) * 10)).filter(ImageFilter.MaxFilter(grow))
    return e.filter(ImageFilter.GaussianBlur(max(1.5, r)))


def _soft_skin(rgb: Image.Image, amount: float) -> Image.Image:
    """Smooth skin while keeping eyes, lips, hair and outlines sharp (edge-aware blend on skin only)."""
    k = min(amount, 100) / 100
    r = max(1.0, min(rgb.size) * 0.008 * (0.5 + k))
    smooth = rgb.filter(ImageFilter.GaussianBlur(r))
    mask = ImageChops.subtract(_skin_mask(rgb), _protect(rgb, r)).point(lambda v: int(v * (0.35 + 0.6 * k)))
    out = Image.composite(smooth, rgb, mask)
    # bring a little natural texture back so it doesn't look plastic
    return Image.blend(out, rgb, 0.12 * (1 - k))


def _retouch_skin(rgb: Image.Image, amount: float) -> Image.Image:
    """Remove spots and blemishes (small marks darker than the skin around them), even out the tone
    and add a gentle healthy glow, on skin only. Eyes, brows and outlines are left alone."""
    k = min(amount, 100) / 100
    W, H = rgb.size
    R = max(2.0, min(W, H) / 60)
    base = rgb.filter(ImageFilter.GaussianBlur(R))  # what the skin around each point looks like
    darker = ImageChops.subtract(ImageOps.grayscale(base), ImageOps.grayscale(rgb))
    # keep only SMALL dark marks: remove big dark areas (eyes, brows, hair) with an opening on a small copy
    q = 4
    small = darker.resize((max(1, W // q), max(1, H // q)), Image.BILINEAR)
    big = small.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.MaxFilter(7)).resize((W, H), Image.BILINEAR)
    spots = ImageChops.subtract(darker, big.filter(ImageFilter.GaussianBlur(2)))
    spots = spots.point(lambda v: 0 if v < 3 else min(255, (v - 3) * 14)).filter(ImageFilter.MaxFilter(3))
    spots = spots.filter(ImageFilter.GaussianBlur(max(1, R / 6)))
    skin = _skin_mask(rgb)
    keep = ImageChops.subtract(skin, big.point(lambda v: min(255, v * 12)).filter(ImageFilter.GaussianBlur(R / 2)))
    # very high-contrast lines (brows, lashes, hair) are features, not blemishes
    spot_mask = ImageChops.subtract(ImageChops.multiply(spots, keep), _protect(rgb, R / 4, threshold=60, grow=11))
    out = Image.composite(base, rgb, spot_mask.point(lambda v: int(v * min(1, 0.4 + k))))
    # even tone + slight warmth and brightness on skin (not across outlines)
    tone_mask = ImageChops.subtract(keep, _protect(rgb, R / 4)).point(lambda v: int(v * (0.25 + 0.6 * k)))
    even = ImageEnhance.Brightness(Image.blend(out, out.filter(ImageFilter.GaussianBlur(R / 3)), 0.35 * k)).enhance(1 + 0.05 * k)
    even = Image.merge("RGB", [even.getchannel("R").point(lambda v: min(255, int(v * (1 + 0.025 * k)))), even.getchannel("G"), even.getchannel("B")])
    out = Image.composite(even, out, tone_mask)
    glow = out.filter(ImageFilter.GaussianBlur(max(2, min(W, H) / 90)))
    return Image.composite(Image.blend(out, ImageChops.screen(out, glow), 0.1 * k), out, keep)


def _filter_image(img: Image.Image, f: Dict[str, Any]) -> Image.Image:
    if not f:
        return img
    alpha = img.getchannel("A")
    rgb = img.convert("RGB")
    if float(f.get("retouch", 0) or 0) > 0:
        rgb = _retouch_skin(rgb, float(f["retouch"]))
    if float(f.get("soft_skin", 0) or 0) > 0:
        rgb = _soft_skin(rgb, float(f["soft_skin"]))
    if f.get("grayscale"):
        rgb = ImageOps.grayscale(rgb).convert("RGB")
    if f.get("sepia"):
        g = ImageOps.grayscale(rgb)
        rgb = ImageOps.colorize(g, "#2b1d0e", "#f3e0c0").convert("RGB")
    for key, enh in (("brightness", ImageEnhance.Brightness), ("contrast", ImageEnhance.Contrast),
                     ("saturation", ImageEnhance.Color), ("sharpness", ImageEnhance.Sharpness)):
        v = float(f.get(key, 0) or 0)  # -100..100, 0 = unchanged
        if v:
            rgb = enh(rgb).enhance(max(0.0, 1 + v / 100))
    if f.get("invert"):
        rgb = ImageOps.invert(rgb)
    blur = float(f.get("blur", 0) or 0)
    if blur > 0:
        rgb = rgb.filter(ImageFilter.GaussianBlur(min(blur, 60)))
    out = rgb.convert("RGBA")
    out.putalpha(alpha)
    return out


def _round_mask(size, radius: int) -> Image.Image:
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=255)
    return m


# ---------------------------------------------------------------- one layer on a transparent full-size sheet
def _draw_layer(layer: Dict[str, Any], W: int, H: int, images: Dict[str, bytes]) -> Optional[Image.Image]:
    t = layer.get("type")
    sheet = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    x, y = int(_num(layer, "x", 0)), int(_num(layer, "y", 0))
    if t == "image":
        if layer.get("ref") not in images:
            return None
        img = Image.open(io.BytesIO(images[layer["ref"]]))
        img = ImageOps.exif_transpose(img).convert("RGBA")
        box_w, box_h = max(1, int(_num(layer, "w", W))), max(1, int(_num(layer, "h", H)))
        cover = layer.get("fit", "cover") == "cover"
        s = max(box_w / img.width, box_h / img.height) if cover else min(box_w / img.width, box_h / img.height)
        img = img.resize((max(1, int(img.width * s)), max(1, int(img.height * s))), Image.LANCZOS)
        if cover:
            l, tp = (img.width - box_w) // 2, (img.height - box_h) // 2
            img = img.crop((l, tp, l + box_w, tp + box_h))
        if layer.get("flip"):
            img = ImageOps.mirror(img)
        img = _filter_image(img, layer.get("filters") or {})
        r = int(_num(layer, "radius", 0))
        if r > 0 or layer.get("shape") == "circle":
            mask = Image.new("L", img.size, 0)
            if layer.get("shape") == "circle":
                ImageDraw.Draw(mask).ellipse([0, 0, img.width - 1, img.height - 1], fill=255)
            else:
                mask = _round_mask(img.size, r)
            img.putalpha(ImageChops.multiply(img.getchannel("A"), mask))
        ox = x + (box_w - img.width) // 2 if not cover else x
        oy = y + (box_h - img.height) // 2 if not cover else y
        sheet.alpha_composite(img, (ox, oy)) if 0 <= ox and 0 <= oy else sheet.paste(img, (ox, oy), img)
    elif t in ("rect", "ellipse"):
        d = ImageDraw.Draw(sheet)
        box = [x, y, x + int(_num(layer, "w", 100)), y + int(_num(layer, "h", 100))]
        fill = _rgba(layer["fill"]) if layer.get("fill") else None
        sw = int(_num(layer, "stroke_width", 0))
        outline = _rgba(layer.get("stroke_color", "#FFFFFF")) if sw > 0 else None
        if t == "rect":
            d.rounded_rectangle(box, radius=int(_num(layer, "radius", 0)), fill=fill, outline=outline, width=sw)
        else:
            d.ellipse(box, fill=fill, outline=outline, width=sw)
    elif t == "line":
        d = ImageDraw.Draw(sheet)
        d.line([x, y, int(_num(layer, "x2", x + 200)), int(_num(layer, "y2", y))], fill=_rgba(layer.get("color", "#FFFFFF")),
               width=max(1, int(_num(layer, "width", 6))))
    elif t == "gradient":
        c1 = _rgba(layer.get("color", "#000000"))
        c2 = _rgba(layer["color2"]) if layer.get("color2") else (c1[0], c1[1], c1[2], 0)
        start = min(0.99, max(0.0, _num(layer, "from", 0.4)))
        direction = layer.get("direction", "down")
        vertical = direction in ("down", "up")
        n = H if vertical else W
        strip = Image.new("RGBA", (1, n) if vertical else (n, 1))
        px = strip.load()
        for i in range(n):
            p = i / max(n - 1, 1)
            if direction in ("up", "left"):
                p = 1 - p
            f = min(1.0, max(0.0, (p - start) / max(1 - start, 1e-3)))
            # f = 0 at the start → colour 2 (default: transparent), f = 1 → colour 1
            col = tuple(int(c2[k] + (c1[k] - c2[k]) * f) for k in range(4))
            px[(0, i) if vertical else (i, 0)] = col
        sheet = strip.resize((W, H), Image.BILINEAR)
    elif t == "text":
        d = ImageDraw.Draw(sheet)
        size = max(4, int(_num(layer, "size", 72)))
        font = _font(size, layer.get("font_path"), layer.get("font"), layer.get("font_style"))
        text = str(layer.get("text", ""))
        if layer.get("case") == "upper":
            text = text.upper()
        max_w = int(_num(layer, "max_width", W - 2 * x)) or W
        lines = _wrap(d, text, font, max(10, max_w))
        lh = int(size * _num(layer, "line_height", 1.1))
        align = layer.get("align", "left")
        # old designs used "center" to mean the middle of the canvas
        box_l, box_w = (0, W) if align == "center" and "max_width" not in layer else (x, max_w)
        widths = [d.textlength(ln, font=font) for ln in lines]
        xs = [int(box_l + (box_w - w) / 2) if align == "center" else int(box_l + box_w - w) if align == "right" else x for w in widths]
        box = layer.get("box")
        if box and box.get("on", True) and lines:
            pad = int(box.get("padding", size * 0.3))
            top, bottom = y - pad, y + lh * len(lines) - (lh - size) + pad
            d.rounded_rectangle([min(xs) - pad, top, max(xi + w for xi, w in zip(xs, widths)) + pad, bottom],
                                radius=int(box.get("radius", pad * 0.6)), fill=_rgba(box.get("color", "#000000B3")))
        yy = y
        for ln, xi in zip(lines, xs):
            d.text((xi, yy), ln, font=font, fill=_rgba(layer.get("color", "#FFFFFF")),
                   stroke_width=int(_num(layer, "stroke", 0)), stroke_fill=_rgba(layer.get("stroke_color", "#000000")))
            yy += lh
    else:
        return None
    return sheet


def _finish_layer(sheet: Image.Image, layer: Dict[str, Any]) -> Image.Image:
    """Rotation, glow/shadow and opacity: the same for every kind of layer."""
    rot = _num(layer, "rotation", 0)
    if rot:
        bb = sheet.getbbox()
        if bb:
            c = ((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2)
            sheet = sheet.rotate(-rot, resample=Image.BICUBIC, center=c)
    sh = layer.get("shadow")
    glow = layer.get("glow")
    extras = []
    for fx, default in ((sh, "#000000B3"), (glow, "#1688FF")):
        if fx and fx.get("on", True):
            col = _rgba(fx.get("color", default))
            a = sheet.getchannel("A").point(lambda p, k=col[3]: p * k // 255)
            blur = float(fx.get("blur", 12))
            if blur > 0:
                a = a.filter(ImageFilter.GaussianBlur(min(blur, 80)))
            if fx is glow:
                a = a.point(lambda p: min(255, int(p * 1.8)))
            s = Image.new("RGBA", sheet.size, col[:3] + (0,))
            s.putalpha(a)
            if fx is sh:
                s = ImageChops.offset(s, int(fx.get("x", 6)), int(fx.get("y", 8)))
            extras.append(s)
    if extras:
        base = Image.new("RGBA", sheet.size, (0, 0, 0, 0))
        for e in extras:
            base.alpha_composite(e)
        base.alpha_composite(sheet)
        sheet = base
    op = _num(layer, "opacity", 1)
    if op < 1:
        sheet.putalpha(sheet.getchannel("A").point(lambda p: int(p * max(0.0, op))))
    return sheet


# ---------------------------------------------------------------- whole-design finishing effects
def _apply_effects(canvas: Image.Image, fx: Dict[str, Any]) -> Image.Image:
    W, H = canvas.size
    if not fx:
        return canvas
    tint = fx.get("tint")
    ts = float(fx.get("tint_strength", 0) or 0)
    if tint and ts > 0:
        over = Image.new("RGBA", (W, H), _rgba(tint)[:3] + (int(255 * min(ts, 100) / 100),))
        canvas.alpha_composite(over)
    for key, enh in (("brightness", ImageEnhance.Brightness), ("contrast", ImageEnhance.Contrast), ("saturation", ImageEnhance.Color)):
        v = float(fx.get(key, 0) or 0)
        if v:
            canvas = enh(canvas.convert("RGB")).enhance(max(0.0, 1 + v / 100)).convert("RGBA")
    vig = float(fx.get("vignette", 0) or 0)
    if vig > 0:
        small = Image.new("L", (256, 256), 0)
        ImageDraw.Draw(small).ellipse([-8, -8, 264, 264], fill=255)
        mask = small.filter(ImageFilter.GaussianBlur(48)).resize((W, H), Image.BILINEAR)
        dark = ImageOps.invert(mask).point(lambda p: int(p * min(vig, 100) / 100))
        shade = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        shade.putalpha(dark)
        canvas.alpha_composite(shade)
    grain = float(fx.get("grain", 0) or 0)
    if grain > 0:
        noise = Image.effect_noise((W, H), 64).convert("RGBA")
        noise.putalpha(int(255 * min(grain, 100) / 100 * 0.35))
        canvas = Image.blend(canvas, Image.alpha_composite(canvas, noise), 1.0)
    bw = int(fx.get("border_width", 0) or 0)
    if bw > 0:
        ImageDraw.Draw(canvas).rectangle([bw // 2, bw // 2, W - 1 - bw // 2, H - 1 - bw // 2], outline=_rgba(fx.get("border_color", "#FFFFFF")), width=bw)
    return canvas


def render(design: Dict[str, Any], images: Dict[str, bytes], max_side: Optional[int] = None) -> bytes:
    """design = {"width","height","background","layers":[...],"effects":{...}}; images maps layer image refs to bytes.
    max_side renders a smaller copy (quick previews while editing)."""
    W, H = int(design["width"]), int(design["height"])
    canvas = Image.new("RGBA", (W, H), _rgba(design.get("background", "#0B0F17")))
    for layer in design.get("layers", []):
        if not layer.get("visible", True):
            continue
        sheet = _draw_layer(layer, W, H, images)
        if sheet is None:
            continue
        canvas.alpha_composite(_finish_layer(sheet, layer))
    canvas = _apply_effects(canvas, design.get("effects") or {})
    if max_side and max(W, H) > max_side:
        s = max_side / max(W, H)
        canvas = canvas.resize((max(1, int(W * s)), max(1, int(H * s))), Image.LANCZOS)
    out = io.BytesIO()
    canvas.convert("RGB").save(out, "PNG", optimize=not max_side)
    return out.getvalue()


def thumbnail_template(fmt: str, headline: str, sub: str, brand: Dict[str, Any], has_background: bool,
                       has_logo: bool) -> Dict[str, Any]:
    fmt = format_key(fmt)
    W, H = FORMATS[fmt]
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
