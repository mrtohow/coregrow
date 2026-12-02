"""Automatic editing: best-shot selection, sequencing, music sync and social versions.

Works from the measured analysis of each clip (see analysis.py), so every decision can
be explained ("shot rejected: out of focus") and every result is an ordinary editable
timeline — the owner can change anything afterwards.
"""
import re
import statistics
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from app.config import get_settings
from app.services.cgproj import (CgProj, ClipDoc, ClipProps, ExportSettings, TimelineDoc, TrackDoc,
                                 Transform, TransitionDoc)
from app.services.ffesc import filter_path


def detect_beats(path: str) -> Dict[str, Any]:
    """Onset-energy beat tracking (tempo by autocorrelation, phase by onset alignment)."""
    s = get_settings()
    hop = 0.02
    with tempfile.TemporaryDirectory() as td:
        meta = Path(td) / "rms.txt"
        af = (f"aresample=22050,pan=mono|c0=0.5*c0+0.5*c1,highpass=f=60,lowpass=f=4000,"
              f"astats=metadata=1:reset=1:length={hop},"
              f"ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file='{filter_path(meta)}'")
        r = subprocess.run([s.ffmpeg_path, "-hide_banner", "-nostats", "-i", path, "-vn", "-af", af, "-f", "null", "-"],
                           capture_output=True, text=True, timeout=1800)
        if r.returncode != 0 or not meta.exists():
            raise RuntimeError("Could not analyse music track")
        levels: List[float] = []
        for line in meta.read_text().splitlines():
            if "RMS_level=" in line:
                v = line.split("=", 1)[1]
                levels.append(-90.0 if "inf" in v else float(v))
    if len(levels) < 50:
        return {"bpm": None, "beats": []}
    lin = [10 ** (l / 20) for l in levels]
    onset = [max(0.0, lin[i] - lin[i - 1]) for i in range(1, len(lin))]
    # autocorrelation over 60..180 BPM
    best_lag, best_val = None, -1.0
    for bpm in range(60, 181):
        lag = int(round(60.0 / bpm / hop))
        if lag <= 0 or lag >= len(onset):
            continue
        v = sum(onset[i] * onset[i - lag] for i in range(lag, len(onset))) / (len(onset) - lag)
        if v > best_val:
            best_val, best_lag = v, lag
    if not best_lag:
        return {"bpm": None, "beats": []}
    period = best_lag * hop
    phase = max(range(best_lag), key=lambda p: sum(onset[i] for i in range(p, len(onset), best_lag)))
    beats = [round((phase + 1) * hop + k * period, 3) for k in range(int(len(onset) * hop / period))]
    return {"bpm": round(60 / period, 1), "beats": beats, "period": period}


def select_shots(media: List[Dict[str, Any]], target_s: float, max_shot: float = 4.0, min_shot: float = 1.5
                 ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Pick the best usable segment(s) of each clip until the target duration is filled."""
    candidates, rejected = [], []
    for m in media:
        segs = (m.get("analysis") or {}).get("segments") or []
        if not segs:
            rejected.append({"media_id": m["id"], "filename": m["filename"], "reason": "not analysed"})
            continue
        usable = [s for s in segs if s["usable"] and s["end"] - s["start"] >= min_shot]
        if not usable:
            reasons = sorted({r for s in segs for r in s["reasons"]})
            rejected.append({"media_id": m["id"], "filename": m["filename"], "reason": ", ".join(reasons) or "low score"})
            continue
        for s in usable:
            length = min(max_shot, s["end"] - s["start"])
            mid = (s["start"] + s["end"]) / 2
            a = max(s["start"], mid - length / 2)
            candidates.append({"media_id": m["id"], "order": m.get("order", 0), "in": round(a, 3),
                               "out": round(a + length, 3), "score": s["score"], "filename": m["filename"]})
    candidates.sort(key=lambda c: -c["score"])
    chosen, total, used = [], 0.0, set()
    for c in candidates:  # first pass: one shot per clip for variety
        if total >= target_s:
            break
        if c["media_id"] in used:
            continue
        chosen.append(c)
        used.add(c["media_id"])
        total += c["out"] - c["in"]
    for c in candidates:
        if total >= target_s:
            break
        if c not in chosen:
            chosen.append(c)
            total += c["out"] - c["in"]
    chosen.sort(key=lambda c: (c["order"], c["in"]))  # keep recording order: coherent story
    return chosen, rejected


def build_timeline(media: List[Dict[str, Any]], target_s: float = 30.0, style: str = "smooth",
                   music: Optional[Dict[str, Any]] = None, beats: Optional[Dict[str, Any]] = None,
                   width: int = 1920, height: int = 1080, fps: str = "25/1") -> Dict[str, Any]:
    shots, rejected = select_shots(media, target_s)
    if not shots:
        raise ValueError("No usable footage found. " + "; ".join(f"{r['filename']}: {r['reason']}" for r in rejected))
    by_id = {m["id"]: m for m in media}
    period = (beats or {}).get("period")
    xf = 0.4 if style == "smooth" else 0.0

    vclips, aclips, transitions = [], [], []
    t = 0.0
    for i, s in enumerate(shots):
        length = s["out"] - s["in"]
        if period:  # snap shot length to a whole number of beats (even counts preferred)
            n = int(length // period)
            if n >= 4:
                n -= n % 2
            if n >= 1:
                length = n * period
        start = max(0.0, t - (xf if i else 0.0))
        c = ClipDoc(media_id=s["media_id"], start=round(start, 4), in_point=s["in"], out_point=round(s["in"] + length, 4),
                    props=ClipProps(transform=Transform(fit="fill" if width / height != 16 / 9 else "fit"),
                                    label=f"score {s['score']}"))
        if vclips and xf:
            transitions.append(TransitionDoc(from_clip=vclips[-1].id, to_clip=c.id, type="crossfade", duration=xf))
        vclips.append(c)
        if (by_id[s["media_id"]].get("audio") or {}).get("codec"):
            aclips.append(ClipDoc(media_id=s["media_id"], start=c.start + (xf if vclips[:-1] and xf else 0),
                                  in_point=c.in_point + (xf if len(vclips) > 1 and xf else 0), out_point=c.out_point,
                                  props=ClipProps(volume=0.25 if music else 1.0, fade_in=0.05, fade_out=0.05)))
        t = c.start + length
    total = t
    tracks = [TrackDoc(kind="video", name="V1", clips=vclips, transitions=transitions)]
    if aclips:
        tracks.append(TrackDoc(kind="audio", name="Camera audio", clips=aclips))
    if music:
        mlen = min(total, music.get("duration_s") or total)
        tracks.append(TrackDoc(kind="audio", name="Music", clips=[
            ClipDoc(media_id=music["id"], start=0, in_point=0, out_point=round(mlen, 3),
                    props=ClipProps(volume=0.8, fade_in=0.5, fade_out=min(2.0, mlen / 4)))]))
    doc = CgProj(timeline=TimelineDoc(name="AI Edit", width=width, height=height, fps=fps), tracks=tracks)
    decisions = [{"filename": s["filename"], "in": s["in"], "out": s["out"], "score": s["score"]} for s in shots]
    return {"document": doc, "decisions": decisions, "rejected": rejected, "duration_s": round(total, 2),
            "bpm": (beats or {}).get("bpm")}


SOCIAL_VERSIONS = {
    "youtube": {"aspect": "16:9", "max_s": None},
    "reels_tiktok_shorts": {"aspect": "9:16", "max_s": 60},
    "square_feed": {"aspect": "1:1", "max_s": 60},
    "instagram_portrait": {"aspect": "4:5", "max_s": 60},
}


def social_version(doc: CgProj, version: str) -> CgProj:
    """Derive a platform version from a master edit (re-framed with fill-crop, trimmed to length)."""
    spec = SOCIAL_VERSIONS[version]
    new = doc.model_copy(deep=True)
    aw, ah = {"16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1), "4:5": (4, 5)}[spec["aspect"]]
    short = min(doc.timeline.width, doc.timeline.height)
    if aw >= ah:
        w, h = int(short * aw / ah) // 2 * 2, short
    else:
        w, h = short, int(short * ah / aw) // 2 * 2
    import uuid as _uuid
    for t in new.tracks:  # fresh ids: the version is an independent timeline
        t.id = str(_uuid.uuid4())
        remap = {}
        for c in t.clips:
            remap[c.id] = c.id = str(_uuid.uuid4())
        for x in t.transitions:
            x.from_clip, x.to_clip = remap.get(x.from_clip, x.from_clip), remap.get(x.to_clip, x.to_clip)
    new.timeline.name = f"{doc.timeline.name} — {version.replace('_', ' ')}"
    new.timeline.width, new.timeline.height = w, h
    new.export = ExportSettings(**{**doc.export.model_dump(), "aspect": spec["aspect"], "resolution": "source"})
    for t in new.tracks:
        for c in t.clips:
            if t.kind == "video" and spec["aspect"] != "16:9":
                c.props.transform.fit = "fill"
    if spec["max_s"]:
        lim = spec["max_s"]
        for t in new.tracks:
            keep = []
            for c in t.clips:
                if c.start >= lim:
                    continue
                if c.end > lim:
                    c.out_point = c.in_point + (lim - c.start)
                keep.append(c)
            t.clips = keep
            ids = {c.id for c in keep}
            t.transitions = [x for x in t.transitions if x.from_clip in ids and x.to_clip in ids]
        new.captions = [c for c in new.captions if c.start < lim]
    return new
