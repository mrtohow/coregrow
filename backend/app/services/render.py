"""Rendering: export planning (resolution honesty + estimates), FFmpeg command building,
execution with progress, and post-render quality checks.

Quality rules enforced here:
* Output resolution is compared with the *actual pixels* each visible clip contributes
  (after fit/fill and transform scale). If any clip would be enlarged, the export is an
  upscale: it is refused unless `allow_upscale` is set, and is then labelled "upscaled"
  in the plan, file name and container metadata. "Native 4K" is only claimed when no
  visible clip is enlarged.
* HD sources export at HD by default — nothing is forced up.
* Frame rate is the exact rational of the timeline (inherited from the source).
* A stream-copy path avoids recompression when the edit does not change the pictures.
"""
import os
import json
import math
import re
import shutil
import subprocess
from fractions import Fraction
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from app.config import get_settings
from app.services import color
from app.services.cgproj import VISUAL_KINDS, CgProj, ClipDoc, TrackDoc

PRESETS = {"3840x2160": 2160, "2560x1440": 1440, "1920x1080": 1080, "1280x720": 720}
ASPECTS = {"16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1), "4:5": (4, 5)}

# H.264 Mbps at 30 fps for 'very_high'; scaled by pixel count, fps and quality tier.
H264_BASE_MBPS_1080P30 = 20.0
QUALITY_FACTOR = {"high": 0.75, "very_high": 1.0, "master": 2.0}
PRORES_HQ_MBPS_1080P30 = 220.0
PRORES_FACTOR = {"proxy": 0.21, "lt": 0.47, "standard": 0.67, "hq": 1.0, "4444": 1.5}


class PlanError(ValueError):
    pass


def _even(n: float) -> int:
    n = int(round(n))
    return n if n % 2 == 0 else n + 1


def output_size(doc: CgProj) -> Tuple[int, int]:
    e = doc.export
    if e.resolution == "custom":
        if not (e.width and e.height):
            raise PlanError("Custom resolution needs width and height")
        return _even(e.width), _even(e.height)
    if e.resolution == "source":
        return doc.timeline.width, doc.timeline.height
    short = PRESETS[e.resolution]
    aw, ah = ASPECTS.get(e.aspect, (16, 9)) if e.aspect != "custom" else (doc.timeline.width, doc.timeline.height)
    if aw >= ah:
        return _even(short * aw / ah), short
    return short, _even(short * ah / aw)


def visual_tracks(doc: CgProj) -> List[TrackDoc]:
    """Visible picture tracks (video + graphics). Solo on any visual track isolates soloed ones."""
    vis = [t for t in doc.tracks if t.kind in VISUAL_KINDS and t.visible]
    solo = [t for t in vis if t.solo]
    return solo or vis


def audio_tracks(doc: CgProj) -> List[TrackDoc]:
    aud = [t for t in doc.tracks if t.kind == "audio" and not t.muted and not t.hidden]
    solo = [t for t in aud if t.solo]
    return solo or aud


def rendered_tracks(doc: CgProj) -> List[TrackDoc]:
    """All tracks that contribute to the picture, bottom to top, in document order."""
    vis = {t.id for t in visual_tracks(doc)}
    return [t for t in doc.tracks if t.id in vis or (t.kind in ("text", "adjustment") and t.visible)]


def clip_scale(clip: ClipDoc, src_w: int, src_h: int, out_w: int, out_h: int) -> float:
    """How much the clip's source pixels are enlarged (>1) or reduced (<1) in the output."""
    t = clip.props.transform
    if t.fit in ("fill", "stretch"):  # stretch enlarges each axis separately; report the larger one
        s = max(out_w / src_w, out_h / src_h)
    else:
        s = min(out_w / src_w, out_h / src_h)
    return s * max_scale(clip)


def max_scale(clip: ClipDoc) -> float:
    """The largest size the clip reaches (its scale, or its biggest scale keyframe)."""
    ks = clip.props.keyframes.get("scale") or []
    return max([clip.props.transform.scale] + [k.v for k in ks if k.v > 0]) if ks else clip.props.transform.scale


def bitrate_mbps(codec: str, w: int, h: int, fps: float, quality: str, prores_profile: str = "hq") -> float:
    px = (w * h) / (1920 * 1080)
    fps_f = max(fps / 30.0, 0.8) ** 0.75 if codec != "prores" else fps / 30.0
    if codec == "prores":
        return PRORES_HQ_MBPS_1080P30 * PRORES_FACTOR[prores_profile] * px * fps_f
    base = H264_BASE_MBPS_1080P30 * (px ** 0.85) * fps_f * QUALITY_FACTOR[quality]
    return round(base * (0.65 if codec == "hevc" else 1.0), 1)


def plan_export(doc: CgProj) -> Dict[str, Any]:
    e = doc.export
    out_w, out_h = output_size(doc)
    fps = e.fps or doc.timeline.fps
    fps_f = float(Fraction(fps))
    duration = doc.duration()
    if duration <= 0:
        raise PlanError("Timeline is empty")

    per_clip = []
    max_scale = 0.0
    src_max = (0, 0)
    worst_src = None
    for t in visual_tracks(doc):
        for c in t.clips:
            m = doc.media.get(c.media_id or "", {})
            w, h = m.get("width"), m.get("height")
            if not (w and h):
                continue
            s = clip_scale(c, w, h, out_w, out_h)
            if s > max_scale:
                max_scale, worst_src = s, (w, h)
            if w * h > src_max[0] * src_max[1]:
                src_max = (w, h)
            per_clip.append({"clip_id": c.id, "media": m.get("filename"), "source": f"{w}x{h}",
                             "scale": round(s, 3), "upscaled": s > 1.001})
            src_fps = m.get("fps")
            if src_fps and abs(float(Fraction(src_fps)) - fps_f) > 0.01:
                per_clip[-1]["frame_rate_conversion"] = f"{src_fps} -> {fps}"
            if c.ramped:
                per_clip[-1]["speed"] = "ramp"
            elif c.props.speed != 1:
                per_clip[-1]["speed"] = c.props.speed

    upscaled = max_scale > 1.001
    if upscaled and not e.allow_upscale:
        native = suggest_native(doc)
        raise PlanError(
            f"Export {out_w}x{out_h} would enlarge source footage by up to {max_scale:.2f}x. "
            f"Highest native resolution for this edit is {native}. Choose it, or tick "
            f"'Allow upscaling' to export a clearly labelled upscaled file.")

    vbr = e.bitrate_mbps or bitrate_mbps(e.codec, out_w, out_h, fps_f, e.quality, e.prores_profile)
    abr = (48000 * 24 * 2 / 1e6) if (e.audio_codec == "pcm" or e.codec == "prores") else e.audio_bitrate_kbps / 1000
    size = (vbr + abr) * 1e6 / 8 * duration
    label_res = f"{out_w}x{out_h}"
    is_uhd = (out_w, out_h) in ((3840, 2160), (2160, 3840))
    if upscaled:
        label = f"{label_res} UPSCALED (lowest-resolution source {worst_src[0]}x{worst_src[1]}, enlarged {max_scale:.2f}x)"
    elif is_uhd:
        label = f"{label_res} native 4K UHD"
    else:
        label = f"{label_res} native"

    passthrough = can_passthrough(doc, out_w, out_h, fps)
    return {
        "width": out_w, "height": out_h, "fps": fps, "duration_s": round(duration, 3),
        "codec": e.codec, "video_mbps": round(vbr, 1), "audio_kbps": round(abr * 1000),
        "estimated_size_bytes": int(size), "upscaled": upscaled, "max_scale": round(max_scale, 3),
        "largest_source": f"{src_max[0]}x{src_max[1]}" if src_max[0] else None,
        "native_4k": is_uhd and not upscaled, "label": label, "clips": per_clip,
        "passthrough": passthrough,
        "quality_estimate": _quality_text(e.codec, vbr, out_w, out_h, fps_f, upscaled),
    }


def suggest_native(doc: CgProj) -> str:
    original = doc.export.resolution
    try:
        for res in ["3840x2160", "2560x1440", "1920x1080", "1280x720"]:
            doc.export.resolution = res
            w, h = output_size(doc)
            ok = True
            for t in visual_tracks(doc):
                for c in t.clips:
                    m = doc.media.get(c.media_id or "", {})
                    if m.get("width") and clip_scale(c, m["width"], m["height"], w, h) > 1.001:
                        ok = False
            if ok:
                return f"{w}x{h}"
        return "below 1280x720"
    finally:
        doc.export.resolution = original


def _quality_text(codec: str, mbps: float, w: int, h: int, fps: float, upscaled: bool) -> str:
    bpp = mbps * 1e6 / (w * h * fps)
    if codec == "prores":
        q = "Mastering quality (intra-frame, edit-friendly, large files)"
    elif bpp > 0.12:
        q = "Visually lossless for most content"
    elif bpp > 0.07:
        q = "Very high — suitable for YouTube / client delivery"
    else:
        q = "Good — social media delivery quality"
    if upscaled:
        q += "; detail is limited by the lower-resolution source"
    return q


def can_passthrough(doc: CgProj, w: int, h: int, fps: str) -> bool:
    """True when the edit is a single untouched clip, so the original stream can be copied."""
    vids = [c for t in visual_tracks(doc) for c in t.clips]
    others = [c for t in doc.tracks if t.kind in ("text", "adjustment") and t.visible for c in t.clips]
    auds = [(t, c) for t in audio_tracks(doc) for c in t.clips]
    if len(vids) != 1 or others or doc.captions or len(auds) > 1:
        return False
    c = vids[0]
    m = doc.media.get(c.media_id or "", {})
    p = c.props
    untouched = (p.opacity == 1 and not p.fade_in and not p.fade_out and not c.effects and not p.keyframes
                 and p.speed == 1 and not p.ramp and p.mask is None and not p.freeze and not p.reverse and not p.transform.rotation
                 and doc.export.loudness == "off"
                 and p.transform.scale == 1 and p.transform.x == 0 and p.transform.y == 0
                 and p.grade.model_dump(exclude={"input_profile"}) == color_grade_zero()
                 and m.get("color_profile") not in color.LOG_PROFILES)
    same = (m.get("width"), m.get("height")) == (w, h) and m.get("fps") == fps and c.start == 0
    full = c.in_point == 0 and m.get("duration_s") and abs(c.out_point - m["duration_s"]) < 0.05
    ap = auds[0][1].props if auds else None
    audio_ok = not auds or (auds[0][1].media_id == c.media_id and auds[0][1].in_point == 0 and auds[0][1].start == 0
                            and ap.volume == 1 and not ap.keyframes and ap.speed == 1 and not ap.ramp and ap.gain_db == 0
                            and ap.noise_reduction == 0 and ap.eq.model_dump() == {"low": 0, "mid": 0, "high": 0}
                            and abs(auds[0][1].out_point - c.out_point) < 0.05
                            and not auds[0][1].props.fade_in and not auds[0][1].props.fade_out and auds[0][0].volume == 1)
    codec_ok = doc.export.codec == {"h264": "h264", "hevc": "hevc"}.get(str(m.get("video_codec") or ""), "x")
    return bool(untouched and same and full and audio_ok and codec_ok)


def color_grade_zero() -> Dict[str, Any]:
    from app.services.cgproj import Grade
    return Grade().model_dump(exclude={"input_profile"})


# --------------------------------------------------------------------------- filter graph
def _esc(path: str) -> str:
    """Escape a path for use inside an FFmpeg filter argument."""
    from app.services.ffesc import filter_path
    return filter_path(path)


def _kf_expr(kfs: List[Dict[str, float]], var: str = "t", default: float = 0.0) -> str:
    """Piecewise-linear keyframe interpolation as an FFmpeg expression."""
    pts = sorted(((k["t"], k["v"]) for k in kfs), key=lambda p: p[0])
    if not pts:
        return str(default)
    expr = f"{pts[-1][1]}"
    for (t0, v0), (t1, v1) in reversed(list(zip(pts, pts[1:]))):
        seg = f"({v0}+({v1}-{v0})*({var}-{t0})/{max(t1 - t0, 1e-6)})"
        expr = f"if(lt({var},{t1}),{seg},{expr})"
    return f"if(lt({var},{pts[0][0]}),{pts[0][1]},{expr})"


# ---- transitions: where the incoming clip enters from and the outgoing one leaves to (multiples of the frame)
_DIRS = {"left": (1, 0), "right": (-1, 0), "up": (0, 1), "down": (0, -1)}


def _tr_kind(tr) -> Tuple[str, str]:
    kind, _, d = tr.type.partition("_")
    return kind, d


def _smooth(u: str) -> str:
    return f"(3*pow(clip({u},0,1),2)-2*pow(clip({u},0,1),3))"


def _ease_out(u: str) -> str:
    return f"(1-pow(1-clip({u},0,1),3))"


def transition_motion(tr_in, tr_out, start: float, end: float, W: int, H: int) -> Tuple[List[str], List[str]]:
    """Extra overlay x/y terms (timeline time t) for slides, pushes and whips."""
    xs: List[str] = []
    ys: List[str] = []
    if tr_in is not None:
        kind, d = _tr_kind(tr_in)
        if kind in ("slide", "push", "whip") and d in _DIRS:
            u = f"(t-{start:.6f})/{tr_in.duration:.4f}"
            e = _ease_out(u) if kind == "slide" else _smooth(u)
            dx, dy = _DIRS[d]
            if dx:
                xs.append(f"{dx * W}*(1-{e})")
            if dy:
                ys.append(f"{dy * H}*(1-{e})")
    if tr_out is not None:
        kind, d = _tr_kind(tr_out)
        if kind in ("push", "whip") and d in _DIRS:
            u = f"(t-{end - tr_out.duration:.6f})/{tr_out.duration:.4f}"
            e = _smooth(u)
            dx, dy = _DIRS[d]
            if dx:
                xs.append(f"{-dx * W}*{e}")
            if dy:
                ys.append(f"{-dy * H}*{e}")
    return xs, ys


def transition_reveal(tr_in) -> Optional[str]:
    """Alpha expression (geq, local time T) for wipes and the circle; None for other transitions."""
    if tr_in is None:
        return None
    kind, d = _tr_kind(tr_in)
    p = f"clip(T/{tr_in.duration:.4f},0,1)"
    cond = {"wipe_left": f"gte(X,W*(1-{p}))", "wipe_right": f"lte(X,W*{p})", "wipe_up": f"gte(Y,H*(1-{p}))",
            "wipe_down": f"lte(Y,H*{p})", "circle_open": f"lte(hypot(X-W/2,Y-H/2),{p}*hypot(W,H)/2)"}.get(tr_in.type)
    if not cond:
        return None
    return (f"geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='if({cond},alpha(X,Y),0)'"
            f":enable='lt(t,{tr_in.duration:.4f})'")


def _opacity_cmds(kfs: List[Dict[str, float]], label: str, fps: float, path: Path) -> str:
    """Opacity keyframes as timed commands to colorchannelmixer (its alpha cannot take an expression)."""
    pts = sorted(((k["t"], min(1.0, max(0.0, k["v"]))) for k in kfs), key=lambda p: p[0])
    lines = [f"0.0 {label} aa {pts[0][1]:.4f};"]
    step = 1.0 / max(fps, 1.0)
    for (t0, v0), (t1, v1) in zip(pts, pts[1:]):
        n = max(1, int((t1 - t0) / step))
        for i in range(n + 1):
            tt = t0 + (t1 - t0) * i / n
            lines.append(f"{tt:.4f} {label} aa {v0 + (v1 - v0) * i / n:.4f};")
    path.write_text("\n".join(lines) + "\n")
    return str(path)


def _effect_filter(e, work_dir: str, lut_paths: Dict[str, str]) -> Optional[str]:
    p = e.params or {}
    if e.type == "chroma_key":
        col = str(p.get("color") or "#00B140").lstrip("#")[:6]
        sim = min(0.6, max(0.01, float(p.get("similarity", 0.15))))
        blend = min(0.5, max(0.0, float(p.get("blend", 0.05))))
        return f"format=yuva444p,chromakey=color=0x{col}:similarity={sim:.3f}:blend={blend:.3f}"
    if e.type == "blur":
        return f"gblur=sigma={float(p.get('amount', 4))}"
    if e.type == "sharpen":
        return f"unsharp=5:5:{float(p.get('amount', 0.8))}"
    if e.type == "vignette":
        return f"vignette=angle={float(p.get('angle', 0.5))}"
    if e.type == "denoise":
        s = float(p.get("strength", 3))
        return f"hqdn3d={s}:{s * 0.75}:{s * 1.5}:{s * 1.1}"
    if e.type == "stabilise":
        return "deshake=edge=mirror"
    if e.type == "grain":
        return f"noise=alls={int(p.get('amount', 8))}:allf=t"
    if e.type == "black_white":
        return "hue=s=0"
    if e.type == "lut" and p.get("lut_id") in lut_paths:
        return f"lut3d=file='{_esc(lut_paths[p['lut_id']])}':interp=tetrahedral"
    return None


_WIN_FONTS = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
_MAC_FONTS = "/System/Library/Fonts/Supplemental"
# bold faces of the title fonts the editor offers (lib/cgproj.ts FONTS), on macOS, Windows and Linux
FONT_FILES: Dict[str, List[str]] = {
    "Inter": ["/usr/share/fonts/truetype/inter/Inter-SemiBold.ttf", "/usr/share/fonts/opentype/inter/Inter-SemiBold.otf"],
    "Arial": [f"{_MAC_FONTS}/Arial Bold.ttf", "/Library/Fonts/Arial Bold.ttf", os.path.join(_WIN_FONTS, "arialbd.ttf")],
    "Arial Black": [f"{_MAC_FONTS}/Arial Black.ttf", os.path.join(_WIN_FONTS, "ariblk.ttf")],
    "Helvetica": ["/System/Library/Fonts/Helvetica.ttc", os.path.join(_WIN_FONTS, "arialbd.ttf")],
    "Verdana": [f"{_MAC_FONTS}/Verdana Bold.ttf", os.path.join(_WIN_FONTS, "verdanab.ttf")],
    "Trebuchet MS": [f"{_MAC_FONTS}/Trebuchet MS Bold.ttf", os.path.join(_WIN_FONTS, "trebucbd.ttf")],
    "Georgia": [f"{_MAC_FONTS}/Georgia Bold.ttf", os.path.join(_WIN_FONTS, "georgiab.ttf")],
    "Times New Roman": [f"{_MAC_FONTS}/Times New Roman Bold.ttf", os.path.join(_WIN_FONTS, "timesbd.ttf")],
    "Courier New": [f"{_MAC_FONTS}/Courier New Bold.ttf", os.path.join(_WIN_FONTS, "courbd.ttf")],
    "Impact": [f"{_MAC_FONTS}/Impact.ttf", os.path.join(_WIN_FONTS, "impact.ttf")],
}
_FALLBACK_FONTS = [
    "/usr/share/fonts/truetype/inter/Inter-SemiBold.ttf", "/usr/share/fonts/opentype/inter/Inter-SemiBold.otf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", f"{_MAC_FONTS}/Arial Bold.ttf",
    "/System/Library/Fonts/Helvetica.ttc", "/Library/Fonts/Arial.ttf",
    os.path.join(_WIN_FONTS, "segoeuib.ttf"), os.path.join(_WIN_FONTS, "arialbd.ttf"),
]


def _font_arg(name: str = "Inter") -> str:
    """drawtext font option for a title font; falls back to a plain bold sans when that font isn't installed."""
    for f in [*FONT_FILES.get(name, []), *_FALLBACK_FONTS]:
        if Path(f).exists():
            return f"fontfile='{_esc(f)}'"
    return "font='Sans'"


def _ass_col(h: str, alpha: int = 0) -> str:
    h = h.lstrip("#")
    return f"&H{alpha:02X}{h[4:6]}{h[2:4]}{h[0:2]}".upper()


def _ass_time(t: float) -> str:
    cs = max(0, int(round(t * 100)))
    return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"


def _ass_text(t: str) -> str:
    return t.replace("\\", "\\\\").replace("{", "(").replace("}", ")").replace("\n", "\\N")


def captions_ass(doc: CgProj, W: int, H: int) -> Tuple[str, Optional[str]]:
    """Captions as an ASS subtitle script in the chosen style (word-by-word presets use each caption's word timings).
    Returns (script, folder holding the font file or None)."""
    from app.services import fonts as fonts_svc
    st = doc.caption_style
    S = min(W, H) / 1080
    size = round(st.size * S)
    align = {"bottom": 2, "center": 5, "top": 8}[st.position]
    mv = round(H * (0.12 if st.position == "bottom" else 0.1))
    box = st.preset == "box"
    karaoke = st.preset == "karaoke"
    primary = st.highlight if karaoke else st.color
    secondary = st.color if karaoke else st.highlight
    style = (f"Style: Cap,{st.font},{size},{_ass_col(primary)},{_ass_col(secondary)},{_ass_col(st.outline)},"
             f"{_ass_col(st.box_color, 0x40) if box else _ass_col('#000000', 0x80)},-1,0,0,0,100,100,0,0,"
             f"{3 if box else 1},{max(1, round((10 if box else 3.5) * S))},{0 if box else round(1.5 * S)},{align},"
             f"{round(60 * S)},{round(60 * S)},{mv},1")
    head = ("[Script Info]\nScriptType: v4.00+\nWrapStyle: 0\nScaledBorderAndShadow: yes\n"
            f"PlayResX: {W}\nPlayResY: {H}\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
            "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            f"{style}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
    up = (lambda x: x.upper()) if st.uppercase else (lambda x: x)
    hi = _ass_col(st.highlight)
    ev = []

    def line(a: float, b: float, text: str):
        if b - a > 0.01:
            ev.append(f"Dialogue: 0,{_ass_time(a)},{_ass_time(b)},Cap,,0,0,0,,{text}")

    for c in doc.captions:
        words = [w for w in c.words if w.e > w.s]
        if st.preset == "classic" or not words:
            line(c.start, c.end, _ass_text(up(c.text)))
        elif st.preset == "word":  # one word at a time, popping in
            for i, w in enumerate(words):
                b = words[i + 1].s if i + 1 < len(words) else max(w.e, c.end)
                line(w.s, b, "{\\fscx70\\fscy70\\t(0,90,\\fscx100\\fscy100)}" + _ass_text(up(w.w)))
        elif karaoke:  # words fill with colour as they are spoken
            parts, t = [], c.start
            for w in words:
                if w.s > t:
                    parts.append(f"{{\\k{round((w.s - t) * 100)}}}")
                parts.append(f"{{\\kf{max(1, round((w.e - max(w.s, t)) * 100))}}}{_ass_text(up(w.w))} ")
                t = max(t, w.e)
            line(c.start, c.end, "".join(parts).rstrip())
        else:  # highlight / box: the whole line, the word being spoken in the highlight colour
            for i, w in enumerate(words):
                a = c.start if i == 0 else w.s
                b = words[i + 1].s if i + 1 < len(words) else c.end
                grow = "" if box else "\\fscx108\\fscy108"
                txt = " ".join((f"{{\\c{hi}{grow}}}{_ass_text(up(x.w))}{{\\r}}" if j == i else _ass_text(up(x.w)))
                               for j, x in enumerate(words))
                line(a, b, txt)
    found = fonts_svc.resolve(st.font)
    return head + "\n".join(ev) + "\n", (str(Path(found[0]).parent) if found else None)


def _hex_to_ffcolor(h: str) -> str:
    h = h.lstrip("#")
    if len(h) == 8:
        return f"0x{h[:6]}@{int(h[6:], 16) / 255:.2f}"
    return f"0x{h[:6]}"


def _atempo(speed: float) -> List[str]:
    """atempo accepts 0.5..2 per instance; chain instances for larger changes (pitch preserved)."""
    out, s = [], speed
    while s > 2.0:
        out.append("atempo=2.0")
        s /= 2.0
    while s < 0.5:
        out.append("atempo=0.5")
        s /= 0.5
    if abs(s - 1) > 1e-6:
        out.append(f"atempo={s:.6f}")
    return out


def ramp_setpts(c: ClipDoc) -> str:
    """setpts for a speed ramp: source time -> timeline time, one linear piece per constant-speed step."""
    steps = c.ramp_steps()
    S = "(T-STARTT)"
    expr, o = None, 0.0
    pieces = []
    for a, b, v in steps:
        pieces.append((a, b, v, o))
        o += (b - a) / v
    a, b, v, o = pieces[-1]
    expr = f"{o:.6f}+({S}-{a:.6f})/{v:.6f}"
    for a, b, v, o in reversed(pieces[:-1]):
        expr = f"if(lt({S},{b:.6f}),{o:.6f}+({S}-{a:.6f})/{v:.6f},{expr})"
    return f"setpts='({expr})/TB'"


def ramp_audio(c: ClipDoc, src: str, label: str) -> List[str]:
    """Speed-ramped audio: split into the ramp's steps, time-stretch each (pitch kept) and join them again."""
    steps = c.ramp_steps()
    n = len(steps)
    lines = [f"{src}asplit={n}" + "".join(f"[{label}s{i}]" for i in range(n))]
    for i, (a, b, v) in enumerate(steps):
        lines.append(",".join([f"[{label}s{i}]atrim={a:.6f}:{b:.6f}", "asetpts=PTS-STARTPTS"] + _atempo(v)) + f"[{label}r{i}]")
    lines.append("".join(f"[{label}r{i}]" for i in range(n)) + f"concat=n={n}:v=0:a=1[{label}]")
    return lines


def make_mask(mask, w: int, h: int, path: str) -> str:
    """Feathered rectangle/ellipse alpha matte at the clip's rendered size (white = visible)."""
    from PIL import Image, ImageDraw, ImageFilter
    img = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(img)
    cx, cy, mw, mh = mask.x * w, mask.y * h, mask.w * w, mask.h * h
    box = [cx - mw / 2, cy - mh / 2, cx + mw / 2, cy + mh / 2]
    (d.ellipse if mask.shape == "ellipse" else d.rectangle)(box, fill=255)
    if mask.feather > 0:
        img = img.filter(ImageFilter.GaussianBlur(radius=max(mask.feather * min(w, h) / 2, 0.5)))
    if mask.invert:
        img = Image.eval(img, lambda v: 255 - v)
    img.save(path)
    return path


LOUDNESS_TARGETS = {"youtube": -14, "podcast": -16, "broadcast": -23}


def _loudness(target: str) -> str:
    """Even out the whole mix to a platform's loudness (LUFS) with a -1 dB true-peak ceiling."""
    if target not in LOUDNESS_TARGETS:
        return ""
    return f",loudnorm=I={LOUDNESS_TARGETS[target]}:TP=-1:LRA=11,aresample=48000"


def audio_filters(c: ClipDoc, track_volume: float) -> List[str]:
    """Per-clip audio chain (timeline-relative time after atempo)."""
    p = c.props
    chain = (["areverse"] if p.reverse else []) + ([] if c.ramped else _atempo(p.speed))
    if p.noise_reduction > 0:
        chain.append(f"afftdn=nr={6 + p.noise_reduction * 0.3:.1f}:nf=-50:tn=1")
    if p.eq.low:
        chain.append(f"bass=g={p.eq.low}:f=100:w=0.7")
    if p.eq.mid:
        chain.append(f"equalizer=f=1000:t=q:w=1:g={p.eq.mid}")
    if p.eq.high:
        chain.append(f"treble=g={p.eq.high}:f=8000:w=0.7")
    gain = 10 ** (p.gain_db / 20)
    kv = p.keyframes.get("volume")
    if kv:
        chain.append(f"volume=eval=frame:volume='{track_volume * gain:.5f}*{_kf_expr([k.model_dump() for k in kv], 't', 1)}'")
    else:
        vol = p.volume * track_volume * gain
        if abs(vol - 1) > 1e-6:
            chain.append(f"volume={vol:.5f}")
    if p.fade_in:
        chain.append(f"afade=t=in:st=0:d={p.fade_in:.4f}")
    if p.fade_out:
        chain.append(f"afade=t=out:st={max(c.duration - p.fade_out, 0):.4f}:d={p.fade_out:.4f}")
    return chain


def colour_chain(g, profile: str, work_dir: str, lut_paths: Dict[str, str],
                 lut_inputs: Optional[Dict[str, str]] = None) -> List[str]:
    """Source -> graded picture for one clip, used by the export and by the exact frame preview.

    A LUT declares the input it expects. If it expects the clip's log profile (a camera LUT such as
    S-Log3 -> Rec.709), it *replaces* Coregrow's built-in log transform instead of being stacked on top of it.
    Otherwise (a creative look made for Rec.709) it is applied after the transform."""
    lut_inputs = lut_inputs or {}
    lut = lut_paths.get(g.lut_id) if g.lut_id else None
    log_lut = bool(lut and profile in color.LOG_PROFILES and lut_inputs.get(g.lut_id) == profile)
    chain: List[str] = []
    if log_lut:
        chain += ["format=gbrpf32le", f"lut3d=file='{_esc(lut)}':interp=tetrahedral"]
        if g.exposure or g.temperature or g.tint:
            gain = 2 ** g.exposure
            wb = color.kelvin_to_gains(g.temperature, g.tint)
            chain.append(f"colorchannelmixer=rr={gain * wb[0]:.4f}:gg={gain * wb[1]:.4f}:bb={gain * wb[2]:.4f}")
    else:
        if profile in color.LOG_PROFILES:
            cube = color.cached_cube(work_dir, profile, g.exposure, g.temperature, g.tint)
            chain += ["scale=in_color_matrix=bt709:in_range=tv:out_range=pc", "format=gbrpf32le",
                      f"lut3d=file='{_esc(cube)}':interp=tetrahedral"]
        elif g.exposure or g.temperature or g.tint:
            gain = 2 ** g.exposure
            wb = color.kelvin_to_gains(g.temperature, g.tint)
            chain += ["format=gbrpf32le",
                      f"colorchannelmixer=rr={gain * wb[0]:.4f}:gg={gain * wb[1]:.4f}:bb={gain * wb[2]:.4f}"]
        if lut:
            chain.append(f"lut3d=file='{_esc(lut)}':interp=tetrahedral")
    return chain + color.grade_filters(g.model_dump())


def _adjustment_filters(c: ClipDoc, work_dir: str, lut_paths: Dict[str, str]) -> List[str]:
    """Filters an adjustment-layer clip applies to everything below it (time-limited by `enable`)."""
    g = c.props.grade
    out = []
    if g.exposure or g.temperature or g.tint:
        gain = 2 ** g.exposure
        wb = color.kelvin_to_gains(g.temperature, g.tint)
        out.append(f"colorchannelmixer=rr={gain * wb[0]:.4f}:gg={gain * wb[1]:.4f}:bb={gain * wb[2]:.4f}")
    if g.lut_id and g.lut_id in lut_paths:
        out.append(f"lut3d=file='{_esc(lut_paths[g.lut_id])}':interp=tetrahedral")
    out += color.grade_filters(g.model_dump())
    for eff in c.effects:
        if eff.enabled and eff.type != "stabilise":  # deshake has no timeline support
            f = _effect_filter(eff, work_dir, lut_paths)
            if f:
                out.append(f)
    return out


def build_command(doc: CgProj, media_paths: Dict[str, str], plan: Dict[str, Any], out_path: str, work_dir: str,
                  lut_paths: Optional[Dict[str, str]] = None, encoder: Optional[str] = None,
                  hwaccel: Optional[str] = None, threads: int = 0,
                  lut_inputs: Optional[Dict[str, str]] = None) -> List[str]:
    s = get_settings()
    lut_paths = lut_paths or {}
    W, H, fps = plan["width"], plan["height"], plan["fps"]
    D = plan["duration_s"]
    e = doc.export
    args: List[str] = [s.ffmpeg_path, "-hide_banner", "-y", "-nostdin"]

    if plan.get("passthrough"):
        v = next(c for t in visual_tracks(doc) for c in t.clips)
        args += ["-i", media_paths[v.media_id], "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
                 "-map_metadata", "0", "-movflags", "+faststart",
                 "-metadata", f"comment=Coregrow render: {plan['label']} (stream copy, no recompression)",
                 "-progress", "pipe:1", out_path]
        return args

    inputs: List[List[str]] = []
    filters: List[str] = []
    upscale_flags = "lanczos+accurate_rnd+full_chroma_int"

    def add_input(path: str, clip: ClipDoc, is_image: bool) -> int:
        if is_image:
            inputs.append(["-loop", "1", "-framerate", fps, "-t", f"{clip.duration:.6f}", "-i", path])
        else:
            hw = ["-hwaccel", hwaccel] if hwaccel else []
            inputs.append([*hw, "-ss", f"{clip.in_point:.6f}", "-t", f"{clip.source_duration:.6f}", "-i", path])
        return len(inputs) - 1

    filters.append(f"color=c=black:s={W}x{H}:r={fps}:d={D:.6f},format=yuv444p10le[base0]")
    cur = "base0"
    n = 0
    tdir = Path(work_dir) / "text"
    tdir.mkdir(parents=True, exist_ok=True)
    mdir = Path(work_dir) / "masks"

    def transitions_for(track: TrackDoc):
        tin, tout = {}, {}
        for tr in track.transitions:
            tin[tr.to_clip] = tr
            tout[tr.from_clip] = tr
        return tin, tout

    # ---- picture: every rendered track, bottom (index 0) to top, in document order
    for track in rendered_tracks(doc):
        if track.kind == "adjustment":
            for c in sorted(track.clips, key=lambda c: c.start):
                adj = _adjustment_filters(c, work_dir, lut_paths)
                if not adj:
                    continue
                en = f":enable='between(t,{c.start:.6f},{c.end:.6f})'"
                nxt = f"base{n + 1}"
                filters.append(f"[{cur}]" + ",".join(f + en for f in adj) + f",format=yuv444p10le[{nxt}]")
                cur = nxt
                n += 1
            continue

        if track.kind == "text":
            from app.services import titles as titles_svc
            for c in track.clips:
                if not (c.props.text or c.props.style.sub):
                    continue
                st = c.props.style
                dur = c.end - c.start
                args_in, tx, ty, tw, th = titles_svc.write_inputs(
                    st, c.props.text or "", W, H, c.props.transform.x, c.props.transform.y, dur, st.anim_duration, tdir, f"t{n}_{c.id[:8]}",
                    fps=float(Fraction(fps)))
                inputs.append(args_in)
                idx = len(inputs) - 1
                ex = titles_svc.anim_exprs(st, c.start, c.end, W, H, tx, ty)
                chain = [f"[{idx}:v:0]fps={fps}", "format=rgba", "setpts=PTS-STARTPTS"]
                chain += titles_svc.fades(st, c.props, dur, float(ex["a"]))
                if c.props.opacity < 1:
                    chain.append(f"colorchannelmixer=aa={c.props.opacity:.4f}")
                chain += ["format=yuva444p10le", f"setpts=PTS+{c.start:.6f}/TB"]
                filters.append(",".join(chain) + f"[t{n}]")
                nxt = f"base{n + 1}"
                filters.append(
                    f"[{cur}][t{n}]overlay=x='{ex['x']}':y='{ex['y']}':eof_action=pass:eval=frame:format=yuv444p10"
                    f":enable='between(t,{c.start:.4f},{c.end:.4f})'[{nxt}]")
                cur = nxt
                n += 1
            continue

        # video / graphics
        tin, tout = transitions_for(track)
        for c in sorted(track.clips, key=lambda c: c.start):
            m = doc.media[c.media_id]
            is_image = m.get("kind") == "image"
            idx = add_input(media_paths[c.media_id], c, is_image)
            speed = 1.0 if is_image else c.props.speed
            freeze = c.props.freeze and not is_image
            if freeze:  # hold the first frame for the clip's length
                nf = max(1, int(round(c.duration * float(Fraction(fps)))) + 1)
                chain = [f"[{idx}:v:0]trim=end_frame=1", "setpts=PTS-STARTPTS", f"loop=loop={nf}:size=1:start=0",
                         f"setpts=N/({fps})/TB", f"fps={fps}"]
            elif c.ramped and not is_image:
                chain = [f"[{idx}:v:0]"] + (["reverse"] if c.props.reverse else []) + ["setpts=PTS-STARTPTS", ramp_setpts(c), f"fps={fps}"]
                chain = [chain[0] + ",".join(chain[1:])]
            elif c.props.reverse and not is_image:
                chain = [f"[{idx}:v:0]reverse", f"setpts=(PTS-STARTPTS)/{speed:.6f}", f"fps={fps}"]
            else:
                chain = [f"[{idx}:v:0]setpts=(PTS-STARTPTS)/{speed:.6f}", f"fps={fps}"]
            profile = c.props.grade.input_profile or m.get("color_profile") or "unknown"
            chain += colour_chain(c.props.grade, profile, work_dir, lut_paths, lut_inputs)
            for eff in c.effects:
                if eff.enabled:
                    f = _effect_filter(eff, work_dir, lut_paths)
                    if f:
                        chain.append(f)
            t = c.props.transform
            sw, sh = m["width"], m["height"]
            sc = clip_scale(c, sw, sh, W, H)
            tw, th = (_even(W * max_scale(c)), _even(H * max_scale(c))) if t.fit == "stretch" else (_even(sw * sc), _even(sh * sc))
            chain.append(f"scale={tw}:{th}:flags={upscale_flags if sc > 1 else 'lanczos'}")
            chain.append("format=yuva444p10le")
            if c.props.mask is not None:
                mdir.mkdir(parents=True, exist_ok=True)
                mpath = make_mask(c.props.mask, tw, th, str(mdir / f"{c.id}.png"))
                inputs.append(["-loop", "1", "-framerate", fps, "-t", f"{c.duration:.6f}", "-i", mpath])
                midx = len(inputs) - 1
                filters.append(",".join(chain) + f"[pre{n}]")
                filters.append(f"[{midx}:v:0]format=gray,setpts=PTS-STARTPTS[mask{n}]")
                chain = [f"[pre{n}][mask{n}]alphamerge"]
            kop = c.props.keyframes.get("opacity")
            if kop:
                lbl = f"colorchannelmixer@op{n}"
                cmd = _opacity_cmds([k.model_dump() for k in kop], lbl, float(Fraction(fps)), Path(work_dir) / f"opacity{n}.cmd")
                chain += [f"sendcmd=f='{_esc(cmd)}'", f"{lbl}=aa={c.props.opacity:.4f}"]
            elif c.props.opacity < 1:
                chain.append(f"colorchannelmixer=aa={c.props.opacity:.4f}")
            tr_in = tin.get(c.id)
            tr_out = tout.get(c.id)
            reveal = transition_reveal(tr_in)
            if reveal:
                chain.append(reveal)
            for tr, at_start in ((tr_in, True), (tr_out, False)):
                if tr is not None and _tr_kind(tr)[0] == "whip":  # motion blur while it moves
                    w0 = 0 if at_start else max(c.duration - tr.duration, 0)
                    horiz = _tr_kind(tr)[1] in ("left", "right")
                    chain.append(f"avgblur=sizeX={40 if horiz else 1}:sizeY={1 if horiz else 40}"
                                 f":enable='between(t,{w0:.4f},{w0 + tr.duration:.4f})'")
            fade_in = c.props.fade_in
            fade_out = c.props.fade_out
            dur = c.duration
            if c.id in tin:
                tr = tin[c.id]
                if tr.type in ("crossfade", "zoom_in"):
                    chain.append(f"fade=t=in:st=0:d={tr.duration:.4f}:alpha=1")
                elif tr.type in ("dip_to_black", "dip_to_white"):
                    colr = "black" if tr.type == "dip_to_black" else "white"
                    chain.append(f"fade=t=in:st=0:d={tr.duration / 2:.4f}:color={colr}")
            elif fade_in:
                chain.append(f"fade=t=in:st=0:d={fade_in:.4f}:alpha=1")
            if c.id in tout and tout[c.id].type in ("dip_to_black", "dip_to_white"):
                tr = tout[c.id]
                colr = "black" if tr.type == "dip_to_black" else "white"
                chain.append(f"fade=t=out:st={max(dur - tr.duration / 2, 0):.4f}:d={tr.duration / 2:.4f}:color={colr}")
            elif fade_out and c.id not in tout:
                chain.append(f"fade=t=out:st={max(dur - fade_out, 0):.4f}:d={fade_out:.4f}:alpha=1")
            # rotation (fixed-size canvas so the corners never clip), then size keyframes / zoom transition
            krot = c.props.keyframes.get("rotation")
            if krot or t.rotation:
                ang = _kf_expr([k.model_dump() for k in krot], "t", t.rotation) if krot else f"{t.rotation}"
                chain.append(f"rotate=a='({ang})*PI/180':ow='hypot(iw,ih)':oh=ow:fillcolor=none")
            ksc = c.props.keyframes.get("scale")
            zoom_out_tr = tr_out is not None and tr_out.type == "zoom_in"
            if ksc or zoom_out_tr:
                f_expr = f"({_kf_expr([k.model_dump() for k in ksc], 't', t.scale)})/{max_scale(c):.5f}" if ksc else "1"
                if zoom_out_tr:
                    f_expr += f"*(1+0.4*{_smooth(f'(t-{max(dur - tr_out.duration, 0):.6f})/{tr_out.duration:.4f}')})"
                chain.append(f"scale=w='max(2,trunc(iw*{f_expr}/2)*2)':h='max(2,trunc(ih*{f_expr}/2)*2)':eval=frame")
            chain.append(f"setpts=PTS+{c.start:.6f}/TB")
            filters.append(",".join(chain) + f"[c{n}]")
            kx = c.props.keyframes.get("x")
            ky = c.props.keyframes.get("y")
            xe = _kf_expr([k.model_dump() for k in kx], f"(t-{c.start:.6f})", t.x) if kx else f"{t.x}"
            ye = _kf_expr([k.model_dump() for k in ky], f"(t-{c.start:.6f})", t.y) if ky else f"{t.y}"
            mx, my = transition_motion(tr_in, tr_out, c.start, c.end, W, H)
            xe = "+".join([f"({xe})"] + [f"({m})" for m in mx])
            ye = "+".join([f"({ye})"] + [f"({m})" for m in my])
            nxt = f"base{n + 1}"
            filters.append(
                f"[{cur}][c{n}]overlay=x='(W-w)/2+{xe}':y='(H-h)/2+{ye}':eof_action=pass:eval=frame:format=yuv444p10"
                f":enable='between(t,{c.start:.6f},{c.end:.6f})'[{nxt}]")
            cur = nxt
            n += 1

    # ---- captions (burned in) + sidecar SRT always written
    srt_path = Path(out_path).with_suffix(".srt")
    if doc.captions:
        srt_path.write_text(to_srt(doc.captions))
        if e.burn_captions:
            nxt = f"base{n + 1}"
            script, fdir = captions_ass(doc, W, H)
            ass_path = Path(work_dir) / "captions.ass"
            ass_path.write_text(script, encoding="utf-8")
            fd = f":fontsdir='{_esc(fdir)}'" if fdir else ""
            filters.append(f"[{cur}]subtitles=filename='{_esc(str(ass_path))}'{fd}[{nxt}]")
            cur = nxt
            n += 1

    out_pix = {"h264": "yuv420p", "hevc": "yuv420p10le",
               "prores": "yuva444p10le" if e.prores_profile == "4444" else "yuv422p10le"}[e.codec]
    filters.append(f"[{cur}]scale=out_color_matrix=bt709:out_range=tv,format={out_pix},"
                   f"setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv[vout]")

    # ---- audio: per-clip chains -> buses (dialogue / ducked / other) -> sidechain ducking -> mix
    buses: Dict[str, List[str]] = {"dialogue": [], "duck": [], "other": []}
    duck_amount = 12.0
    a_idx = 0
    for track in audio_tracks(doc):
        bus = "dialogue" if track.role == "dialogue" else "duck" if track.duck else "other"
        if bus == "duck":
            duck_amount = max(duck_amount, track.duck_amount_db) if buses["duck"] else track.duck_amount_db
        for c in track.clips:
            idx = add_input(media_paths[c.media_id], c, False)
            chain = [f"[{idx}:a:0]asetpts=PTS-STARTPTS", "aresample=48000", "aformat=channel_layouts=stereo"]
            if c.ramped:  # reverse first (playback order), then the ramp's steps
                if c.props.reverse:
                    chain.append("areverse")
                filters.append(",".join(chain) + f"[ar{a_idx}in]")
                filters.extend(ramp_audio(c, f"[ar{a_idx}in]", f"ar{a_idx}"))
                chain = [f"[ar{a_idx}]anull"]
                c_chain = audio_filters(c, track.volume)
                if c.props.reverse and c_chain and c_chain[0] == "areverse":
                    c_chain = c_chain[1:]
                chain += c_chain
            else:
                chain += audio_filters(c, track.volume)
            chain.append(f"adelay={int(round(c.start * 1000))}:all=1")
            filters.append(",".join(chain) + f"[a{a_idx}]")
            buses[bus].append(f"[a{a_idx}]")
            a_idx += 1

    def mix(labels: List[str], out: str) -> str:
        if len(labels) == 1:
            filters.append(f"{labels[0]}apad,atrim=0:{D:.6f}[{out}]")
        else:
            filters.append(f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:dropout_transition=0,"
                           f"apad,atrim=0:{D:.6f}[{out}]")
        return f"[{out}]"

    final: List[str] = []
    if buses["dialogue"] and buses["duck"]:
        dlg = mix(buses["dialogue"], "dlg")
        duck = mix(buses["duck"], "duckbus")
        ratio = max(2.0, min(20.0, duck_amount / 1.5))
        filters.append(f"{dlg}asplit=2[dlgmix][dlgsc]")
        filters.append(f"{duck}[dlgsc]sidechaincompress=threshold=0.02:ratio={ratio:.1f}:attack=30:release=500:makeup=1[ducked]")
        final += ["[dlgmix]", "[ducked]"]
    else:
        final += buses["dialogue"] + buses["duck"]
    final += buses["other"]
    if final:
        filters.append(f"{''.join(final)}amix=inputs={len(final)}:normalize=0:dropout_transition=0,"
                       f"apad,atrim=0:{D:.6f},alimiter=limit=0.977:level=false{_loudness(e.loudness)}[aout]")
    else:
        filters.append(f"anullsrc=r=48000:cl=stereo,atrim=0:{D:.6f}[aout]")

    for i in inputs:
        args += i
    fc_path = Path(work_dir) / "filtergraph.txt"
    fc_path.write_text(";\n".join(filters))
    if threads:
        args += ["-filter_complex_threads", str(threads)]
    args += ["-filter_complex_script" if _old_ffmpeg() else "-/filter_complex", str(fc_path),
             "-map", "[vout]", "-map", "[aout]", "-r", fps, "-t", f"{D:.6f}"]
    args += encoder_args(e, plan, encoder)
    if threads:
        args += ["-threads", str(threads)]
    args += ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
    if e.codec == "prores" or e.audio_codec == "pcm":
        args += ["-c:a", "pcm_s24le"]
    else:
        args += ["-c:a", "aac", "-b:a", f"{e.audio_bitrate_kbps}k", "-ar", "48000"]
    title = doc.project.get("name", "Coregrow")
    args += ["-metadata", f"title={title}", "-metadata", f"comment=Coregrow render: {plan['label']}"]
    if not out_path.endswith(".mov"):
        args += ["-movflags", "+faststart"]
    args += ["-progress", "pipe:1", "-nostats", out_path]
    return args


_ENCODERS_CACHE: Optional[str] = None


def available_encoders() -> str:
    global _ENCODERS_CACHE
    if _ENCODERS_CACHE is None:
        try:
            _ENCODERS_CACHE = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-encoders"],
                                             capture_output=True, text=True, timeout=30).stdout
        except Exception:
            _ENCODERS_CACHE = ""
    return _ENCODERS_CACHE


def _old_ffmpeg() -> bool:
    """FFmpeg 7+ replaced -filter_complex_script with -/filter_complex (file-valued option)."""
    try:
        out = subprocess.run([get_settings().ffmpeg_path, "-version"], capture_output=True, text=True, timeout=10).stdout
        m = re.search(r"version n?(\d+)", out)
        return bool(m and int(m.group(1)) < 7)
    except Exception:
        return True


def pick_encoder(codec: str, gpu: bool) -> str:
    """Best encoder for `codec`: a hardware encoder that passed a real test on this machine, else software."""
    if codec == "prores":
        return "prores_ks"  # ProRes uses the reference software encoder (bit-exact profiles)
    from app.services import hardware
    hw = hardware.hw_encoder(codec, gpu)
    if hw:
        return hw
    return "libx264" if codec == "h264" else "libx265"


def encoder_args(e, plan: Dict[str, Any], encoder: Optional[str] = None) -> List[str]:
    gpu = get_settings().gpu_encoding if e.gpu is None else e.gpu
    enc = encoder or pick_encoder(e.codec, gpu)
    mbps = plan["video_mbps"]
    rate = [f"-b:v", f"{mbps:.1f}M", "-maxrate", f"{mbps * 1.5:.1f}M", "-bufsize", f"{mbps * 2:.1f}M"]
    fps_f = float(Fraction(plan["fps"]))
    gop = str(max(int(round(fps_f)) * 2, 2))  # 2-second GOP: good seeking, platform friendly
    if enc == "libx264":
        preset = "slower" if e.quality == "master" else "slow"
        return ["-c:v", "libx264", "-preset", preset, "-profile:v", "high", "-g", gop, "-bf", "2", *rate,
                "-x264-params", "aq-mode=3"]
    if enc == "libx265":
        return ["-c:v", "libx265", "-preset", "medium", "-profile:v", "main10", "-tag:v", "hvc1", *rate,
                "-x265-params", f"keyint={gop}:log-level=error"]
    if enc == "prores_ks":
        prof = {"proxy": 0, "lt": 1, "standard": 2, "hq": 3, "4444": 4}[e.prores_profile]
        return ["-c:v", "prores_ks", "-profile:v", str(prof), "-vendor", "apl0"]
    if enc.endswith("_nvenc"):
        return ["-c:v", enc, "-preset", "p6", "-rc", "vbr", "-g", gop, *rate] + (["-profile:v", "main10", "-tag:v", "hvc1"] if "hevc" in enc else [])
    if enc.endswith("_videotoolbox"):
        return ["-c:v", enc, "-g", gop, *rate, "-allow_sw", "0"] + (
            ["-profile:v", "main10", "-tag:v", "hvc1"] if "hevc" in enc else ["-profile:v", "high"])
    if enc.endswith("_amf"):
        return ["-c:v", enc, "-quality", "quality", "-rc", "vbr_peak", "-g", gop, *rate] + (["-tag:v", "hvc1"] if "hevc" in enc else [])
    if enc.endswith("_qsv"):
        return ["-c:v", enc, "-preset", "slower", "-g", gop, *rate] + (["-profile:v", "main10", "-tag:v", "hvc1"] if "hevc" in enc else [])
    return ["-c:v", enc, "-g", gop, *rate]


def to_srt(captions) -> str:
    def ts(x: float) -> str:
        ms = int(round(x * 1000))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s, ms = divmod(ms, 1000)
        return f"{h:02}:{m:02}:{s:02},{ms:03}"

    out = []
    for i, c in enumerate(sorted(captions, key=lambda c: c.start), 1):
        out.append(f"{i}\n{ts(c.start)} --> {ts(c.end)}\n{c.text.strip()}\n")
    return "\n".join(out)


def output_extension(doc: CgProj) -> str:
    return ".mov" if (doc.export.codec == "prores" or doc.export.audio_codec == "pcm") else ".mp4"


# --------------------------------------------------------------------------- execution
class MemoryLimitExceeded(RuntimeError):
    pass


def run_ffmpeg(args: List[str], duration: float, on_progress: Optional[Callable[..., None]] = None,
               cancelled: Optional[Callable[[], bool]] = None, memory_limit_bytes: Optional[int] = None) -> Dict[str, Any]:
    """Run FFmpeg, reporting progress (fraction + speed/fps/ETA) and watching its memory.

    If the FFmpeg process tree exceeds `memory_limit_bytes` it is stopped before it can exhaust
    the machine's RAM, and the render fails with a clear explanation (no system crash).
    """
    import threading
    import time
    from app.services.hardware import process_tree_rss

    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
    stats: Dict[str, Any] = {"peak_rss_bytes": 0, "speed_x": None, "fps": None, "eta_s": None, "memory_killed": False}
    stop = threading.Event()
    err_lines: List[str] = []

    def drain_stderr():  # keep stderr from filling its pipe and blocking FFmpeg
        for l in proc.stderr:
            err_lines.append(l)
            if len(err_lines) > 400:
                del err_lines[:200]

    def watch_memory():
        while not stop.wait(0.5):
            rss = process_tree_rss(proc.pid)
            stats["peak_rss_bytes"] = max(stats["peak_rss_bytes"], rss)
            if memory_limit_bytes and rss > memory_limit_bytes:
                stats["memory_killed"] = True
                proc.kill()
                return

    threading.Thread(target=drain_stderr, daemon=True).start()
    watcher = threading.Thread(target=watch_memory, daemon=True)
    watcher.start()
    started = time.time()
    last = 0.0
    frac = 0.0
    assert proc.stdout is not None
    try:
        for line in proc.stdout:
            key, _, val = line.strip().partition("=")
            if key == "fps":
                try:
                    stats["fps"] = round(float(val), 1)
                except ValueError:
                    pass
            elif key == "speed":
                try:
                    stats["speed_x"] = round(float(val.rstrip("x")), 2)
                except ValueError:
                    pass
            elif key in ("out_time_us", "out_time_ms"):
                try:
                    frac = min(int(val) / 1e6 / max(duration, 1e-3), 1.0)
                except ValueError:
                    continue
            elif key == "progress":
                elapsed = time.time() - started
                if frac > 0.01:
                    stats["eta_s"] = round(elapsed * (1 - frac) / frac, 1)
                if on_progress and (frac - last >= 0.01 or val == "end"):
                    last = frac
                    on_progress(frac, dict(stats))
            if cancelled and key == "progress" and cancelled():
                proc.kill()
                raise RuntimeError("Render cancelled")
        proc.wait()
    finally:
        stop.set()
        watcher.join(timeout=2)
    stats["elapsed_s"] = round(time.time() - started, 2)
    if stats["memory_killed"]:
        raise MemoryLimitExceeded(
            f"Render stopped: FFmpeg used {stats['peak_rss_bytes'] / 1024**3:.1f} GB, above the "
            f"{memory_limit_bytes / 1024**3:.1f} GB memory limit. Close other applications, raise the limit in "
            "Hardware settings, or export at a lower resolution. Nothing was lost; the project is unchanged.")
    if proc.returncode != 0:
        lines = [l.strip() for l in err_lines if l.strip()]
        raise RuntimeError("FFmpeg failed: " + " | ".join(lines[-6:])[:1500])
    return stats


def quality_check(path: str, plan: Dict[str, Any], expect_audio: bool) -> Dict[str, Any]:
    """Verify the rendered file is what was promised."""
    from app.services.probe import run_ffprobe

    checks = []

    def check(name: str, ok: bool, detail: str):
        checks.append({"check": name, "passed": bool(ok), "detail": detail})

    p = run_ffprobe(path)
    v = next((s for s in p["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in p["streams"] if s["codec_type"] == "audio"), None)
    check("video_stream", v is not None, "video stream present" if v else "no video stream")
    if v:
        check("resolution", (v["width"], v["height"]) == (plan["width"], plan["height"]),
              f"{v['width']}x{v['height']} (expected {plan['width']}x{plan['height']})")
        rf = v.get("r_frame_rate") or v.get("avg_frame_rate")
        check("frame_rate", abs(float(Fraction(rf)) - float(Fraction(plan["fps"]))) < 0.01, f"{rf} (expected {plan['fps']})")
        expected_codec = {"h264": "h264", "hevc": "hevc", "prores": "prores"}[plan["codec"]]
        check("codec", v["codec_name"] == expected_codec, v["codec_name"])
        check("colour_tags", v.get("color_primaries") == "bt709" and v.get("color_transfer") == "bt709",
              f"primaries={v.get('color_primaries')} transfer={v.get('color_transfer')}")
    dur = float(p["format"].get("duration") or 0)
    tol = max(2 / float(Fraction(plan["fps"])), 0.1)
    check("duration", abs(dur - plan["duration_s"]) <= tol, f"{dur:.3f}s (expected {plan['duration_s']:.3f}s)")
    if expect_audio:
        check("audio_stream", a is not None, f"{a['codec_name']} {a.get('sample_rate')} Hz" if a else "missing audio")
    # black / frozen output detection on keyframes (fast)
    res = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-skip_frame", "nokey", "-i", path,
                          "-vf", "scale=320:-2,blackdetect=d=0:pic_th=0.98", "-an", "-f", "null", "-"],
                         capture_output=True, text=True, timeout=1800)
    blacks = re.findall(r"black_duration:([\d.]+)", res.stderr)
    black_total = sum(float(b) for b in blacks)
    check("not_black", black_total < 0.9 * max(dur, 0.01), f"{black_total:.1f}s of black keyframes")
    size = int(p["format"].get("size") or 0)
    bitrate = int(p["format"].get("bit_rate") or 0)
    return {"passed": all(c["passed"] for c in checks), "checks": checks, "size_bytes": size,
            "bit_rate": bitrate, "label": plan["label"], "upscaled": plan["upscaled"]}
