"""Resumable chunked uploads, media library, colour-profile confirmation, secure downloads."""
import math
import shutil
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.jsonsafe import finite
from app.api.common import get_owned, ser
from app.config import get_settings
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import MediaFile, Project, TimelineClip, UploadSession, User
from app.services import color
from app.services.media import in_project, ingest_file, quota_for, safe_name, storage_used, validate_filename
from app.services.storage import ensure_local, get_storage, verify_download
from app.worker import enqueue

router = APIRouter(tags=["media"])


def _chunk_dir(session_id: str) -> Path:
    return Path(get_settings().work_dir) / "uploads" / session_id


class UploadInit(BaseModel):
    filename: str = Field(min_length=1, max_length=400)
    size_bytes: int = Field(gt=0)
    project_id: Optional[str] = None


def media_out(m: MediaFile) -> dict:
    d = ser(m, exclude=("probe",))
    st = get_storage()
    d["thumbnail_url"] = st.signed_url(m.thumbnail_key, 3600) if m.thumbnail_key else None
    d["proxy_url"] = st.signed_url(m.proxy_key, 3600) if m.proxy_key else None
    d["color_profile_label"] = color.PROFILES.get(m.color_profile, m.color_profile)
    # audio files play natively in browsers: preview from the untouched original (short-lived signed URL)
    d["audio_url"] = st.signed_url(m.storage_key, 3600) if m.kind == "audio" and m.storage_key else None
    d["has_waveform"] = bool((m.audio or {}).get("waveform_key"))
    # proxies off: the monitor plays the original when this computer's browser engine shows it correctly
    # (8-bit 4:2:0 H.264/HEVC, not log footage, which only the proxy shows converted to Rec.709)
    d["original_url"] = st.signed_url(m.storage_key, 3600) if m.kind in ("video", "render") and m.storage_key else None
    d["original_playable"] = bool(d["original_url"] and (m.video_codec or "").lower() in ("h264", "hevc")
                                  and (m.bit_depth or 8) <= 8 and (m.chroma or "420") == "420"
                                  and m.color_profile not in color.LOG_PROFILES)
    d["timecode"] = (m.probe or {}).get("timecode")
    d["detected"] = {  # what the editor shows on import
        "type": m.kind, "resolution": f"{m.width}x{m.height}" if m.width else None, "frame_rate": m.fps,
        "duration_s": m.duration_s, "video_codec": m.video_codec, "audio_codec": (m.audio or {}).get("codec"),
        "audio_channels": (m.audio or {}).get("channels"), "channel_layout": (m.audio or {}).get("channel_layout"),
        "sample_rate": (m.audio or {}).get("sample_rate"), "bit_depth": m.bit_depth, "chroma": m.chroma,
        "colour_profile": m.color_profile, "colour_profile_source": m.color_profile_source,
        "camera": {k: v for k, v in (m.camera or {}).items() if k in ("manufacturer", "model", "gamma", "primaries", "capture_fps")},
    }
    return finite(d)


@router.post("/uploads")
def init_upload(body: UploadInit, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    s = get_settings()
    try:
        validate_filename(body.filename)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if body.size_bytes > s.max_upload_bytes:
        raise HTTPException(413, f"File exceeds the {s.max_upload_bytes // 1024**3} GB upload limit")
    used, quota = storage_used(db, user.id), quota_for(user)
    if used + body.size_bytes > quota:
        raise HTTPException(507, f"Storage quota exceeded: {used / 1024**3:.1f} GB of {quota / 1024**3:.0f} GB used. "
                                 "Delete unused media or raise STORAGE_QUOTA_BYTES.")
    if body.project_id:
        get_owned(db, Project, body.project_id, user.id)
    us = UploadSession(owner_id=user.id, project_id=body.project_id, filename=safe_name(body.filename),
                       size_bytes=body.size_bytes, chunk_bytes=s.upload_chunk_bytes, received=[])
    db.add(us)
    db.commit()
    _chunk_dir(us.id).mkdir(parents=True, exist_ok=True)
    return {"upload_id": us.id, "chunk_bytes": us.chunk_bytes, "total_chunks": math.ceil(us.size_bytes / us.chunk_bytes)}


@router.get("/uploads/{upload_id}")
def upload_status(upload_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    us = get_owned(db, UploadSession, upload_id, user.id)
    return {"upload_id": us.id, "status": us.status, "received": sorted(us.received), "chunk_bytes": us.chunk_bytes,
            "total_chunks": math.ceil(us.size_bytes / us.chunk_bytes), "media_file_id": us.media_file_id}


@router.put("/uploads/{upload_id}/chunks/{index}")
async def upload_chunk(upload_id: str, index: int, request: Request, db: Session = Depends(get_db),
                       user: User = Depends(require_role("editor"))):
    us = get_owned(db, UploadSession, upload_id, user.id)
    if us.status != "open":
        raise HTTPException(409, "Upload is already finished")
    total = math.ceil(us.size_bytes / us.chunk_bytes)
    if not 0 <= index < total:
        raise HTTPException(400, "Chunk index out of range")
    expected = us.chunk_bytes if index < total - 1 else us.size_bytes - us.chunk_bytes * (total - 1)
    part = _chunk_dir(us.id) / f"{index:06d}.part"
    tmp = part.with_suffix(".tmp")
    n = 0
    with open(tmp, "wb") as fh:
        async for data in request.stream():
            n += len(data)
            if n > expected:
                tmp.unlink(missing_ok=True)
                raise HTTPException(400, "Chunk larger than expected")
            fh.write(data)
    if n != expected:
        tmp.unlink(missing_ok=True)
        raise HTTPException(400, f"Chunk size {n} does not match expected {expected}; resend it")
    tmp.replace(part)
    db.refresh(us)
    if index not in us.received:
        us.received = sorted(set(us.received) | {index})
    db.commit()
    return {"received": len(us.received), "total_chunks": total}


@router.post("/uploads/{upload_id}/complete")
def complete_upload(upload_id: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    us = get_owned(db, UploadSession, upload_id, user.id)
    total = math.ceil(us.size_bytes / us.chunk_bytes)
    missing = [i for i in range(total) if i not in us.received]
    if missing:
        raise HTTPException(409, {"message": "Upload incomplete", "missing_chunks": missing[:100]})
    d = _chunk_dir(us.id)
    assembled = d / us.filename
    with open(assembled, "wb") as out:
        for i in range(total):
            with open(d / f"{i:06d}.part", "rb") as fh:
                shutil.copyfileobj(fh, out, 8 * 1024 * 1024)
    if assembled.stat().st_size != us.size_bytes:
        raise HTTPException(400, "Assembled file size mismatch; restart the upload")
    try:
        m = ingest_file(db, user.id, str(assembled), us.filename, us.project_id)
    except (ValueError, FileExistsError) as exc:
        raise HTTPException(400, str(exc))
    us.status, us.media_file_id = "completed", m.id
    audit(db, request, user.id, "media.upload", "media_file", m.id, filename=m.filename, size=m.size_bytes, sha256=m.sha256)
    db.commit()
    shutil.rmtree(d, ignore_errors=True)
    if m.status == "uploaded":
        enqueue("analyse", m.id)
    return media_out(m)


@router.get("/media")
def list_media(project_id: Optional[str] = None, kind: Optional[str] = None, db: Session = Depends(get_db),
               user: User = Depends(current_user)):
    q = db.query(MediaFile).filter(MediaFile.owner_id == user.id)
    if project_id:
        q = q.filter(in_project(project_id))
    if kind:
        q = q.filter(MediaFile.kind == kind)
    return [media_out(m) for m in q.order_by(MediaFile.created_at.desc()).limit(20000).all()]


@router.get("/media/storage")
def storage_usage(db: Session = Depends(get_db), user: User = Depends(current_user)):
    used, quota = storage_used(db, user.id), quota_for(user)
    from sqlalchemy import func
    by_kind = dict(db.query(MediaFile.kind, func.sum(MediaFile.size_bytes)).filter(MediaFile.owner_id == user.id)
                   .group_by(MediaFile.kind).all())
    return {"used_bytes": used, "quota_bytes": quota, "percent": round(100 * used / quota, 2) if quota else 0,
            "by_kind": {k: int(v or 0) for k, v in by_kind.items()}, "backend": get_settings().storage_backend}


@router.get("/media/{media_id}")
def get_media(media_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    m = get_owned(db, MediaFile, media_id, user.id)
    d = media_out(m)
    d["probe"] = m.probe
    return d


@router.get("/media/{media_id}/waveform")
def waveform(media_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    import json
    from fastapi.responses import Response
    m = get_owned(db, MediaFile, media_id, user.id)
    key = (m.audio or {}).get("waveform_key")
    if not key:
        raise HTTPException(404, "No waveform for this media (no audio, or analysis not finished)")
    path = ensure_local(key, f"wave/{m.id}")
    return Response(content=open(path, "rb").read(), media_type="application/json",
                    headers={"Cache-Control": "private, max-age=86400"})


class ColourIn(BaseModel):
    color_profile: str


@router.post("/media/{media_id}/color-profile")
def confirm_colour(media_id: str, body: ColourIn, request: Request, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    """The owner confirms the input colour profile (required when metadata is missing/suspect)."""
    if body.color_profile not in color.PROFILES or body.color_profile == "unknown":
        raise HTTPException(400, f"Choose one of: {', '.join(k for k in color.PROFILES if k != 'unknown')}")
    m = get_owned(db, MediaFile, media_id, user.id)
    # the preview proxy only differs between log and normal footage: don't rebuild it when that doesn't change
    rebuild = (m.color_profile in color.LOG_PROFILES) != (body.color_profile in color.LOG_PROFILES) or not m.proxy_key
    m.color_profile, m.color_profile_source = body.color_profile, "owner"
    audit(db, request, user.id, "media.color_profile_confirmed", "media_file", m.id, profile=body.color_profile)
    db.commit()
    if m.kind == "video" and rebuild:
        enqueue("analyse", m.id)  # rebuild proxy/analysis with the correct transform
    return media_out(m)


@router.post("/media/{media_id}/reanalyse")
def reanalyse(media_id: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    m = get_owned(db, MediaFile, media_id, user.id)
    enqueue("analyse", m.id)
    return {"queued": True}


@router.delete("/media/{media_id}")
def delete_media(media_id: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    m = get_owned(db, MediaFile, media_id, user.id)
    if db.query(TimelineClip).filter_by(media_file_id=m.id).first():
        raise HTTPException(409, "This media is used in a timeline; remove it from the edit first")
    st = get_storage()
    for k in (m.storage_key, m.proxy_key, m.thumbnail_key):
        if k:
            st.delete(k)
    audit(db, request, user.id, "media.delete", "media_file", m.id, filename=m.filename, sha256=m.sha256)
    db.delete(m)
    db.commit()
    return {"deleted": True}


@router.get("/media/{media_id}/download")
def download_link(media_id: str, request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    m = get_owned(db, MediaFile, media_id, user.id)
    audit(db, request, user.id, "media.download_link", "media_file", m.id)
    db.commit()
    return {"url": get_storage().signed_url(m.storage_key, 900, m.filename), "expires_in": 900}


@router.get("/files/download", include_in_schema=False)
def signed_download(key: str = Query(...), exp: int = Query(...), sig: str = Query(...)):
    """Serves local-storage files behind short-lived HMAC signatures (S3 uses presigned URLs)."""
    if not verify_download(key, exp, sig):
        raise HTTPException(403, "Link expired or invalid")
    path = get_storage().local_path(key)
    if not path or not Path(path).exists():
        raise HTTPException(404, "File not found")
    return FileResponse(path, filename=Path(key).name)


class GradedFrameIn(BaseModel):
    t: float = Field(0, ge=0)          # seconds into the source file
    grade: dict = {}                   # the clip's grade (same schema as the timeline)
    height: int = Field(540, ge=144, le=1080)


@router.post("/media/{media_id}/graded-frame")
def graded_frame(media_id: str, body: GradedFrameIn, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """One frame from the untouched original through the exact export colour chain (log transform, LUT,
    exposure, gamma, curves...). The live preview can't apply 3D LUTs; this shows what the export will look like."""
    import subprocess
    from fastapi.responses import Response
    from app.models import BrandAsset
    from app.services import render
    from app.services.cgproj import Grade
    m = get_owned(db, MediaFile, media_id, user.id)
    if m.kind not in ("video", "image"):
        raise HTTPException(400, "Only video and image clips have a picture to grade")
    try:
        g = Grade(**body.grade)
    except Exception as exc:
        raise HTTPException(400, f"Invalid grade: {exc}")
    lut_paths, lut_inputs = {}, {}
    if g.lut_id:
        ba = db.get(BrandAsset, g.lut_id)
        if not ba or ba.owner_id != user.id or not ba.media_file_id:
            raise HTTPException(404, "LUT not found")
        lm = db.get(MediaFile, ba.media_file_id)
        lut_paths[g.lut_id] = ensure_local(lm.storage_key, f"lut/{lm.id}")
        lut_inputs[g.lut_id] = (ba.value or {}).get("input_profile")
    s = get_settings()
    src = ensure_local(m.storage_key, f"src/{m.id}")
    profile = g.input_profile or m.color_profile or "unknown"
    t = min(body.t, max((m.duration_s or 0) - 0.05, 0)) if m.kind == "video" else 0
    vf = ",".join(render.colour_chain(g, profile, s.work_dir, lut_paths, lut_inputs)
                  + [f"scale=-2:{body.height}:flags=bicubic", "format=yuvj420p"])
    cmd = [s.ffmpeg_path, "-hide_banner", "-loglevel", "error", *(["-ss", f"{t:.3f}"] if t else []), "-i", src,
           "-frames:v", "1", "-vf", vf, "-q:v", "3", "-f", "image2", "-c:v", "mjpeg", "pipe:1"]
    r = subprocess.run(cmd, capture_output=True, timeout=90)
    if r.returncode != 0 or not r.stdout:
        raise HTTPException(500, f"Couldn't render the frame: {r.stderr.decode(errors='replace')[-300:]}")
    return Response(r.stdout, media_type="image/jpeg", headers={"Cache-Control": "no-store"})
