"""Media ingest pipeline: UPLOAD → VALIDATE → STORE ORIGINAL → ANALYSE (→ proxy/thumbnail)."""
import hashlib
import mimetypes
import re
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.config import get_settings
from app.jsonsafe import finite
from app.models import MediaFile, Notification, ProjectAsset, User
from app.services import analysis, color, probe
from app.services.storage import ensure_local, get_storage
from app.services.ffesc import filter_path

VIDEO_EXT = {".mp4", ".mov", ".mxf", ".m4v", ".mts", ".avi", ".mkv", ".webm"}
AUDIO_EXT = {".wav", ".mp3", ".aac", ".m4a", ".flac", ".aiff", ".aif", ".ogg"}
IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff", ".heic"}
OTHER_EXT = {".cube", ".xml", ".srt", ".ttf", ".otf", ".svg"}
ALLOWED_EXT = VIDEO_EXT | AUDIO_EXT | IMAGE_EXT | OTHER_EXT


def safe_name(name: str) -> str:
    name = Path(name).name
    name = re.sub(r"[^A-Za-z0-9._ -]+", "_", name).strip() or "file"
    return name[:200]


def validate_filename(name: str) -> str:
    ext = Path(name).suffix.lower()
    if ext not in ALLOWED_EXT:
        raise ValueError(f"File type '{ext or '?'}' is not supported")
    return ext


def storage_used(db: Session, owner_id: str) -> int:
    return int(db.query(func.coalesce(func.sum(MediaFile.size_bytes), 0)).filter(MediaFile.owner_id == owner_id).scalar() or 0)


def quota_for(user: User) -> int:
    return user.storage_quota_bytes or get_settings().storage_quota_bytes


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def ingest_file(db: Session, owner_id: str, local_path: str, filename: str, project_id: Optional[str] = None,
                kind_hint: Optional[str] = None) -> MediaFile:
    """Store a validated local file as an immutable original and register it."""
    ext = validate_filename(filename)
    size = Path(local_path).stat().st_size
    digest = sha256_file(local_path)
    existing = db.query(MediaFile).filter(MediaFile.owner_id == owner_id, MediaFile.sha256 == digest,
                                          MediaFile.kind != "render").first()
    if existing:  # same bytes already stored: reuse, never duplicate 4K originals
        if project_id:
            link_to_project(db, existing, project_id)
        return existing
    kind = kind_hint or ("video" if ext in VIDEO_EXT else "audio" if ext in AUDIO_EXT else "image" if ext in IMAGE_EXT
                         else "lut" if ext == ".cube" else "sidecar" if ext == ".xml" else "other")
    if kind == "lut":
        color.parse_cube_header(Path(local_path).read_text(errors="replace"))
    m = MediaFile(owner_id=owner_id, project_id=project_id, filename=safe_name(filename), kind=kind,
                  mime=mimetypes.guess_type(filename)[0] or "application/octet-stream",
                  storage_key="", sha256=digest, size_bytes=size, status="uploaded")
    db.add(m)
    db.flush()
    prefix = "renders" if kind == "render" else "originals"
    m.storage_key = f"{prefix}/{owner_id}/{m.id}/{m.filename}"
    get_storage().put_file(local_path, m.storage_key, m.mime)
    if project_id:
        link_to_project(db, m, project_id)
    db.flush()
    return m


def in_project(project_id: str):
    """Filter for media in a project: uploaded to it, or linked to it later (the same file uploaded again in
    another project is stored once and linked, so MediaFile.project_id alone misses it)."""
    from sqlalchemy import or_, select
    return or_(MediaFile.project_id == project_id,
               MediaFile.id.in_(select(ProjectAsset.media_file_id).where(ProjectAsset.project_id == project_id)))


def link_to_project(db: Session, m: MediaFile, project_id: str) -> None:
    if not db.query(ProjectAsset).filter_by(project_id=project_id, media_file_id=m.id).first():
        db.add(ProjectAsset(project_id=project_id, media_file_id=m.id, kind="media", label=m.filename))


def _ffmpeg(args, timeout=7200):
    r = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-y", "-nostdin", *args],
                       capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[-400:])


def make_proxy_and_thumb(m: MediaFile, src: str, proxy_height: int = 720, use_gpu: bool = True) -> None:
    """Browser-playable proxy for smooth editing (originals such as 4K 10-bit 4:2:2 XAVC don't play in
    browsers and are heavy to scrub). The original is untouched and is what the final render uses.
    Uses the verified local hardware encoder/decoder when available, else software."""
    from app.services import hardware
    s = get_settings()
    # a folder of its own per run: a re-analysis started while one is running (e.g. confirming the colour
    # profile right after upload) must not delete the files the other run is still writing
    work = Path(s.work_dir) / "proxy" / m.id / uuid.uuid4().hex
    work.mkdir(parents=True, exist_ok=True)
    vf = []
    if m.color_profile in color.LOG_PROFILES:  # show a correct Rec.709 view of log footage
        cube = color.cached_cube(s.work_dir, m.color_profile, 0, 0, 0)
        vf += ["scale=in_color_matrix=bt709:in_range=tv:out_range=pc", "format=gbrpf32le",
               f"lut3d=file='{filter_path(cube)}':interp=tetrahedral"]
    height = min(proxy_height, m.height or proxy_height)
    vf += [f"scale=-2:{height}:flags=bicubic", "format=yuv420p"]
    proxy = work / "proxy.mp4"
    enc = hardware.hw_encoder("h264", use_gpu)
    dec = hardware.hw_decoder(use_gpu)
    mbps = {540: 2.5, 720: 4, 1080: 8}.get(height, 4)
    common = ["-map", "0:v:0", "-map", "0:a:0?", "-vf", ",".join(vf), "-g", "12",
              "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(proxy)]
    used = "software (libx264)"
    try:
        if not enc:
            raise RuntimeError("no hardware encoder")
        _ffmpeg([*(["-hwaccel", dec] if dec else []), "-i", src, "-c:v", enc, "-b:v", f"{mbps}M", *common])
        used = f"{enc}" + (f" + {dec} decode" if dec else "")
    except RuntimeError:
        _ffmpeg(["-i", src, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", *common])
    thumb = work / "thumb.jpg"
    at = min(1.0, (m.duration_s or 2) / 2)
    _ffmpeg(["-ss", f"{at:.2f}", "-i", str(proxy), "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", str(thumb)])
    st = get_storage()
    m.proxy_key = f"proxies/{m.owner_id}/{m.id}/proxy.mp4"
    m.thumbnail_key = f"proxies/{m.owner_id}/{m.id}/thumb.jpg"
    st.put_file(str(proxy), m.proxy_key, "video/mp4")
    st.put_file(str(thumb), m.thumbnail_key, "image/jpeg")
    m.analysis = {**(m.analysis or {}), "proxy": {"height": height, "encoder": used,
                                                   "original": f"{m.width}x{m.height}"}}
    shutil.rmtree(work, ignore_errors=True)
    try:
        work.parent.rmdir()  # only when no other run is using it
    except OSError:
        pass


WAVEFORM_RATE = 50  # peaks per second


def make_waveform(m: MediaFile, src: str) -> None:
    """Peak envelope (0-255, 50 per second) of the first audio stream, for timeline waveforms."""
    import json
    import struct
    r = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-nostdin", "-i", src, "-map", "0:a:0", "-ac", "1",
                        "-ar", "8000", "-f", "s16le", "-acodec", "pcm_s16le", "-"], capture_output=True, timeout=3600)
    if r.returncode != 0 or not r.stdout:
        return
    raw = r.stdout
    samples = struct.unpack(f"<{len(raw) // 2}h", raw[: len(raw) // 2 * 2])
    step = 8000 // WAVEFORM_RATE
    peaks = [min(255, max((abs(x) for x in samples[i:i + step]), default=0) * 255 // 32767)
             for i in range(0, len(samples), step)]
    key = f"proxies/{m.owner_id}/{m.id}/waveform.json"
    work = Path(get_settings().work_dir) / "wave" / m.id / uuid.uuid4().hex
    work.mkdir(parents=True, exist_ok=True)
    f = work / "waveform.json"
    f.write_text(json.dumps({"rate": WAVEFORM_RATE, "peaks": peaks}, separators=(",", ":")))
    get_storage().put_file(str(f), key, "application/json")
    shutil.rmtree(work, ignore_errors=True)
    m.audio = {**(m.audio or {}), "waveform_key": key, "waveform_rate": WAVEFORM_RATE}


def apply_probe(m: MediaFile, info: dict) -> None:
    m.width, m.height = info.get("width"), info.get("height")
    m.fps, m.duration_s = info.get("fps"), info.get("duration_s")
    m.video_codec, m.bit_depth, m.chroma = info.get("video_codec"), info.get("bit_depth"), info.get("chroma")
    m.audio, m.probe, m.camera = info.get("audio") or {}, info.get("probe") or {}, info.get("camera") or {}
    if m.color_profile_source != "owner":  # never overwrite the owner's explicit decision
        m.color_profile, m.color_profile_source = info["color_profile"], info["color_profile_source"]
    if info.get("kind") in ("image", "audio") and m.kind == "video":
        m.kind = info["kind"]


def match_sidecar(db: Session, sidecar: MediaFile) -> Optional[MediaFile]:
    """Sony writes C0001.MP4 + C0001M01.XML; apply the XML's colour profile to the clip."""
    stem = re.sub(r"M01$", "", Path(sidecar.filename).stem, flags=re.I)
    q = db.query(MediaFile).filter(MediaFile.owner_id == sidecar.owner_id, MediaFile.kind == "video")
    for v in q.all():
        if Path(v.filename).stem.lower() == stem.lower():
            return v
    return None


def analyse_media(db: Session, media_id: str) -> MediaFile:
    m = db.get(MediaFile, media_id)
    if m is None:
        raise ValueError("Media not found")
    m.status, m.error = "analysing", None
    db.commit()
    try:
        src = ensure_local(m.storage_key, f"src/{m.id}")
        if m.kind == "sidecar":
            meta = probe.parse_sony_xml(Path(src).read_text(errors="replace"))
            m.camera = meta
            target = match_sidecar(db, m)
            prof = probe.profile_from_sony(meta)
            if target and prof and target.color_profile_source != "owner":
                target.color_profile, target.color_profile_source = prof, "sidecar"
                target.camera = {**(target.camera or {}), **meta}
            m.analysis = {"matched_media_id": target.id if target else None, "profile": prof}
        elif m.kind in ("video", "audio", "image"):
            info = probe.summarise(src)
            apply_probe(m, info)
            if m.kind == "video":
                fps = probe.fps_float(m.fps)
                m.analysis = finite(analysis.analyse(src, m.color_profile, m.width, m.height, fps, m.bit_depth, m.duration_s))
                if m.analysis.get("suspected_log") and m.color_profile_source in ("container", "none"):
                    m.color_profile, m.color_profile_source = "unknown", "suspected"
                from app.services.performance import get_performance
                perf = get_performance(db, m.owner_id)
                make_proxy_and_thumb(m, src, perf.proxy_height, perf.gpu == "auto")
                if (m.audio or {}).get("codec"):
                    make_waveform(m, src)
            elif m.kind == "audio":
                m.analysis = finite({"audio": analysis.measure_audio(src)})
                make_waveform(m, src)
        m.status = "ready"
        if m.kind == "video" and m.color_profile in ("unknown",):
            db.add(Notification(user_id=m.owner_id, kind="warning", title=f"Confirm colour profile: {m.filename}",
                                body="The clip's picture profile could not be read from camera metadata. "
                                     "Confirm whether it is S-Log3 / S-Gamut3.Cine or Rec.709 before grading.",
                                link=f"/media/{m.id}"))
    except Exception as exc:
        m.status, m.error = "failed", str(exc)[:2000]
        db.add(Notification(user_id=m.owner_id, kind="error", title=f"Analysis failed: {m.filename}", body=m.error))
    db.commit()
    return m
