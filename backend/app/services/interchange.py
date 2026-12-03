"""Timeline exchange with Adobe Premiere Pro, DaVinci Resolve and Final Cut Pro.

Their own project files (.prproj, .drp) are closed formats. All of them read and write the
industry exchange formats, which carry the edit itself:

  * Final Cut Pro 7 XML ("xmeml")  — Premiere: File > Export > Final Cut Pro XML;
                                     Resolve: File > Export > Timeline > FCP 7 XML
  * FCPXML                          — Resolve and Final Cut Pro X
  * CMX3600 EDL                     — every editor (one video track per file)

Import turns one of those into a .cgproj document, matching each clip to the project's
uploaded media by file name. Export writes FCP 7 XML (opens in Premiere and Resolve) and EDL.
"""
import re
import uuid
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote, unquote, urlparse

from app.services import cgproj

MAX_BYTES = 30 * 1024 * 1024


class InterchangeError(ValueError):
    pass


@dataclass
class IClip:
    name: str
    file: str            # media file name as the other editor knows it
    kind: str            # video | audio
    track: int           # 0-based track number within its kind (V1 = 0)
    start: float         # timeline seconds
    in_point: float      # source seconds
    out_point: float
    speed: float = 1.0
    volume: Optional[float] = None
    opacity: Optional[float] = None
    scale: Optional[float] = None
    link_key: Optional[str] = None
    uid: str = field(default_factory=lambda: str(uuid.uuid4()))

    @property
    def end(self) -> float:
        return self.start + (self.out_point - self.in_point) / (self.speed or 1)


@dataclass
class ITransition:
    kind: str
    track: int
    a: Optional[str]     # uid of outgoing clip (None at the start of a track)
    b: Optional[str]     # uid of incoming clip (None at the end)
    type: str            # crossfade | dip_to_black | dip_to_white
    duration: float


@dataclass
class ITimeline:
    name: str
    fps: str
    width: int = 1920
    height: int = 1080
    clips: List[IClip] = field(default_factory=list)
    transitions: List[ITransition] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    format: str = ""


# --------------------------------------------------------------------------- helpers
def fps_from_timebase(timebase: int, ntsc: bool) -> str:
    return f"{timebase * 1000}/1001" if ntsc else f"{timebase}/1"


def _fps_float(fps: str) -> float:
    return float(Fraction(fps))


def _basename(path_or_url: str) -> str:
    s = unquote(urlparse(path_or_url).path if "://" in path_or_url else path_or_url)
    return PureWindowsPath(s).name if "\\" in s else PurePosixPath(s).name


def _transition_type(name: str) -> str:
    n = (name or "").lower()
    if "dip" in n and "white" in n:
        return "dip_to_white"
    if "dip" in n or "black" in n:
        return "dip_to_black"
    return "crossfade"


def _parse_xml(raw: bytes) -> ET.Element:
    if b"<!entity" in raw.lower():
        raise InterchangeError("This XML file defines entities, which Coregrow does not accept for safety.")
    try:
        return ET.fromstring(raw)
    except ET.ParseError as exc:
        raise InterchangeError(f"The file is not valid XML ({exc}).") from None


def _t(el: Optional[ET.Element], path: str, default=None):
    if el is None:
        return default
    x = el.find(path)
    return x.text.strip() if x is not None and x.text else default


# --------------------------------------------------------------------------- detect
def detect(filename: str, raw: bytes) -> str:
    ext = Path(filename).suffix.lower()
    if ext in (".prproj",):
        raise InterchangeError("Premiere project files (.prproj) are a closed Adobe format. In Premiere Pro open the sequence, "
                               "then File > Export > Final Cut Pro XML…, and import that .xml here.")
    if ext in (".drp", ".drt", ".dra"):
        raise InterchangeError("DaVinci Resolve project files (.drp) are a closed Blackmagic format. In Resolve right-click the "
                               "timeline (or File > Export > Timeline…), choose FCP 7 XML (.xml) or FCPXML, and import that here.")
    head = raw[:2048].lstrip().lower()
    if ext == ".edl" or head.startswith(b"title:") or re.match(rb"^\s*0*1\s+\S+\s+(v|a|aa|b)", head):
        return "edl"
    if b"<xmeml" in raw[:4096]:
        return "xmeml"
    if b"<fcpxml" in raw[:4096]:
        return "fcpxml"
    if ext in (".otio", ".aaf"):
        raise InterchangeError(f"{ext} files are not supported yet. Export FCP 7 XML or EDL instead.")
    raise InterchangeError("Not a timeline file Coregrow can read. Use FCP 7 XML (.xml), FCPXML (.fcpxml) or EDL (.edl).")


def parse(filename: str, raw: bytes, fps_hint: Optional[str] = None, tc_offsets: Optional[Dict[str, float]] = None) -> ITimeline:
    if len(raw) > MAX_BYTES:
        raise InterchangeError("Timeline file is too large (over 30 MB).")
    kind = detect(filename, raw)
    if kind == "xmeml":
        tl = parse_xmeml(raw)
    elif kind == "fcpxml":
        tl = parse_fcpxml(raw)
    else:
        tl = parse_edl(raw.decode("utf-8", errors="replace"), fps_hint or "25/1", tc_offsets or {})
    tl.format = kind
    if not tl.clips:
        raise InterchangeError("No clips were found in this timeline.")
    return tl


# --------------------------------------------------------------------------- FCP 7 XML
def parse_xmeml(raw: bytes) -> ITimeline:
    root = _parse_xml(raw)
    seqs = root.findall(".//sequence")
    if not seqs:
        raise InterchangeError("No sequence found in this XML.")
    seq = max(seqs, key=lambda s: len(s.findall(".//clipitem")))
    tb = int(_t(seq, "rate/timebase", "25"))
    ntsc = (_t(seq, "rate/ntsc", "FALSE") or "").upper() == "TRUE"
    fps = fps_from_timebase(tb, ntsc)
    fpsf = _fps_float(fps)
    sc = seq.find("media/video/format/samplecharacteristics")
    tl = ITimeline(name=_t(seq, "name", "Imported"), fps=fps,
                   width=int(_t(sc, "width", "1920") or 1920), height=int(_t(sc, "height", "1080") or 1080))
    files: Dict[str, str] = {}
    for f in root.iter("file"):
        fid = f.get("id")
        name = _t(f, "name") or (_basename(_t(f, "pathurl", "")) if _t(f, "pathurl") else None)
        if fid and name and fid not in files:
            files[fid] = name
    for kind in ("video", "audio"):
        for ti, track in enumerate(seq.findall(f"media/{kind}/track")):
            if (_t(track, "enabled", "TRUE") or "").upper() == "FALSE":
                continue
            items = [c for c in track if c.tag in ("clipitem", "transitionitem", "generatoritem")]
            made: List[Optional[IClip]] = []
            for i, it in enumerate(items):
                if it.tag != "clipitem":
                    made.append(None)
                    continue
                if (_t(it, "enabled", "TRUE") or "").upper() == "FALSE":
                    made.append(None)
                    continue
                start, end = int(_t(it, "start", "-1")), int(_t(it, "end", "-1"))
                cin, cout = int(_t(it, "in", "0")), int(_t(it, "out", "0"))
                if start < 0 and i > 0 and items[i - 1].tag == "transitionitem":
                    start = int(_t(items[i - 1], "start", "0"))
                if end < 0 and i + 1 < len(items) and items[i + 1].tag == "transitionitem":
                    end = int(_t(items[i + 1], "end", "0"))
                if start < 0 or end <= start or cout <= cin:
                    tl.warnings.append(f"Skipped '{_t(it, 'name', '?')}': its timing could not be read.")
                    made.append(None)
                    continue
                f = it.find("file")
                fname = files.get(f.get("id")) if f is not None else None
                if not fname:
                    tl.warnings.append(f"Skipped '{_t(it, 'name', '?')}': no media file (titles and generators are not imported).")
                    made.append(None)
                    continue
                speed = 1.0
                vol = opa = scale = None
                for eff in it.findall("filter/effect"):
                    eid = (_t(eff, "effectid", "") or "").lower()
                    for prm in eff.findall("parameter"):
                        pid = (_t(prm, "parameterid", "") or "").lower()
                        try:
                            val = float(_t(prm, "value", "nan"))
                        except ValueError:
                            continue
                        if eid == "timeremap" and pid == "speed" and val:
                            speed = abs(val) / 100
                        elif eid == "audiolevels" and pid == "level":
                            vol = val
                        elif eid == "opacity" and pid == "opacity":
                            opa = val / 100
                        elif eid == "basic" and pid == "scale":
                            scale = val / 100
                src_len = (end - start) * speed
                c = IClip(name=_t(it, "name", fname), file=fname, kind=kind, track=ti, start=start / fpsf,
                          in_point=cin / fpsf, out_point=(cin + src_len) / fpsf, speed=speed, volume=vol, opacity=opa, scale=scale)
                refs = sorted(r for r in (_t(ln, "linkclipref") for ln in it.findall("link")) if r)
                c.link_key = refs[0] if len(refs) > 1 else None  # every linked clip lists the same group
                tl.clips.append(c)
                made.append(c)
            for i, it in enumerate(items):
                if it.tag != "transitionitem":
                    continue
                a = made[i - 1] if i > 0 else None
                b = made[i + 1] if i + 1 < len(made) else None
                dur = (int(_t(it, "end", "0")) - int(_t(it, "start", "0"))) / fpsf
                name = _t(it, "effect/name", "") or _t(it, "effect/effectid", "")
                if dur > 0 and (a or b):
                    tl.transitions.append(ITransition(kind, ti, a.uid if a else None, b.uid if b else None, _transition_type(name), dur))
    return tl


# --------------------------------------------------------------------------- FCPXML
def _rt(v: Optional[str]) -> float:
    """FCPXML rational time: "1001/30000s", "10s", "0s"."""
    if not v:
        return 0.0
    v = v.strip().rstrip("s")
    return float(Fraction(v)) if v else 0.0


def parse_fcpxml(raw: bytes) -> ITimeline:
    root = _parse_xml(raw)
    formats = {f.get("id"): f for f in root.iter("format")}
    assets: Dict[str, Tuple[str, bool]] = {}
    for a in root.iter("asset"):
        src = a.get("src") or (a.find("media-rep").get("src") if a.find("media-rep") is not None else "")
        assets[a.get("id")] = (_basename(src) if src else a.get("name", ""), a.get("hasAudio") == "1")
    seq = root.find(".//sequence")
    if seq is None:
        raise InterchangeError("No sequence found in this FCPXML.")
    fmt = formats.get(seq.get("format"))
    fd = fmt.get("frameDuration") if fmt is not None else None
    fps = "25/1"
    if fd:
        fr = 1 / Fraction(fd.rstrip("s"))
        fps = f"{fr.numerator}/{fr.denominator}"
    proj = root.find(".//project")
    tl = ITimeline(name=(proj.get("name") if proj is not None else None) or "Imported", fps=fps,
                   width=int(fmt.get("width", 1920)) if fmt is not None else 1920,
                   height=int(fmt.get("height", 1080)) if fmt is not None else 1080)
    spine = seq.find("spine")
    if spine is None:
        raise InterchangeError("This FCPXML has no spine (main storyline).")

    def add(el: ET.Element, tl_start: float, lane: int):
        ref = el.get("ref")
        if el.tag in ("asset-clip", "clip", "video", "audio") and ref in assets or (el.tag == "clip" and el.find("video") is not None):
            if el.tag == "clip":
                inner = el.find("video") if el.find("video") is not None else el.find("audio")
                ref = inner.get("ref") if inner is not None else None
            if ref not in assets:
                return
            fname, has_audio = assets[ref]
            start_src = _rt(el.get("start"))
            dur = _rt(el.get("duration"))
            speed = 1.0
            tm = el.find("timeMap")
            if tm is not None:
                pts = tm.findall("timept")
                if len(pts) >= 2:
                    t0, t1 = _rt(pts[0].get("time")), _rt(pts[-1].get("time"))
                    v0, v1 = _rt(pts[0].get("value")), _rt(pts[-1].get("value"))
                    if t1 > t0 and v1 > v0:
                        speed = (v1 - v0) / (t1 - t0)
            audio_only = el.tag == "audio" or lane < 0
            key = str(uuid.uuid4())
            kind = "audio" if audio_only else "video"
            track = abs(lane) - (1 if lane < 0 else 0) if lane else 0
            c = IClip(name=el.get("name", fname), file=fname, kind=kind, track=track, start=tl_start,
                      in_point=start_src, out_point=start_src + dur * speed, speed=speed, link_key=key)
            tl.clips.append(c)
            if kind == "video" and has_audio and el.get("audioRole") != "none" and lane == 0:
                tl.clips.append(IClip(name=c.name, file=fname, kind="audio", track=0, start=tl_start, in_point=c.in_point,
                                      out_point=c.out_point, speed=speed, link_key=key))
            # connected clips: their offset is in this clip's source time
            for ch in el:
                if ch.get("lane") and ch.tag in ("asset-clip", "clip", "video", "audio", "title", "gap"):
                    add(ch, tl_start + _rt(ch.get("offset")) - start_src, int(ch.get("lane")))
        elif el.tag == "gap":
            for ch in el:
                if ch.get("lane"):
                    add(ch, tl_start + _rt(ch.get("offset")) - _rt(el.get("start")), int(ch.get("lane")))
        elif el.tag == "title":
            tl.warnings.append(f"Title '{el.get('name', '')}' was not imported: add it again with T.")

    prev: Optional[IClip] = None
    pending: Optional[ET.Element] = None
    for el in spine:
        off = _rt(el.get("offset"))
        if el.tag == "transition":
            pending = el
            continue
        before = len(tl.clips)
        add(el, off, 0)
        first = next((c for c in tl.clips[before:] if c.kind == "video" and c.track == 0), None)
        if pending is not None and first:
            d = _rt(pending.get("duration"))
            tl.transitions.append(ITransition("video", 0, prev.uid if prev else None, first.uid, _transition_type(pending.get("name", "")), d))
            pending = None
        if first:
            prev = first
    return tl


# --------------------------------------------------------------------------- EDL (CMX3600)
EDL_EVENT = re.compile(r"^\s*(\d+)\s+(\S+)\s+(\S+)\s+(C|D|W\d+|K\s*B?|K)\s*(\d+)?\s+"
                       r"(\d\d[:;]\d\d[:;]\d\d[:;]\d\d)\s+(\d\d[:;]\d\d[:;]\d\d[:;]\d\d)\s+"
                       r"(\d\d[:;]\d\d[:;]\d\d[:;]\d\d)\s+(\d\d[:;]\d\d[:;]\d\d[:;]\d\d)")


def tc_to_seconds(tc: str, fps: str) -> float:
    """Timecode to seconds. Drop-frame (;) uses the NTSC drop-frame rule."""
    h, m, s, f = (int(x) for x in re.split(r"[:;]", tc))
    nominal = round(_fps_float(fps))
    frames = ((h * 60 + m) * 60 + s) * nominal + f
    if ";" in tc and nominal in (30, 60):
        drop = 2 if nominal == 30 else 4
        mins = h * 60 + m
        frames -= drop * (mins - mins // 10)
    return frames / _fps_float(fps)


def seconds_to_tc(t: float, fps: str) -> str:
    nominal = round(_fps_float(fps))
    frames = int(round(t * _fps_float(fps)))
    f = frames % nominal
    s = frames // nominal
    return f"{s // 3600:02d}:{s // 60 % 60:02d}:{s % 60:02d}:{f:02d}"


def parse_edl(text: str, fps: str, tc_offsets: Dict[str, float]) -> ITimeline:
    tl = ITimeline(name="Imported EDL", fps=fps)
    events = []
    cur = None
    for line in text.splitlines():
        if line.upper().startswith("TITLE:"):
            tl.name = line.split(":", 1)[1].strip() or tl.name
            continue
        m = EDL_EVENT.match(line)
        if m:
            num, reel, track, trans, dur, si, so, ri, ro = m.groups()
            cur = {"num": num, "reel": reel, "track": track.upper(), "trans": trans[0], "dur": int(dur or 0),
                   "si": si, "so": so, "ri": ri, "ro": ro, "name": None}
            events.append(cur)
            continue
        low = line.strip().lower()
        if cur and (low.startswith("* from clip name:") or low.startswith("* source file:") or low.startswith("*from clip name:")):
            v = line.split(":", 1)[1].strip()
            if not cur["name"] or low.startswith("* source file:"):
                cur["name"] = _basename(v)
    if not events:
        raise InterchangeError("No edit events were found in this EDL.")
    rec0 = min(tc_to_seconds(e["ri"], fps) for e in events)
    # source timecode starts at the camera's start timecode; without it, use the earliest time seen per file
    first_src: Dict[str, float] = {}
    for e in events:
        n = e["name"] or e["reel"]
        first_src[n] = min(first_src.get(n, 1e12), tc_to_seconds(e["si"], fps))
    used_guess = set()
    by_track: Dict[Tuple[str, int], IClip] = {}
    for e in events:
        if e["reel"].upper() in ("BL", "BLACK"):
            continue
        name = e["name"] or e["reel"]
        si, so = tc_to_seconds(e["si"], fps), tc_to_seconds(e["so"], fps)
        ri, ro = tc_to_seconds(e["ri"], fps) - rec0, tc_to_seconds(e["ro"], fps) - rec0
        if so <= si or ro <= ri:
            continue  # zero-length "from" half of a dissolve
        key = name.lower()
        off = tc_offsets.get(key)
        if off is None:
            off = tc_offsets.get(Path(key).stem)
        if off is None:
            off = first_src[name] if first_src[name] > 600 else 0.0
            if off:
                used_guess.add(name)
        speed = (so - si) / (ro - ri) if abs((so - si) - (ro - ri)) > 1 / _fps_float(fps) else 1.0
        kinds = []
        tr = e["track"]
        if "V" in tr or tr == "B":
            kinds.append(("video", 0))
        # "AA" is one stereo pair: a single audio clip on A1
        for a in sorted(set(re.findall(r"A(\d*)", tr.replace("AA", "A")))):
            kinds.append(("audio", int(a or 1) - 1))
        for kind, ti in kinds:
            c = IClip(name=name, file=name, kind=kind, track=ti, start=ri, in_point=si - off, out_point=so - off,
                      speed=speed, link_key=f"edl-{e['num']}" if len(kinds) > 1 else None)
            if c.in_point < 0:
                tl.warnings.append(f"{name}: source timecode before the file start; check the in point.")
                c.out_point -= c.in_point
                c.in_point = 0
            prev = by_track.get((kind, ti))
            if e["trans"] in ("D", "W") and e["dur"] and prev:
                d = e["dur"] / _fps_float(fps)
                # the dissolve starts at this event's record in: the outgoing shot runs on under it
                prev.out_point += d * prev.speed
                tl.transitions.append(ITransition(kind, ti, prev.uid, c.uid, "crossfade", d))
            tl.clips.append(c)
            by_track[(kind, ti)] = c
    if used_guess:
        tl.warnings.append("Camera start timecode unknown for " + ", ".join(sorted(used_guess)[:5]) +
                           ": in points were estimated. Check them, or import FCP XML instead for exact source times.")
    return tl


# --------------------------------------------------------------------------- to .cgproj
def to_document(tl: ITimeline, media_by_name: Dict[str, dict]) -> Tuple[cgproj.CgProj, Dict]:
    """media_by_name: lower-case file name (and stem) -> {"id", "duration_s", "kind", "has_audio"}."""
    fpsf = _fps_float(tl.fps)
    if not 1 <= fpsf <= 240:
        raise InterchangeError(f"Unsupported frame rate {tl.fps}.")
    missing: Dict[str, int] = {}
    placed: Dict[str, Tuple[str, cgproj.ClipDoc]] = {}
    tracks: Dict[Tuple[str, int], cgproj.TrackDoc] = {}
    link_ids: Dict[str, str] = {}

    def track_for(kind: str, n: int) -> cgproj.TrackDoc:
        k = (kind, n)
        if k not in tracks:
            tracks[k] = cgproj.TrackDoc(kind=kind, name=f"{'V' if kind == 'video' else 'A'}{n + 1}")
        return tracks[k]

    for c in tl.clips:
        m = media_by_name.get(c.file.lower()) or media_by_name.get(Path(c.file).stem.lower())
        if not m:
            missing[c.file] = missing.get(c.file, 0) + 1
            continue
        out = c.out_point
        if m.get("duration_s"):
            out = min(out, float(m["duration_s"]))
        if out - c.in_point < 1 / fpsf:
            continue
        props = cgproj.ClipProps(speed=min(16, max(0.1, c.speed or 1)))
        if c.volume is not None:
            props.volume = min(4, max(0, c.volume))
        if c.opacity is not None and c.kind == "video":
            props.opacity = min(1, max(0, c.opacity))
        if c.scale is not None and c.kind == "video":
            props.transform.scale = min(8, max(0.05, c.scale))
        link = None
        if c.link_key:
            link = link_ids.setdefault(c.link_key, str(uuid.uuid4()))
        doc_clip = cgproj.ClipDoc(media_id=m["id"], start=round(max(0, c.start), 6), in_point=round(c.in_point, 6),
                                  out_point=round(out, 6), link=link, props=props)
        placed[c.uid] = (c.kind, doc_clip)
        track_for(c.kind, c.track).clips.append(doc_clip)
    # transitions: fades at a track's ends, transitions between two clips
    for t in tl.transitions:
        a = placed.get(t.a)[1] if t.a in placed else None
        b = placed.get(t.b)[1] if t.b in placed else None
        if a and b:
            tr = track_for(t.kind, t.track)
            if t.type != "crossfade":  # dips: cut in the middle
                mid = (b.start + a.end) / 2 if b.start < a.end else b.start
                if b.start < mid:
                    b.in_point += (mid - b.start) * b.props.speed
                    b.start = mid
                if a.end > mid:
                    a.out_point -= (a.end - mid) * a.props.speed
            tr.transitions.append(cgproj.TransitionDoc(from_clip=a.id, to_clip=b.id, type=t.type,
                                                       duration=min(5, max(0.04, t.duration))))
        elif b and not a:
            b.props.fade_in = round(min(t.duration, b.duration), 3)
        elif a and not b:
            a.props.fade_out = round(min(t.duration, a.duration), 3)
    # make every track valid: a clip that collides with the one before it moves to a free track of the same kind
    final: List[cgproj.TrackDoc] = []
    moved = 0
    for kind in ("video", "audio"):
        nums = sorted(n for (k, n) in tracks if k == kind)
        lanes: List[cgproj.TrackDoc] = []
        for n in nums:
            src = tracks[(kind, n)]
            allowed = {(x.from_clip, x.to_clip): x.duration if x.type == "crossfade" else 0 for x in src.transitions}
            keep, spill = [], []
            for c in sorted(src.clips, key=lambda c: c.start):
                if keep and c.start < keep[-1].end - allowed.get((keep[-1].id, c.id), 0) - 1e-3:
                    spill.append(c)
                else:
                    keep.append(c)
            ids = {c.id for c in keep}
            src.clips = keep
            src.transitions = [x for x in src.transitions if x.from_clip in ids and x.to_clip in ids]
            lanes.append(src)
            for c in spill:
                moved += 1
                for lane in lanes[len(nums):] + [None]:
                    if lane is None:
                        lane = cgproj.TrackDoc(kind=kind, name=f"{'V' if kind == 'video' else 'A'}{len(lanes) + 1}")
                        lanes.append(lane)
                    if all(c.end <= o.start + 1e-3 or c.start >= o.end - 1e-3 for o in lane.clips):
                        lane.clips.append(c)
                        break
        final.extend(lanes)
    doc = cgproj.CgProj(timeline=cgproj.TimelineDoc(name=tl.name[:120] or "Imported", width=tl.width, height=tl.height, fps=tl.fps),
                        tracks=final)
    warnings = list(tl.warnings)
    if moved:
        warnings.append(f"{moved} overlapping clip(s) were moved to their own track.")
    report = {"format": tl.format, "clips": sum(len(t.clips) for t in final),
              "missing": [{"file": k, "clips": v} for k, v in sorted(missing.items())], "warnings": warnings[:20]}
    return doc, report


# --------------------------------------------------------------------------- export
def _frames(t: float, fpsf: float) -> int:
    return int(round(t * fpsf))


def _rate(parent: ET.Element, fps: str):
    f = Fraction(fps)
    ntsc = f.denominator == 1001
    r = ET.SubElement(parent, "rate")
    ET.SubElement(r, "timebase").text = str(round(float(f)))
    ET.SubElement(r, "ntsc").text = "TRUE" if ntsc else "FALSE"


def to_xmeml(doc: cgproj.CgProj, media: Dict[str, dict]) -> bytes:
    """FCP 7 XML for Premiere Pro and DaVinci Resolve. media: id -> {"filename","path","duration_s","width","height"}."""
    fps = doc.timeline.fps
    fpsf = _fps_float(fps)
    root = ET.Element("xmeml", version="5")
    seq = ET.SubElement(root, "sequence", id="sequence-1")
    ET.SubElement(seq, "name").text = doc.timeline.name
    ET.SubElement(seq, "duration").text = str(_frames(doc.duration(), fpsf))
    _rate(seq, fps)
    tc = ET.SubElement(seq, "timecode")
    _rate(tc, fps)
    ET.SubElement(tc, "string").text = "00:00:00:00"
    ET.SubElement(tc, "frame").text = "0"
    ET.SubElement(tc, "displayformat").text = "NDF"
    med = ET.SubElement(seq, "media")
    vid = ET.SubElement(med, "video")
    fmt = ET.SubElement(ET.SubElement(vid, "format"), "samplecharacteristics")
    _rate(fmt, fps)
    ET.SubElement(fmt, "width").text = str(doc.timeline.width)
    ET.SubElement(fmt, "height").text = str(doc.timeline.height)
    aud = ET.SubElement(med, "audio")
    written_files = set()
    clip_xml_ids: Dict[str, str] = {}
    by_link: Dict[str, List[str]] = {}
    for t in doc.tracks:
        for c in t.clips:
            clip_xml_ids[c.id] = f"clipitem-{len(clip_xml_ids) + 1}"
            if c.link:
                by_link.setdefault(c.link, []).append(c.id)

    def file_el(parent: ET.Element, mid: str):
        m = media.get(mid, {})
        fid = f"file-{mid}"
        f = ET.SubElement(parent, "file", id=fid)
        if mid in written_files:
            return
        written_files.add(mid)
        ET.SubElement(f, "name").text = m.get("filename", mid)
        if m.get("path"):
            p = m["path"].replace("\\", "/")
            ET.SubElement(f, "pathurl").text = "file://" + quote(p if p.startswith("/") else "/" + p, safe="/:")
        _rate(f, m.get("fps") or fps)
        ET.SubElement(f, "duration").text = str(_frames(m.get("duration_s") or 0, fpsf))
        fm = ET.SubElement(f, "media")
        if m.get("width"):
            sc = ET.SubElement(ET.SubElement(fm, "video"), "samplecharacteristics")
            ET.SubElement(sc, "width").text = str(m["width"])
            ET.SubElement(sc, "height").text = str(m["height"])
        if m.get("has_audio", True):
            ET.SubElement(ET.SubElement(fm, "audio"), "channelcount").text = "2"

    skipped = 0
    for t in doc.tracks:
        if t.kind not in ("video", "graphics", "audio"):
            skipped += len(t.clips)
            continue
        parent = aud if t.kind == "audio" else vid
        tr = ET.SubElement(parent, "track")
        clips = sorted(t.clips, key=lambda c: c.start)
        tin = {x.to_clip: x for x in t.transitions}
        tout = {x.from_clip: x for x in t.transitions}
        for c in clips:
            x = tin.get(c.id)
            if x and x.type in cgproj.OVERLAP_TRANSITIONS:
                ti = ET.SubElement(tr, "transitionitem")
                ET.SubElement(ti, "start").text = str(_frames(c.start, fpsf))
                ET.SubElement(ti, "end").text = str(_frames(c.start + x.duration, fpsf))
                ET.SubElement(ti, "alignment").text = "center"
                _rate(ti, fps)
                eff = ET.SubElement(ti, "effect")
                ET.SubElement(eff, "name").text = "Cross Dissolve" if t.kind != "audio" else "Cross Fade (+3dB)"
                ET.SubElement(eff, "effectid").text = "Cross Dissolve" if t.kind != "audio" else "KGAudioTransCrossFade3dB"
                ET.SubElement(eff, "effecttype").text = "transition"
                ET.SubElement(eff, "mediatype").text = "audio" if t.kind == "audio" else "video"
            ci = ET.SubElement(tr, "clipitem", id=clip_xml_ids[c.id])
            m = media.get(c.media_id, {})
            ET.SubElement(ci, "name").text = m.get("filename", "clip")
            ET.SubElement(ci, "enabled").text = "TRUE"
            ET.SubElement(ci, "duration").text = str(_frames(m.get("duration_s") or c.out_point, fpsf))
            _rate(ci, fps)
            crossfade_in = x is not None and x.type in cgproj.OVERLAP_TRANSITIONS
            y = tout.get(c.id)
            crossfade_out = y is not None and y.type in cgproj.OVERLAP_TRANSITIONS
            ET.SubElement(ci, "start").text = "-1" if crossfade_in else str(_frames(c.start, fpsf))
            ET.SubElement(ci, "end").text = "-1" if crossfade_out else str(_frames(c.end, fpsf))
            ET.SubElement(ci, "in").text = str(_frames(c.in_point, fpsf))
            ET.SubElement(ci, "out").text = str(_frames(c.in_point + c.duration * c.props.speed, fpsf))
            file_el(ci, c.media_id)
            filt = []
            if abs(c.props.speed - 1) > 1e-3:
                filt.append(("Time Remap", "timeremap", "speed", f"{c.props.speed * 100:.2f}"))
            if t.kind == "audio" and abs(c.props.volume - 1) > 1e-3:
                filt.append(("Audio Levels", "audiolevels", "level", f"{c.props.volume:.4f}"))
            if t.kind != "audio" and c.props.opacity < 1:
                filt.append(("Opacity", "opacity", "opacity", f"{c.props.opacity * 100:.1f}"))
            for name, eid, pid, val in filt:
                eff = ET.SubElement(ET.SubElement(ci, "filter"), "effect")
                ET.SubElement(eff, "name").text = name
                ET.SubElement(eff, "effectid").text = eid
                prm = ET.SubElement(eff, "parameter")
                ET.SubElement(prm, "parameterid").text = pid
                ET.SubElement(prm, "value").text = val
            if c.link and len(by_link.get(c.link, [])) > 1:
                for other in by_link[c.link]:
                    ln = ET.SubElement(ci, "link")
                    ET.SubElement(ln, "linkclipref").text = clip_xml_ids[other]
        ET.SubElement(tr, "enabled").text = "FALSE" if (t.hidden or (t.muted and t.kind == "audio")) else "TRUE"
        ET.SubElement(tr, "locked").text = "TRUE" if t.locked else "FALSE"
    if skipped:
        root.append(ET.Comment(f" {skipped} title/adjustment clip(s) are Coregrow-only and were not exported "))
    ET.indent(root)
    return b'<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n' + ET.tostring(root, encoding="utf-8")


def to_edl(doc: cgproj.CgProj, media: Dict[str, dict]) -> str:
    """CMX3600: the lowest video track, with its linked audio as AA, record times from 01:00:00:00."""
    fps = doc.timeline.fps
    vtracks = [t for t in doc.tracks if t.kind == "video"]
    lines = [f"TITLE: {doc.timeline.name[:60]}", "FCM: NON-DROP FRAME", ""]
    if not vtracks:
        return "\n".join(lines) + "\n"
    t = vtracks[0]
    linked_audio = {c.link for tr in doc.tracks if tr.kind == "audio" for c in tr.clips if c.link}
    tin = {x.to_clip: x for x in t.transitions}
    tout = {x.from_clip: x for x in t.transitions if x.type in cgproj.OVERLAP_TRANSITIONS}
    starts = {c.id: c.start for c in t.clips}
    rec_base = 3600.0
    n = 0
    prev = None
    for c in sorted(t.clips, key=lambda c: c.start):
        m = media.get(c.media_id, {})
        reel = re.sub(r"[^A-Za-z0-9]", "", Path(m.get("filename", "AX")).stem)[:8].upper() or "AX"
        trk = "AA/V" if c.link in linked_audio else "V"
        # an event ends where the dissolve into the next shot starts; the dissolve event carries the overlap
        rec_end = starts[tout[c.id].to_clip] if c.id in tout else c.end
        src_in, src_out = c.in_point, c.in_point + (rec_end - c.start) * c.props.speed
        x = tin.get(c.id)
        n += 1
        if x and x.type in cgproj.OVERLAP_TRANSITIONS and prev is not None:
            pm = media.get(prev.media_id, {})
            preel = re.sub(r"[^A-Za-z0-9]", "", Path(pm.get("filename", "AX")).stem)[:8].upper() or "AX"
            p_at = prev.in_point + (c.start - prev.start) * prev.props.speed
            lines.append(f"{n:03d}  {preel:<8} {trk:<5} C        {seconds_to_tc(p_at, fps)} {seconds_to_tc(p_at, fps)} "
                         f"{seconds_to_tc(rec_base + c.start, fps)} {seconds_to_tc(rec_base + c.start, fps)}")
            lines.append(f"{n:03d}  {reel:<8} {trk:<5} D    {round(x.duration * _fps_float(fps)):03d} {seconds_to_tc(src_in, fps)} "
                         f"{seconds_to_tc(src_out, fps)} {seconds_to_tc(rec_base + c.start, fps)} {seconds_to_tc(rec_base + rec_end, fps)}")
        else:
            lines.append(f"{n:03d}  {reel:<8} {trk:<5} C        {seconds_to_tc(src_in, fps)} {seconds_to_tc(src_out, fps)} "
                         f"{seconds_to_tc(rec_base + c.start, fps)} {seconds_to_tc(rec_base + rec_end, fps)}")
        if abs(c.props.speed - 1) > 1e-3:
            lines.append(f"M2   {reel:<8}       {c.props.speed * _fps_float(fps):05.1f}                {seconds_to_tc(src_in, fps)}")
        lines.append(f"* FROM CLIP NAME: {m.get('filename', '')}")
        lines.append("")
        prev = c
    return "\n".join(lines) + "\n"


def tc_offset_seconds(timecode: Optional[str], fps: Optional[str]) -> Optional[float]:
    if not timecode or not fps:
        return None
    try:
        return tc_to_seconds(timecode, fps)
    except (ValueError, ZeroDivisionError):
        return None
