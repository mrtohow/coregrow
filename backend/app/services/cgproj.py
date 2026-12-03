"""The native Coregrow project format (.cgproj).

A .cgproj file is a versioned JSON document holding *instructions* — tracks, clips, trims,
effects, transitions, keyframes, colour grades, captions, audio and export settings — plus
references (id + SHA-256) to the original media. Media is never embedded or flattened, so
any decision can be changed and the video re-rendered later.

The database stores the same structure normalised (timelines / timeline_tracks /
timeline_clips / effects / transitions); this module converts between the two.
"""
import uuid
from typing import Any, Dict, List, Literal, Optional, Tuple

from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy.orm import Session

from app.models import Effect, MediaFile, Project, Timeline, TimelineClip, TimelineTrack, TimelineVersion, Transition

FORMAT_VERSION = 2  # v2: graphics/adjustment tracks, solo/hide/groups, linked A/V, speed, audio FX, masks
EFFECT_TYPES = {"blur", "sharpen", "vignette", "denoise", "stabilise", "grain", "black_white", "lut", "speed_ramp_note", "chroma_key"}
TRANSITION_TYPES = {"crossfade", "dip_to_black", "dip_to_white",
                    "slide_left", "slide_right", "slide_up", "slide_down", "push_left", "push_right", "push_up", "push_down",
                    "wipe_left", "wipe_right", "wipe_up", "wipe_down", "circle_open", "zoom_in", "whip_left", "whip_right"}
# transitions where the next clip starts early and plays over the end of this one (all but the dips)
OVERLAP_TRANSITIONS = TRANSITION_TYPES - {"dip_to_black", "dip_to_white"}
KEYFRAME_PROPS = ("volume", "x", "y", "scale", "rotation", "opacity")


class Keyframe(BaseModel):
    t: float = Field(ge=0)  # seconds relative to clip start
    v: float


class Wheel(BaseModel):
    """One colour wheel: a colour push (r, g, b) plus its master ring (y), each -1..1."""
    r: float = Field(0, ge=-1, le=1)
    g: float = Field(0, ge=-1, le=1)
    b: float = Field(0, ge=-1, le=1)
    y: float = Field(0, ge=-1, le=1)


class Wheels(BaseModel):
    """Primary wheels: lift (shadows), gamma (midtones), gain (highlights), offset (everything)."""
    lift: Wheel = Wheel()
    gamma: Wheel = Wheel()
    gain: Wheel = Wheel()
    offset: Wheel = Wheel()


class Grade(BaseModel):
    input_profile: Optional[str] = None  # override; otherwise the media file's confirmed profile
    exposure: float = Field(0, ge=-4, le=4)  # stops
    temperature: float = Field(0, ge=-100, le=100)
    tint: float = Field(0, ge=-100, le=100)
    contrast: float = Field(0, ge=-100, le=100)
    saturation: float = Field(0, ge=-100, le=100)
    highlights: float = Field(0, ge=-100, le=100)
    shadows: float = Field(0, ge=-100, le=100)
    skin_tone: float = Field(0, ge=-100, le=100)
    gamma: float = Field(1.0, ge=0.2, le=5.0)  # midtones: >1 brighter, <1 darker (blacks/whites fixed)
    lut_id: Optional[str] = None  # owner LUT from the Brand Library (validated against input profile)
    wheels: Wheels = Wheels()


class Transform(BaseModel):
    x: float = 0.0  # pixels offset from centre in output space
    y: float = 0.0
    scale: float = Field(1.0, gt=0, le=8)
    rotation: float = Field(0.0, ge=-3600, le=3600)  # degrees, clockwise
    fit: Literal["fit", "fill", "stretch"] = "fit"  # fit = letterbox/pillarbox, fill = crop to fill frame, stretch = distort to the frame


TitleAnimIn = Literal["none", "fade", "slide_up", "slide_down", "slide_left", "slide_right", "pop", "zoom_out", "typewriter"]
TitleAnimOut = Literal["none", "fade", "slide_up", "slide_down", "slide_left", "slide_right", "pop", "zoom_out"]


class TextStyle(BaseModel):
    font: str = "Inter"
    font_style: Optional[str] = None  # Bold, Italic, Light... (fonts installed on this computer)
    size: int = Field(64, ge=8, le=400)
    color: str = "#FFFFFF"
    box: bool = False
    box_color: str = "#000000AA"
    box_radius: int = Field(12, ge=0, le=200)
    position: Literal["top", "center", "bottom", "lower_third"] = "lower_third"
    align: Literal["left", "center", "right"] = "center"
    uppercase: bool = False
    stroke: int = Field(0, ge=0, le=40)
    stroke_color: str = "#000000"
    shadow: bool = True
    glow: bool = False
    glow_color: str = "#22D3EE"
    sub: Optional[str] = None  # second, smaller line (a name's job title, a quote's author...)
    sub_color: Optional[str] = None
    sub_scale: float = Field(0.5, ge=0.2, le=1.5)
    sub_font_style: Optional[str] = None
    anim_in: TitleAnimIn = "none"
    anim_out: TitleAnimOut = "none"
    anim_duration: float = Field(0.5, ge=0.05, le=5)


class EffectDoc(BaseModel):
    type: str
    params: Dict[str, Any] = {}
    enabled: bool = True

    @field_validator("type")
    @classmethod
    def known(cls, v):
        if v not in EFFECT_TYPES:
            raise ValueError(f"Unknown effect '{v}'")
        return v


class Mask(BaseModel):
    """Shape mask in clip-frame coordinates (0..1). Rendered as a feathered alpha matte."""
    shape: Literal["rectangle", "ellipse"] = "rectangle"
    x: float = Field(0.5, ge=0, le=1)  # centre
    y: float = Field(0.5, ge=0, le=1)
    w: float = Field(0.6, gt=0, le=2)
    h: float = Field(0.6, gt=0, le=2)
    feather: float = Field(0.02, ge=0, le=0.5)  # fraction of the clip's shorter side
    invert: bool = False


class EQ(BaseModel):
    low: float = Field(0, ge=-15, le=15)  # dB shelf at 100 Hz
    mid: float = Field(0, ge=-15, le=15)  # dB bell at 1 kHz
    high: float = Field(0, ge=-15, le=15)  # dB shelf at 8 kHz


class RampPoint(BaseModel):
    """One point of a speed ramp: `at` is the fraction (0..1) of the clip's source range played so far."""
    at: float = Field(ge=0, le=1)
    speed: float = Field(ge=0.1, le=16)


RAMP_SUBSTEPS = 8  # a change of speed between two points is played as this many eased steps


def _smoothstep(u: float) -> float:
    return u * u * (3 - 2 * u)


def ramp_steps(ramp: List["RampPoint"], src_len: float) -> List[tuple]:
    """Speed ramp as constant-speed steps (src_start, src_end, speed) in seconds of source from in_point.
    The frontend (lib/cgproj.ts rampSteps) uses exactly the same steps, so lengths agree everywhere."""
    pts = sorted(ramp, key=lambda p: p.at)
    out: List[tuple] = []

    def add(f0: float, f1: float, v: float):
        if f1 - f0 > 1e-9:
            out.append((f0 * src_len, f1 * src_len, v))

    add(0.0, pts[0].at, pts[0].speed)
    for a, b in zip(pts, pts[1:]):
        if abs(a.speed - b.speed) < 1e-9:
            add(a.at, b.at, a.speed)
            continue
        for k in range(RAMP_SUBSTEPS):
            u0, u1 = k / RAMP_SUBSTEPS, (k + 1) / RAMP_SUBSTEPS
            v = a.speed + (b.speed - a.speed) * _smoothstep((k + 0.5) / RAMP_SUBSTEPS)
            add(a.at + (b.at - a.at) * u0, a.at + (b.at - a.at) * u1, v)
    add(pts[-1].at, 1.0, pts[-1].speed)
    return out


class ClipProps(BaseModel):
    opacity: float = Field(1.0, ge=0, le=1)
    volume: float = Field(1.0, ge=0, le=4)
    gain_db: float = Field(0, ge=-24, le=24)
    eq: EQ = EQ()
    noise_reduction: float = Field(0, ge=0, le=100)  # 0 = off
    speed: float = Field(1.0, ge=0.1, le=16)  # <1 slow motion, >1 fast; audio keeps its pitch
    ramp: List[RampPoint] = []  # speed ramp (2+ points); replaces `speed` when set
    mask: Optional[Mask] = None
    fade_in: float = Field(0, ge=0)
    fade_out: float = Field(0, ge=0)
    transform: Transform = Transform()
    grade: Grade = Grade()
    keyframes: Dict[str, List[Keyframe]] = {}  # volume | x | y | scale | rotation | opacity
    freeze: bool = False  # hold the frame at in_point for the clip's length
    reverse: bool = False  # play the clip backwards
    text: Optional[str] = None
    style: TextStyle = TextStyle()
    label: Optional[str] = None


class ClipDoc(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    media_id: Optional[str] = None
    start: float = Field(ge=0)
    in_point: float = Field(0, ge=0)
    out_point: float = Field(gt=0)
    link: Optional[str] = None  # clips sharing a link id (video + its own audio) move/trim together
    props: ClipProps = ClipProps()
    effects: List[EffectDoc] = []

    @property
    def source_duration(self) -> float:
        return self.out_point - self.in_point

    @property
    def ramped(self) -> bool:
        return len(self.props.ramp) >= 2 and not self.props.freeze

    def ramp_steps(self) -> List[tuple]:
        return ramp_steps(self.props.ramp, self.source_duration)

    @property
    def duration(self) -> float:
        """Length on the timeline (source length divided by speed, or summed over a speed ramp)."""
        if self.ramped:
            return sum((b - a) / v for a, b, v in self.ramp_steps())
        return (self.out_point - self.in_point) / (self.props.speed or 1.0)

    @property
    def avg_speed(self) -> float:
        """Source seconds per timeline second (what other editors get for a ramped clip)."""
        return self.source_duration / self.duration if self.ramped else (self.props.speed or 1.0)

    @property
    def end(self) -> float:
        return self.start + self.duration

    @model_validator(mode="after")
    def check(self):
        if self.out_point <= self.in_point:
            raise ValueError("Clip out point must be after in point")
        if len(self.props.ramp) > 160:
            raise ValueError("A speed ramp can have at most 160 points")
        for k in self.props.keyframes:
            if k not in KEYFRAME_PROPS:
                raise ValueError(f"Keyframes are not supported for '{k}'")
        return self


class TransitionDoc(BaseModel):
    from_clip: str
    to_clip: str
    type: str = "crossfade"
    duration: float = Field(0.5, gt=0, le=5)

    @field_validator("type")
    @classmethod
    def known(cls, v):
        if v not in TRANSITION_TYPES:
            raise ValueError(f"Unknown transition '{v}'")
        return v


VISUAL_KINDS = ("video", "graphics")
MEDIA_KINDS = ("video", "graphics", "audio")


class TrackDoc(BaseModel):
    """Tracks are ordered bottom (index 0) to top. There is no fixed track limit."""
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    kind: Literal["video", "audio", "text", "graphics", "adjustment"]
    name: str = ""
    muted: bool = False  # audio: silent; visual: same as hidden (kept for v1 files)
    locked: bool = False
    hidden: bool = False
    solo: bool = False
    group: Optional[str] = None
    volume: float = Field(1.0, ge=0, le=4)
    role: Literal["", "dialogue", "music", "sfx"] = ""  # audio tracks: used for ducking
    duck: bool = False  # audio tracks: lower this track while a dialogue track is speaking
    duck_amount_db: float = Field(12, ge=3, le=30)
    clips: List[ClipDoc] = []
    transitions: List[TransitionDoc] = []

    @model_validator(mode="after")
    def no_overlap(self):
        clips = sorted(self.clips, key=lambda c: c.start)
        tr = {(t.from_clip, t.to_clip): t.duration for t in self.transitions}
        for a, b in zip(clips, clips[1:]):
            allowed = tr.get((a.id, b.id), 0.0)
            if b.start < a.end - allowed - 1e-3:
                raise ValueError(f"Clips overlap on track '{self.name or self.kind}' at {b.start:.2f}s")
        if self.kind in ("text", "adjustment") and any(c.media_id for c in self.clips):
            raise ValueError(f"{self.kind.title()} tracks cannot hold media clips")
        if self.kind in MEDIA_KINDS and any(not c.media_id for c in self.clips):
            raise ValueError("Video/graphics/audio clips need a media_id")
        return self

    @property
    def visible(self) -> bool:
        return not (self.hidden or (self.muted and self.kind != "audio"))


class CaptionWord(BaseModel):
    s: float = Field(ge=0)  # timeline seconds
    e: float = Field(ge=0)
    w: str = Field(max_length=100)


class Caption(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    text: str
    words: List[CaptionWord] = []  # word timings (auto captions): drive the word-by-word styles


class CaptionStyle(BaseModel):
    """How captions look in the preview and when burned into the export."""
    preset: Literal["classic", "highlight", "word", "box", "karaoke"] = "classic"
    font: str = Field("Inter", max_length=100)
    size: int = Field(56, ge=16, le=200)  # px at 1080p (scaled to the export)
    color: str = Field("#FFFFFF", pattern=r"^#[0-9A-Fa-f]{6}$")
    highlight: str = Field("#FACC15", pattern=r"^#[0-9A-Fa-f]{6}$")
    outline: str = Field("#000000", pattern=r"^#[0-9A-Fa-f]{6}$")
    box_color: str = Field("#000000", pattern=r"^#[0-9A-Fa-f]{6}$")
    position: Literal["bottom", "center", "top"] = "bottom"
    uppercase: bool = False


class ExportSettings(BaseModel):
    resolution: Literal["source", "3840x2160", "2560x1440", "1920x1080", "1280x720", "custom"] = "1920x1080"
    width: Optional[int] = Field(None, ge=128, le=8192)
    height: Optional[int] = Field(None, ge=128, le=8192)
    aspect: Literal["16:9", "9:16", "1:1", "4:5", "custom"] = "16:9"
    fps: Optional[str] = None  # None = timeline fps (which defaults to the source's)
    codec: Literal["h264", "hevc", "prores"] = "h264"
    prores_profile: Literal["proxy", "lt", "standard", "hq", "4444"] = "hq"
    quality: Literal["high", "very_high", "master"] = "very_high"
    bitrate_mbps: Optional[float] = Field(None, gt=0, le=2000)
    audio_codec: Literal["aac", "pcm"] = "aac"
    audio_bitrate_kbps: int = Field(320, ge=96, le=512)
    allow_upscale: bool = False  # must be explicit; output is then labelled "upscaled"
    burn_captions: bool = False
    loudness: Literal["off", "youtube", "podcast", "broadcast"] = "off"  # -14 / -16 / -23 LUFS
    gpu: Optional[bool] = None


class TimelineDoc(BaseModel):
    name: str = "Main"
    width: int = Field(1920, ge=128, le=8192)
    height: int = Field(1080, ge=128, le=8192)
    fps: str = "25/1"
    color_space: Literal["rec709"] = "rec709"
    version: int = 1

    @field_validator("fps")
    @classmethod
    def valid_fps(cls, v):
        from fractions import Fraction
        f = float(Fraction(v))
        if not 1 <= f <= 240:
            raise ValueError("fps out of range")
        return v


class Marker(BaseModel):
    t: float = Field(ge=0)
    label: str = Field("", max_length=200)
    color: str = Field("#FACC15", pattern=r"^#[0-9A-Fa-f]{6}$")


class CgProj(BaseModel):
    format: Literal["cgproj"] = "cgproj"
    format_version: int = FORMAT_VERSION
    project: Dict[str, Any] = {}
    timeline: TimelineDoc = TimelineDoc()
    tracks: List[TrackDoc] = []
    captions: List[Caption] = []
    markers: List[Marker] = []
    caption_style: CaptionStyle = CaptionStyle()
    export: ExportSettings = ExportSettings()
    media: Dict[str, Dict[str, Any]] = {}  # id -> reference info (filename, sha256, resolution...)

    def duration(self) -> float:
        return max((c.end for t in self.tracks for c in t.clips), default=0.0)

    def media_ids(self) -> List[str]:
        return sorted({c.media_id for t in self.tracks for c in t.clips if c.media_id})


# --------------------------------------------------------------------------- DB <-> document
def media_reference(m: MediaFile) -> Dict[str, Any]:
    return {"filename": m.filename, "sha256": m.sha256, "kind": m.kind, "width": m.width, "height": m.height,
            "fps": m.fps, "duration_s": m.duration_s, "color_profile": m.color_profile,
            "color_profile_source": m.color_profile_source, "bit_depth": m.bit_depth, "video_codec": m.video_codec,
            "has_audio": bool((m.audio or {}).get("codec")) or m.kind == "audio"}


def to_document(db: Session, timeline: Timeline) -> CgProj:
    project = db.get(Project, timeline.project_id)
    tracks = []
    for t in timeline.tracks:
        clips = [ClipDoc(id=c.id, media_id=c.media_file_id, start=c.start, in_point=c.in_point, out_point=c.out_point,
                         link=c.link_group, props=ClipProps(**(c.properties or {})),
                         effects=[EffectDoc(type=e.type, params=e.params, enabled=e.enabled) for e in c.effects])
                 for c in t.clips]
        trs = [TransitionDoc(from_clip=x.from_clip_id, to_clip=x.to_clip_id, type=x.type, duration=x.duration) for x in t.transitions]
        st = t.settings or {}
        tracks.append(TrackDoc(id=t.id, kind=t.kind, name=t.name, muted=t.muted, locked=t.locked, hidden=bool(t.hidden),
                               solo=bool(t.solo), group=t.group_name, volume=t.volume, role=st.get("role", ""),
                               duck=bool(st.get("duck")), duck_amount_db=st.get("duck_amount_db", 12),
                               clips=clips, transitions=trs))
    doc = CgProj(
        project={"id": project.id, "name": project.name} if project else {},
        timeline=TimelineDoc(name=timeline.name, width=timeline.width, height=timeline.height, fps=timeline.fps,
                             color_space=timeline.color_space, version=timeline.version),
        tracks=tracks,
        captions=[Caption(**c) for c in (timeline.captions or [])],
        markers=[Marker(**m) for m in ((timeline.meta or {}).get("markers") or [])],
        caption_style=CaptionStyle(**((timeline.meta or {}).get("caption_style") or {})),
        export=ExportSettings(**(timeline.export_settings or {})),
    )
    ids = doc.media_ids()
    if ids:
        for m in db.query(MediaFile).filter(MediaFile.id.in_(ids)).all():
            doc.media[m.id] = media_reference(m)
    return doc


def _keep_id(value: str) -> str:
    """Keep client ids stable across saves (so the editor's selection survives) when they are UUIDs."""
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError):
        return str(uuid.uuid4())


class VersionConflict(Exception):
    pass


def validate_media(db: Session, doc: CgProj, owner_id: str) -> Dict[str, MediaFile]:
    ids = doc.media_ids()
    found = {m.id: m for m in db.query(MediaFile).filter(MediaFile.id.in_(ids), MediaFile.owner_id == owner_id).all()} if ids else {}
    missing = [i for i in ids if i not in found]
    if missing:
        raise ValueError(f"Unknown media referenced: {', '.join(missing[:5])}")
    for t in doc.tracks:
        for c in t.clips:
            if not c.media_id:
                continue
            m = found[c.media_id]
            if m.duration_s and m.kind in ("video", "audio", "render") and not c.props.freeze and c.out_point > m.duration_s + 0.05:
                raise ValueError(f"Clip trims past the end of '{m.filename}' ({m.duration_s:.2f}s)")
            if t.kind == "audio" and m.kind not in ("video", "audio", "render"):
                raise ValueError(f"'{m.filename}' has no audio")
            if t.kind == "audio" and m.kind in ("video", "render") and not (m.audio or {}).get("codec"):
                raise ValueError(f"'{m.filename}' has no audio stream")
            if t.kind in VISUAL_KINDS and m.kind not in ("video", "image", "render"):
                raise ValueError(f"'{m.filename}' is not visual media")
    return found


def apply_document(db: Session, timeline: Timeline, doc: CgProj, owner_id: str, expected_version: Optional[int] = None) -> Timeline:
    """Replace the timeline's contents with the document (single transaction, optimistic lock)."""
    if expected_version is not None and expected_version != timeline.version:
        raise VersionConflict(f"Timeline was changed elsewhere (server v{timeline.version}, yours v{expected_version})")
    validate_media(db, doc, owner_id)

    for t in list(timeline.tracks):
        db.delete(t)
    db.flush()

    timeline.name = doc.timeline.name
    timeline.width, timeline.height, timeline.fps = doc.timeline.width, doc.timeline.height, doc.timeline.fps
    timeline.captions = [c.model_dump() for c in doc.captions]
    timeline.export_settings = doc.export.model_dump()
    timeline.meta = {**(timeline.meta or {}), "markers": [m.model_dump() for m in sorted(doc.markers, key=lambda m: m.t)],
                     "caption_style": doc.caption_style.model_dump()}
    timeline.version = (timeline.version or 0) + 1

    id_map: Dict[str, str] = {}
    for idx, td in enumerate(doc.tracks):
        track = TimelineTrack(id=_keep_id(td.id), timeline_id=timeline.id, kind=td.kind, index=idx, name=td.name or f"{td.kind.title()} {idx + 1}",
                              muted=td.muted, locked=td.locked, hidden=td.hidden, solo=td.solo, group_name=td.group,
                              volume=td.volume,
                              settings={"role": td.role, "duck": td.duck, "duck_amount_db": td.duck_amount_db})
        db.add(track)
        db.flush()
        for cd in td.clips:
            clip = TimelineClip(id=_keep_id(cd.id), track_id=track.id, media_file_id=cd.media_id, start=cd.start, in_point=cd.in_point,
                                out_point=cd.out_point, link_group=_keep_id(cd.link) if cd.link else None,
                                properties=cd.props.model_dump())
            db.add(clip)
            db.flush()
            id_map[cd.id] = clip.id
            for order, e in enumerate(cd.effects):
                db.add(Effect(clip_id=clip.id, type=e.type, params=e.params, enabled=e.enabled, order=order))
        for tr in td.transitions:
            if tr.from_clip in id_map and tr.to_clip in id_map:
                db.add(Transition(track_id=track.id, from_clip_id=id_map[tr.from_clip], to_clip_id=id_map[tr.to_clip],
                                  type=tr.type, duration=tr.duration))
    db.flush()
    db.refresh(timeline)
    return timeline


def default_timeline_settings(media: List[MediaFile]) -> Tuple[int, int, str]:
    """New timelines inherit resolution and *exact* frame rate from the first video clip."""
    for m in media:
        if m.kind == "video" and m.width and m.height and m.fps:
            return m.width, m.height, m.fps
    return 1920, 1080, "25/1"


KEEP_AUTOSAVES = 50
KEEP_VERSIONS = 300


def snapshot_version(db: Session, timeline: Timeline, reason: str) -> TimelineVersion:
    """Store the saved document as a version. Autosaves are pruned to the newest KEEP_AUTOSAVES."""
    db.flush()
    doc = to_document(db, timeline)
    v = TimelineVersion(timeline_id=timeline.id, version=timeline.version, reason=reason, document=doc.model_dump(),
                        summary={"tracks": len(doc.tracks), "clips": sum(len(t.clips) for t in doc.tracks),
                                 "duration_s": round(doc.duration(), 2),
                                 "settings": f"{doc.timeline.width}x{doc.timeline.height} @ {doc.timeline.fps}"})
    db.add(v)
    db.flush()
    for kind, keep in (("autosave", KEEP_AUTOSAVES), (None, KEEP_VERSIONS)):
        q = db.query(TimelineVersion).filter(TimelineVersion.timeline_id == timeline.id)
        if kind:
            q = q.filter(TimelineVersion.reason == kind)
        old = q.order_by(TimelineVersion.created_at.desc()).offset(keep).all()
        for o in old:
            db.delete(o)
    return v
