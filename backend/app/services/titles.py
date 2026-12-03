"""Video titles: drawn with the Design Studio text engine (every installed font and style, outline,
shadow, glow, background box, second line) into a tight transparent PNG, then placed and animated
by the video renderer.

Layout and animation maths match the editor preview (frontend/lib/titles.ts).
"""
from pathlib import Path
from typing import Any, Dict, List, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ANIMS_IN = ["none", "fade", "slide_up", "slide_down", "slide_left", "slide_right", "pop", "zoom_out", "typewriter"]
ANIMS_OUT = ["none", "fade", "slide_up", "slide_down", "slide_left", "slide_right", "pop", "zoom_out"]


def _rgba(c: str):
    from app.services.design import _rgba as rg
    return rg(c)


def _wrap(draw, text: str, font, max_w: float) -> List[str]:
    from app.services.design import _wrap as wr
    return [ln for ln in wr(draw, text, font, int(max_w))] if text else []


def layout(style: Any, text: str, W: int, H: int, dx: float = 0, dy: float = 0) -> Dict[str, Any]:
    """Where every line goes, in output pixels."""
    from app.services.design import _font
    s = style
    size = max(8, int(s.size * H / 1080))
    sub_size = max(6, int(size * (s.sub_scale or 0.5)))
    main_txt = (text or "").upper() if s.uppercase else (text or "")
    sub_txt = ((s.sub or "").upper() if s.uppercase else (s.sub or ""))
    f_main = _font(size, None, s.font, s.font_style)
    f_sub = _font(sub_size, None, s.font, s.sub_font_style or s.font_style)
    probe = ImageDraw.Draw(Image.new("L", (1, 1)))
    max_w = W * 0.88
    lines: List[Tuple[str, Any, int, str]] = [(ln, f_main, size, s.color) for ln in _wrap(probe, main_txt, f_main, max_w)]
    lines += [(ln, f_sub, sub_size, s.sub_color or s.color) for ln in _wrap(probe, sub_txt, f_sub, max_w)]
    widths = [probe.textlength(ln, font=f) for ln, f, _, _ in lines]
    heights = [int(sz * 1.18) for _, _, sz, _ in lines]
    bw = int(max(widths or [0]))
    bh = sum(heights)
    align = s.align or "center"
    bx = W * 0.06 if align == "left" else W * 0.94 - bw if align == "right" else (W - bw) / 2
    by = {"top": H * 0.08, "center": (H - bh) / 2, "bottom": H * 0.92 - bh,
          "lower_third": min(H * 0.72, H * 0.95 - bh)}[s.position]
    return {"lines": lines, "widths": widths, "heights": heights, "bw": bw, "bh": bh,
            "bx": bx + dx, "by": by + dy, "size": size, "align": align}


def draw(style: Any, text: str, W: int, H: int, dx: float = 0, dy: float = 0, reveal: int = -1) -> Tuple[Image.Image, int, int]:
    """(tight RGBA image, x, y). reveal = number of characters shown (typewriter), -1 = all."""
    L = layout(style, text, W, H, dx, dy)
    s = style
    size = L["size"]
    box_pad = int(size * 0.35) if s.box else 0
    fx_pad = int(size * 0.5)  # room for outline, shadow and glow
    pad = box_pad + fx_pad
    iw, ih = max(1, L["bw"] + 2 * pad), max(1, L["bh"] + 2 * pad)
    img = Image.new("RGBA", (iw, ih), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if s.box and L["lines"]:
        d.rounded_rectangle([fx_pad, fx_pad, iw - fx_pad, ih - fx_pad], radius=int(s.box_radius * H / 1080),
                            fill=_rgba(s.box_color))
    text_layer = Image.new("RGBA", (iw, ih), (0, 0, 0, 0))
    td = ImageDraw.Draw(text_layer)
    left = reveal if reveal >= 0 else 10 ** 9
    y = pad
    stroke = int(s.stroke * H / 1080) if s.stroke else 0
    for (ln, f, sz, col), w, h in zip(L["lines"], L["widths"], L["heights"]):
        shown = ln[:max(0, left)]
        left -= len(ln)
        x = pad if L["align"] == "left" else pad + L["bw"] - w if L["align"] == "right" else pad + (L["bw"] - w) / 2
        if shown:
            td.text((x, y), shown, font=f, fill=_rgba(col), stroke_width=stroke, stroke_fill=_rgba(s.stroke_color))
        y += h
    alpha = text_layer.getchannel("A")
    for on, colour, blur, off, boost in ((s.glow, s.glow_color, size * 0.18, (0, 0), 2.2), (s.shadow, "#000000", size * 0.07, (int(size * 0.04), int(size * 0.06)), 0.75)):
        if not on:
            continue
        a = alpha.filter(ImageFilter.GaussianBlur(max(1, blur))).point(lambda p, b=boost: min(255, int(p * b)))
        fx = Image.new("RGBA", (iw, ih), _rgba(colour)[:3] + (0,))
        fx.putalpha(ImageChops.offset(a, *off))
        img.alpha_composite(fx)
    img.alpha_composite(text_layer)
    return img, int(round(L["bx"] - pad)), int(round(L["by"] - pad))


def char_count(style: Any, text: str) -> int:
    return len((text or "")) + len(style.sub or "")


def _ease(u: float) -> float:
    u = min(1.0, max(0.0, u))
    return 1 - (1 - u) ** 3


def _scale_at(style: Any, lt: float, dur: float, a: float) -> float:
    k = 1.0
    if style.anim_in in ("pop", "zoom_out") and lt < a:
        e = _ease(lt / a)
        k *= 0.5 + 0.5 * e if style.anim_in == "pop" else 1.5 - 0.5 * e
    if style.anim_out in ("pop", "zoom_out") and dur - lt < a:
        e = _ease((dur - lt) / a)
        k *= 0.5 + 0.5 * e if style.anim_out == "pop" else 1.5 - 0.5 * e
    return k


def write_inputs(style: Any, text: str, W: int, H: int, dx: float, dy: float, duration: float, anim_d: float,
                 out_dir: Path, stem: str, fps: float = 25.0) -> Tuple[List[str], int, int, int, int]:
    """FFmpeg input args for a title and where it goes. A still image when nothing changes shape;
    otherwise a short frame sequence (typewriter, pop, zoom) on a fixed-size canvas."""
    dur = max(duration, 1e-3)
    a = max(0.05, min(anim_d, dur / 2))
    scaled = style.anim_in in ("pop", "zoom_out") or style.anim_out in ("pop", "zoom_out")
    typing = style.anim_in == "typewriter"
    full, x, y = draw(style, text, W, H, dx, dy)
    if not scaled and not typing:
        p = out_dir / f"{stem}.png"
        full.save(p)
        return ["-loop", "1", "-t", f"{dur:.6f}", "-i", str(p)], x, y, full.size[0], full.size[1]

    m = 1.5 if scaled else 1.0
    cw, ch = int(full.size[0] * m) + 2, int(full.size[1] * m) + 2
    ox, oy = x - (cw - full.size[0]) // 2, y - (ch - full.size[1]) // 2
    n_chars = char_count(style, text)
    # frame times: every frame during the in and out animations, one held frame in between
    step = 1.0 / fps
    times = [i * step for i in range(int(a / step) + 1)]
    out_from = dur - a
    if out_from > times[-1] + step / 2:
        times.append(max(times[-1] + step, a))  # held, unchanged frame
        times += [out_from + i * step for i in range(int(a / step) + 1) if out_from + i * step < dur - 1e-6]
    times = sorted(t for t in set(round(t, 6) for t in times) if t < dur)
    frames = [(t, i) for i, t in enumerate(times)]
    listing, cache = [], {}
    for i, (lt, _) in enumerate(frames):
        k = round(_scale_at(style, lt, dur, a), 3)
        reveal = min(n_chars, int(n_chars * lt / a) + (1 if lt > 0 else 0)) if typing and lt < a else -1
        if reveal >= n_chars:
            reveal = -1  # every letter showing: same as the finished title
        key = (k, reveal)
        if key not in cache:
            src = full if reveal < 0 else draw(style, text, W, H, dx, dy, reveal=reveal)[0]
            canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
            if k != 1:
                src = src.resize((max(1, int(src.size[0] * k)), max(1, int(src.size[1] * k))), Image.LANCZOS)
            canvas.alpha_composite(src, ((cw - src.size[0]) // 2, (ch - src.size[1]) // 2))
            p = out_dir / f"{stem}_{len(cache):04d}.png"
            canvas.save(p)
            cache[key] = p
        nxt = frames[i + 1][0] if i + 1 < len(frames) else dur
        listing.append(f"file '{cache[key].as_posix()}'\nduration {max(nxt - lt, 0.001):.6f}")
    listing.append(listing[-1].split("\n")[0])  # the concat demuxer needs the last file repeated
    lst = out_dir / f"{stem}.txt"
    lst.write_text("\n".join(listing) + "\n")
    return ["-f", "concat", "-safe", "0", "-t", f"{dur:.6f}", "-i", str(lst)], ox, oy, cw, ch


def anim_exprs(style: Any, start: float, end: float, W: int, H: int, x: int, y: int) -> Dict[str, str]:
    """FFmpeg expressions: overlay x/y (timeline t) and scale factor (title-local t)."""
    dur = max(end - start, 1e-3)
    a = max(0.05, min(style.anim_duration, dur / 2))
    lt = f"(t-{start:.6f})"
    pin = f"(1-pow(1-clip({lt}/{a:.4f},0,1),3))"
    pout = f"(1-pow(1-clip(({end:.6f}-t)/{a:.4f},0,1),3))"
    dxs, dys = W * 0.08, H * 0.08
    xs, ys = [str(x)], [str(y)]
    ai, ao = style.anim_in, style.anim_out
    moves = {"slide_up": (0, dys), "slide_down": (0, -dys), "slide_left": (dxs, 0), "slide_right": (-dxs, 0)}
    if ai in moves:
        mx, my = moves[ai]
        xs.append(f"{mx:.1f}*(1-{pin})"); ys.append(f"{my:.1f}*(1-{pin})")
    if ao in moves:  # keep travelling the same way on the way out
        mx, my = moves[ao]
        xs.append(f"{-mx:.1f}*(1-{pout})"); ys.append(f"{-my:.1f}*(1-{pout})")
    return {"x": "+".join(xs), "y": "+".join(ys), "a": f"{a:.4f}"}


def fades(style: Any, props: Any, dur: float, a: float) -> List[str]:
    """Alpha fades on the title stream (local time). Animations fade too, so they never pop on harshly."""
    out = []
    fin = a if style.anim_in not in ("none", "typewriter") else 0
    fout = a if style.anim_out != "none" else 0
    fin = max(fin, props.fade_in or 0)
    fout = max(fout, props.fade_out or 0)
    if fin > 0:
        out.append(f"fade=t=in:st=0:d={min(fin, dur / 2):.4f}:alpha=1")
    if fout > 0:
        out.append(f"fade=t=out:st={max(dur - min(fout, dur / 2), 0):.4f}:d={min(fout, dur / 2):.4f}:alpha=1")
    return out
