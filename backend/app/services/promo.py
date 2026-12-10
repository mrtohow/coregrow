"""Finished promo videos from a scene list: each scene gets a background (a clip or photo from the owner's
library, or a brand-colour backdrop), a slow cinematic push-in, animated on-screen text, crossfades between
scenes, and the logo on the closing brand card. The result is an ordinary editable timeline (the owner can
open it in the video editor) that the normal renderer turns into an MP4.
"""
import math
from typing import Any, Dict, List, Optional, Tuple

from app.services.cgproj import (CgProj, ClipDoc, ClipProps, EffectDoc, ExportSettings, Grade, Keyframe, TextStyle, TimelineDoc,
                                 TrackDoc, Transform, TransitionDoc)

SIZES = {"9:16": (1080, 1920), "1:1": (1080, 1080), "4:5": (1080, 1350), "16:9": (1920, 1080)}
XF = 0.4  # crossfade between scenes, seconds


def needs_backdrop(w: Any, h: Any, W: int, H: int) -> bool:
    """A picture whose shape is far from the frame's (a wide photo in a vertical video) is shown whole, over a
    soft blurred copy of itself, instead of being cropped and blown up."""
    try:
        return abs(math.log((float(w) / float(h)) / (W / H))) > math.log(1.3)
    except (TypeError, ValueError, ZeroDivisionError):
        return False


def aspect_of(v: Any, default: str = "9:16") -> str:
    """"9:16", "vertical", "Reels", "story_vertical", "square", "16:9", "YouTube"... -> one of SIZES."""
    t = str(v or "").lower()
    if any(k in t for k in ("9:16", "vertical", "reel", "tiktok", "short", "story", "stories")):
        return "9:16"
    if any(k in t for k in ("4:5", "portrait")):
        return "4:5"
    if any(k in t for k in ("1:1", "square", "feed")):
        return "1:1"
    if any(k in t for k in ("16:9", "youtube", "landscape", "horizontal", "wide")):
        return "16:9"
    return default


def plan_seconds(scenes: List[Dict[str, Any]], total: Optional[float]) -> List[float]:
    """Scene lengths (each 1.5-8 s) scaled so the video lasts `total` seconds when one is asked for."""
    raw = [min(8.0, max(1.5, float(s.get("seconds") or 3))) for s in scenes]
    if total and total > 0:
        k = float(total) / sum(raw)
        raw = [max(1.5, r * k) for r in raw]
    return [round(r, 2) for r in raw]


def build_document(scenes: List[Dict[str, Any]], aspect: str = "9:16", fps: str = "25/1", primary: str = "#1688FF",
                   logo_id: Optional[str] = None, music: Optional[Dict[str, Any]] = None,
                   name: str = "AI Video") -> Tuple[CgProj, float]:
    """scenes: [{"seconds", "headline", "sub", "bg_id", "bg_kind" ("video"|"image"), "bg_in", "brand_card"}].
    Every scene must have a background media id. Returns (document, duration)."""
    if not scenes:
        raise ValueError("A video needs at least one scene")
    W, H = SIZES.get(aspect, SIZES["9:16"])
    vclips: List[ClipDoc] = []
    backs: List[ClipDoc] = []
    trans: List[TransitionDoc] = []
    texts: List[ClipDoc] = []
    t = 0.0
    n = len(scenes)
    for i, s in enumerate(scenes):
        sec = float(s["seconds"])
        # each clip (except the first) starts XF early so it can crossfade in; scenes keep their full length on screen
        start = max(0.0, t - (XF if i else 0.0))
        length = sec + (XF if i else 0.0)
        push = 1.0 + min(0.10, 0.025 * length)  # slow push-in, ~2.5% a second
        whole = needs_backdrop(s.get("bg_w"), s.get("bg_h"), W, H)
        props = ClipProps(transform=Transform(fit="fit" if whole else "fill"), label=f"Scene {i + 1}",
                          keyframes={"scale": [Keyframe(t=0, v=1.0), Keyframe(t=round(length, 3), v=round(push, 4))]})
        if s.get("bg_kind") == "video":
            props.volume = 0.0  # the scene picture only; sound comes from the music track
        if i == 0:
            props.fade_in = 0.3
        if i == n - 1:
            props.fade_out = 0.5
        bg_in = float(s.get("bg_in") or 0.0) if s.get("bg_kind") == "video" else 0.0
        c = ClipDoc(media_id=s["bg_id"], start=round(start, 3), in_point=round(bg_in, 3), out_point=round(bg_in + length, 3),
                    props=props)
        if vclips:
            trans.append(TransitionDoc(from_clip=vclips[-1].id, to_clip=c.id, type="crossfade", duration=XF))
        vclips.append(c)
        if whole:
            lead = c.start - round(t, 3) if i else 0.0  # backdrops sit end to end (no overlap) on their own track
            backs.append(ClipDoc(media_id=s["bg_id"], start=round(t, 3), in_point=round(c.in_point - lead, 3), out_point=c.out_point,
                                 props=ClipProps(transform=Transform(fit="fill"), volume=0.0, fade_in=props.fade_in,
                                                 fade_out=props.fade_out, grade=Grade(exposure=-1.2, saturation=-20),
                                                 label=f"Scene {i + 1} backdrop"),
                                 effects=[EffectDoc(type="blur", params={"amount": 30})]))

        head, sub = (s.get("headline") or "").strip(), (s.get("sub") or "").strip()
        if head or sub:
            card = bool(s.get("brand_card"))
            px = (0.11 if card else 0.08) * min(W, H)  # wanted text height in output pixels
            style = TextStyle(font="Inter", font_style="Bold", size=max(8, int(px * 1080 / H)), color="#FFFFFF",
                              position="center" if card else "lower_third", align="center", uppercase=card,
                              shadow=True, box=not card, box_color="#0B0F17A6", box_radius=18,
                              glow=card, glow_color=primary, sub=sub or None, sub_color=primary if card else "#E5E7EB",
                              sub_scale=0.42 if card else 0.55,
                              anim_in="zoom_out" if card else "slide_up", anim_out="fade", anim_duration=0.5)
            t_in = t + (0.15 if i else 0.3)
            t_out = t + sec - (0.05 if i < n - 1 else 0.3)
            texts.append(ClipDoc(start=round(t_in, 3), in_point=0, out_point=round(max(0.8, t_out - t_in), 3),
                                 props=ClipProps(text=head or sub, style=style if head else style.model_copy(update={"sub": None}),
                                                 label=f"Scene {i + 1} text")))
        t += sec
    total = round(t, 3)
    tracks = ([TrackDoc(kind="video", name="Backdrops", clips=backs)] if backs else []) + [
        TrackDoc(kind="video", name="Scenes", clips=vclips, transitions=trans)]
    last = scenes[-1]
    if logo_id and last.get("brand_card"):
        sec = float(last["seconds"])
        tracks.append(TrackDoc(kind="graphics", name="Logo", clips=[ClipDoc(
            media_id=logo_id, start=round(total - sec + 0.4, 3), in_point=0, out_point=round(max(0.6, sec - 0.6), 3),
            props=ClipProps(transform=Transform(fit="fit", scale=0.36 if H > W else 0.24, y=-H * 0.24), fade_in=0.4, fade_out=0.4, label="Logo"))]))
    if texts:
        tracks.append(TrackDoc(kind="text", name="On-screen text", clips=texts))
    if music:
        mlen = min(total, float(music.get("duration_s") or total))
        tracks.append(TrackDoc(kind="audio", name="Music", role="music", clips=[ClipDoc(
            media_id=music["id"], start=0, in_point=float(music.get("in") or 0),
            out_point=round(float(music.get("in") or 0) + mlen, 3),
            props=ClipProps(volume=0.8, fade_in=0.3, fade_out=min(1.5, mlen / 4)))]))
    export = ExportSettings(resolution="1920x1080", aspect=aspect, codec="h264", quality="very_high",
                            allow_upscale=True, fps=fps)
    doc = CgProj(timeline=TimelineDoc(name=name, width=W, height=H, fps=fps), tracks=tracks, export=export)
    return doc, total
