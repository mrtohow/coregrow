"""AI editor: transcripts (word timings), pauses, beats, subject tracking for reframing, best-moment highlights.

Results are cached on the media file (analysis JSON), so each file is analysed once.
Transcripts run on this computer (or OpenAI when its key is saved); subject tracking uses the AI provider; pauses and beats run locally with FFmpeg.
"""
import subprocess
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.common import get_owned
from app.config import get_settings
from app.db import get_db
from app.deps import current_user, require_role
from app.models import MediaFile, Project, Timeline, User
from app.services import autoedit, cgproj, speech
from app.services.storage import ensure_local

router = APIRouter(tags=["ai-editor"])


def _ai(fn, *a, **k):
    from app.agents import llm
    try:
        return fn(*a, **k)
    except llm.AINotConfigured as exc:  # names the missing key (OpenAI for transcripts, the chosen provider for text AI)
        raise HTTPException(400, str(exc) or "Add your AI key in Settings → AI & connections.")
    except llm.AIError as exc:
        raise HTTPException(502, str(exc))


def _cache(db: Session, m: MediaFile, key: str, value: Any) -> Any:
    m.analysis = {**(m.analysis or {}), key: value}  # reassign so the JSON column is saved
    db.commit()
    return value


def _has_audio(m: MediaFile) -> bool:
    return m.kind == "audio" or bool((m.audio or {}).get("codec"))


def _src(m: MediaFile) -> str:
    return ensure_local(m.storage_key, f"src/{m.id}")


# --------------------------------------------------------------------------- synchronize (Premiere's Synchronize)
class SyncIn(BaseModel):
    reference: str
    others: List[str] = Field(..., min_length=1, max_length=50)
    method: str = Field("audio", pattern="^(audio|timecode)$")


@router.post("/media/sync")
def sync_offsets(body: SyncIn, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """For each other file: seconds to add to its source time to reach the same moment in the reference."""
    from app.services import sync
    ref = get_owned(db, MediaFile, body.reference, user.id)
    others = [get_owned(db, MediaFile, i, user.id) for i in dict.fromkeys(body.others) if i != body.reference]
    out: Dict[str, Any] = {}
    if body.method == "timecode":
        for o in others:
            try:
                out[o.id] = {"offset": sync.timecode_offset((ref.probe or {}).get("timecode"), ref.fps,
                                                            (o.probe or {}).get("timecode"), o.fps), "confidence": 1.0}
            except sync.SyncError as e:
                bad = ref if not (ref.probe or {}).get("timecode") else o
                out[o.id] = {"error": f"{bad.filename} {e}"}
        return {"offsets": out}
    if not _has_audio(ref):
        raise HTTPException(400, f"{ref.filename} has no sound to synchronize by")
    try:
        ref_audio = sync.load_audio(_src(ref))
    except sync.SyncError as e:
        raise HTTPException(400, f"{ref.filename} {e}")
    for o in others:
        try:
            if not _has_audio(o):
                raise sync.SyncError("has no sound to synchronize by")
            off, conf = sync.audio_offset(ref_audio, sync.load_audio(_src(o)))
            out[o.id] = {"offset": round(off, 5), "confidence": round(conf, 3)}
        except sync.SyncError as e:
            out[o.id] = {"error": f"{o.filename} {e}"}
    return {"offsets": out}


# --------------------------------------------------------------------------- transcripts
class TranscribeIn(BaseModel):
    language: Optional[str] = Field(None, max_length=10)
    force: bool = False


def transcript_for(db: Session, m: MediaFile, language: Optional[str] = None, force: bool = False) -> Dict[str, Any]:
    tr = (m.analysis or {}).get("transcript")
    if tr and not force and (not language or tr.get("language") == language):
        return tr
    if not _has_audio(m):
        raise HTTPException(400, f"{m.filename} has no sound to transcribe")
    tr = _ai(speech.transcribe_file, _src(m), m.duration_s or 0, language)
    return _cache(db, m, "transcript", tr)


@router.get("/media/{media_id}/transcript")
def get_transcript(media_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    m = get_owned(db, MediaFile, media_id, user.id)
    tr = (m.analysis or {}).get("transcript")
    if not tr:
        raise HTTPException(404, "Not transcribed yet")
    return tr


@router.post("/media/{media_id}/transcript")
def make_transcript(media_id: str, body: TranscribeIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    m = get_owned(db, MediaFile, media_id, user.id)
    return transcript_for(db, m, body.language, body.force)


# --------------------------------------------------------------------------- pauses and beats (local)
@router.get("/media/{media_id}/silences")
def silences(media_id: str, threshold_db: float = Query(-35, ge=-70, le=-10), min_s: float = Query(0.5, ge=0.1, le=10),
             db: Session = Depends(get_db), user: User = Depends(current_user)):
    m = get_owned(db, MediaFile, media_id, user.id)
    if not _has_audio(m):
        raise HTTPException(400, f"{m.filename} has no sound")
    key = f"{threshold_db:g}:{min_s:g}"
    cached = (m.analysis or {}).get("silences") or {}
    if key in cached:
        return {"silences": cached[key]}
    found = speech.detect_silences(_src(m), threshold_db, min_s)
    found = [[a, b if b is not None else m.duration_s] for a, b in found]
    _cache(db, m, "silences", {**cached, key: found})
    return {"silences": found}


@router.get("/media/{media_id}/beats")
def beats(media_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    m = get_owned(db, MediaFile, media_id, user.id)
    if not _has_audio(m):
        raise HTTPException(400, f"{m.filename} has no sound")
    b = (m.analysis or {}).get("beats")
    if b is None:
        try:
            b = autoedit.detect_beats(_src(m))
        except RuntimeError as exc:
            raise HTTPException(422, str(exc))
        _cache(db, m, "beats", b)
    return b


# --------------------------------------------------------------------------- subject tracking (auto reframe)
TRACK_FRAMES = 60  # at most this many frames per clip are looked at
BATCH = 10


def _frame(path: str, t: float) -> Optional[bytes]:
    r = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", f"{t:.2f}", "-i", path,
                        "-frames:v", "1", "-vf", "scale=384:-2", "-f", "image2", "-c:v", "mjpeg", "-q:v", "6", "-"],
                       capture_output=True, timeout=60)
    return r.stdout if r.returncode == 0 and r.stdout else None


@router.post("/media/{media_id}/subject-track")
def subject_track(media_id: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Where the main subject (usually a face) is across the clip: [{t, x, y}] with x/y as 0..1 of the frame."""
    from app.agents import llm
    m = get_owned(db, MediaFile, media_id, user.id)
    if m.kind != "video" or not m.duration_s:
        raise HTTPException(400, "Auto reframe works on video clips")
    cached = (m.analysis or {}).get("subject_track")
    if cached:
        return {"points": cached}
    path = ensure_local(m.proxy_key, f"proxy/{m.id}") if m.proxy_key else _src(m)
    step = max(1.0, m.duration_s / TRACK_FRAMES)
    times = [round(min(m.duration_s - 0.05, i * step + 0.05), 2) for i in range(int(m.duration_s / step) + 1)]
    schema = {"type": "object", "properties": {"frames": {"type": "array", "items": {"type": "object", "properties": {
        "i": {"type": "integer"}, "found": {"type": "boolean"}, "x": {"type": "number"}, "y": {"type": "number"}},
        "required": ["i", "found", "x", "y"]}}}, "required": ["frames"]}
    points: List[Dict[str, float]] = []
    for b in range(0, len(times), BATCH):
        ts = times[b:b + BATCH]
        imgs, idx = [], []
        for i, t in enumerate(ts):
            f = _frame(path, t)
            if f:
                imgs.append(f)
                idx.append(i)
        if not imgs:
            continue
        r = _ai(llm.complete_json,
                "You locate the main subject in video frames for automatic vertical reframing. The subject is the person "
                "speaking or the face nearest the camera; if there is no person, the most important object.",
                f"There are {len(imgs)} frames, numbered 0 to {len(imgs) - 1} in order. For each frame give the centre of the "
                "main subject's face (or the subject) as x and y between 0 and 1 (0,0 = top-left). found=false if nothing.",
                schema, name="subject_track", images=imgs)
        for f in r["data"].get("frames", []):
            if f.get("found") and 0 <= int(f.get("i", -1)) < len(idx):
                points.append({"t": ts[idx[int(f["i"])]], "x": min(1.0, max(0.0, float(f["x"]))), "y": min(1.0, max(0.0, float(f["y"])))})
    points.sort(key=lambda p: p["t"])
    if not points:
        raise HTTPException(422, "No subject was found in this clip")
    _cache(db, m, "subject_track", points)
    return {"points": points}


# --------------------------------------------------------------------------- best moments
class HighlightsIn(BaseModel):
    count: int = Field(3, ge=1, le=10)
    min_s: float = Field(15, ge=5, le=120)
    max_s: float = Field(60, ge=10, le=180)
    vertical: bool = True
    captions: bool = True
    language: Optional[str] = Field(None, max_length=10)


def _timeline(db: Session, tid: str, user: User) -> Timeline:
    tl = db.get(Timeline, tid)
    if not tl or db.get(Project, tl.project_id).owner_id != user.id:
        raise HTTPException(404, "Timeline not found")
    return tl


@router.post("/timelines/{tid}/highlights")
def highlights(tid: str, body: HighlightsIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Find the best moments in a talking video and make each one its own (vertical) timeline, ready for Shorts / Reels."""
    from app.agents import llm
    if body.max_s < body.min_s:
        raise HTTPException(422, "The longest clip must be at least as long as the shortest")
    tl = _timeline(db, tid, user)
    doc = cgproj.to_document(db, tl)
    trs = {}
    for c in speech.dialogue_clips(doc):
        m = db.get(MediaFile, c.media_id) if c.media_id else None
        if m and m.owner_id == user.id and _has_audio(m) and m.id not in trs:
            trs[m.id] = transcript_for(db, m, body.language)
    words = speech.timeline_words(doc, trs)
    if len(words) < 30:
        raise HTTPException(422, "There isn't enough speech on this timeline to find highlights")
    lines = speech.transcript_lines(words)
    text = "\n".join(f"[{l['s']:.1f}-{l['e']:.1f}] {l['text']}" for l in lines)[:60000]
    schema = {"type": "object", "properties": {"moments": {"type": "array", "items": {"type": "object", "properties": {
        "title": {"type": "string"}, "start": {"type": "number"}, "end": {"type": "number"}, "hook": {"type": "string"},
        "why": {"type": "string"}, "score": {"type": "integer"}}, "required": ["title", "start", "end", "hook", "why", "score"]}}},
        "required": ["moments"]}
    r = _ai(llm.complete_json,
            "You are a short-form video editor. You pick self-contained moments from long videos that work as Shorts, "
            "Reels and TikToks: a strong hook in the first seconds, one clear idea, a satisfying ending. Use only the "
            "transcript; never invent content.",
            f"Transcript with timeline seconds:\n{text}\n\nPick the {body.count} best moments, each {body.min_s:.0f}-{body.max_s:.0f} "
            "seconds long, not overlapping, starting and ending on whole sentences. Give a short title, the opening hook line, "
            "why it works, and a score from 1 to 10.", schema, name="highlights")
    moments = []
    for mo in sorted(r["data"].get("moments", []), key=lambda x: -int(x.get("score", 0)))[:body.count]:
        a, b = speech.snap_moment(lines, float(mo["start"]), float(mo["end"]))
        b = min(b, a + body.max_s + 2, doc.duration())
        if b - a < 3 or any(a < x["end"] and b > x["start"] for x in moments):
            continue
        moments.append({**mo, "start": round(a, 2), "end": round(b, 2)})
    if not moments:
        raise HTTPException(422, "No usable moments were found")
    created = []
    for i, mo in enumerate(sorted(moments, key=lambda x: x["start"])):
        new = speech.cut_range(doc, mo["start"], mo["end"])
        if body.captions:
            cw = [w for w in words if mo["start"] <= w["s"] < mo["end"]]
            new.captions = speech.words_to_captions([{**w, "s": w["s"] - mo["start"], "e": min(w["e"], mo["end"]) - mo["start"]} for w in cw],
                                                    max_words=3)
            new.caption_style = cgproj.CaptionStyle(preset="highlight", size=72, uppercase=True, position="center")
            new.export.burn_captions = True
        if body.vertical:
            new = autoedit.social_version(new, "reels_tiktok_shorts") if body.max_s <= 60 else _vertical(new)
        name = f"Highlight {i + 1}: {mo['title']}"[:120]
        t2 = Timeline(project_id=tl.project_id, name=name, width=new.timeline.width, height=new.timeline.height, fps=new.timeline.fps)
        db.add(t2)
        db.flush()
        new.timeline.name = name
        cgproj.apply_document(db, t2, new, user.id)
        created.append({"timeline_id": t2.id, "name": name, **{k: mo[k] for k in ("title", "start", "end", "hook", "why", "score")}})
    db.commit()
    return {"highlights": created}


def _vertical(doc: cgproj.CgProj) -> cgproj.CgProj:
    new = doc.model_copy(deep=True)
    short = min(doc.timeline.width, doc.timeline.height)
    new.timeline.width, new.timeline.height = short, int(short * 16 / 9) // 2 * 2
    new.export = cgproj.ExportSettings(**{**doc.export.model_dump(), "aspect": "9:16", "resolution": "source"})
    for t in new.tracks:
        for c in t.clips:
            if t.kind == "video":
                c.props.transform.fit = "fill"
    return new
