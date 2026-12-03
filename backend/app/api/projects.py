"""Projects, timelines (.cgproj), render planning and render jobs."""
import json
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy.orm import Session

from app.api.common import get_owned, ser
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import ContentItem, MediaFile, Project, ProjectAsset, RenderJob, Timeline, TimelineVersion, User, utcnow
from app.services import cgproj, render
from app.services.media import in_project
from app.services.storage import get_storage
from app.worker import enqueue

router = APIRouter(tags=["projects"])


class ProjectIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    kind: str = Field("video", pattern="^(video|campaign|general)$")


class ProjectPatch(BaseModel):
    name: Optional[str] = Field(None, min_length=1, max_length=200)
    description: Optional[str] = None
    status: Optional[str] = Field(None, pattern="^(active|archived)$")


def _project(db: Session, pid: str, user: User) -> Project:
    return get_owned(db, Project, pid, user.id)


def _timeline(db: Session, tid: str, user: User) -> Timeline:
    tl = db.get(Timeline, tid)
    if not tl or db.get(Project, tl.project_id).owner_id != user.id:
        raise HTTPException(404, "Timeline not found")
    return tl


def _aware(dt):
    from datetime import timezone
    return dt.replace(tzinfo=timezone.utc) if dt is not None and dt.tzinfo is None else dt


@router.get("/projects")
def list_projects(status: Optional[str] = "active", db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = db.query(Project).filter(Project.owner_id == user.id)
    if status:
        q = q.filter(Project.status == status)
    out = []
    projects = q.all()
    # most recently opened (or changed) first, so "reopen previous projects" is one click
    projects.sort(key=lambda p: max(filter(None, [_aware(p.last_opened_at), _aware(p.updated_at)])), reverse=True)
    for p in projects:
        d = ser(p)
        d["media_count"] = db.query(MediaFile).filter(in_project(p.id)).count()
        d["timelines"] = [{"id": t.id, "name": t.name, "width": t.width, "height": t.height, "fps": t.fps} for t in p.timelines]
        out.append(d)
    return out


@router.post("/projects", status_code=201)
def create_project(body: ProjectIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    p = Project(owner_id=user.id, **body.model_dump())
    db.add(p)
    db.flush()
    if p.kind == "video":
        db.add(Timeline(project_id=p.id, name="Main"))
    audit(db, request, user.id, "project.create", "project", p.id)
    db.commit()
    return ser(p)


@router.get("/projects/{pid}")
def get_project(pid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    p = _project(db, pid, user)
    p.last_opened_at = utcnow()
    db.commit()
    d = ser(p)
    d["timelines"] = [ser(t) for t in p.timelines]
    d["renders"] = [ser(r, exclude=("cgproj_snapshot",)) for r in
                    db.query(RenderJob).filter_by(project_id=p.id).order_by(RenderJob.created_at.desc()).limit(50)]
    return d


@router.patch("/projects/{pid}")
def update_project(pid: str, body: ProjectPatch, request: Request, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    p = _project(db, pid, user)
    for k, v in body.model_dump(exclude_none=True).items():
        setattr(p, k, v)
    audit(db, request, user.id, "project.update", "project", p.id)
    db.commit()
    return ser(p)


@router.post("/projects/{pid}/duplicate", status_code=201)
def duplicate_project(pid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Copies instructions (timelines); media is shared by reference — originals are never copied."""
    src = _project(db, pid, user)
    p = Project(owner_id=user.id, name=f"{src.name} (copy)", description=src.description, kind=src.kind)
    db.add(p)
    db.flush()
    for a in db.query(ProjectAsset).filter_by(project_id=src.id).all():
        db.add(ProjectAsset(project_id=p.id, kind=a.kind, media_file_id=a.media_file_id, brand_asset_id=a.brand_asset_id,
                            label=a.label))
    for t in src.timelines:
        doc = _fresh_ids(cgproj.to_document(db, t))
        nt = Timeline(project_id=p.id, name=t.name, width=t.width, height=t.height, fps=t.fps)
        db.add(nt)
        db.flush()
        cgproj.apply_document(db, nt, doc, user.id)
    audit(db, request, user.id, "project.duplicate", "project", p.id, source=src.id)
    db.commit()
    return ser(p)


RENDER_ACTIVE = ("queued", "rendering", "quality_check")


def _own_media(db: Session, p: Project) -> list:
    """Media that belongs only to this project: uploaded to it or rendered from it, and used nowhere else."""
    from app.models import BrandAsset, TimelineClip, TimelineTrack
    ids = {m.id for m in db.query(MediaFile).filter_by(project_id=p.id)}
    ids |= {a.media_file_id for a in db.query(ProjectAsset).filter_by(project_id=p.id) if a.media_file_id}
    ids |= {r.output_media_id for r in db.query(RenderJob).filter_by(project_id=p.id) if r.output_media_id}
    out = []
    for m in db.query(MediaFile).filter(MediaFile.id.in_(ids)).all() if ids else []:
        if m.project_id not in (None, p.id):
            continue
        if db.query(ProjectAsset).filter(ProjectAsset.media_file_id == m.id, ProjectAsset.project_id != p.id).first():
            continue
        if (db.query(TimelineClip).join(TimelineTrack, TimelineClip.track_id == TimelineTrack.id)
                .join(Timeline, TimelineTrack.timeline_id == Timeline.id)
                .filter(TimelineClip.media_file_id == m.id, Timeline.project_id != p.id).first()):
            continue
        if db.query(ContentItem).filter_by(media_file_id=m.id).first() or db.query(BrandAsset).filter_by(media_file_id=m.id).first():
            continue  # used by a post or a saved LUT/brand asset: keep it
        out.append(m)
    return out


@router.get("/projects/{pid}/delete-preview")
def delete_preview(pid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """What deleting this project would remove, so the app can ask clearly first."""
    p = _project(db, pid, user)
    media = _own_media(db, p)
    return {"timelines": len(p.timelines), "renders": db.query(RenderJob).filter_by(project_id=p.id).count(),
            "busy": db.query(RenderJob).filter(RenderJob.project_id == p.id, RenderJob.status.in_(RENDER_ACTIVE)).count(),
            "media_files": len(media), "media_bytes": sum(m.size_bytes or 0 for m in media)}


@router.delete("/projects/{pid}")
def delete_project(pid: str, request: Request, delete_media: bool = False, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    """Deletes the project, its timelines, versions and render history. With delete_media=true (owner only) it also
    deletes the uploaded originals and finished renders that no other project, post or brand asset uses."""
    p = _project(db, pid, user)
    if delete_media and user.role != "owner":
        raise HTTPException(403, "Only the owner can delete uploaded media")
    if db.query(RenderJob).filter(RenderJob.project_id == p.id, RenderJob.status.in_(RENDER_ACTIVE)).first():
        raise HTTPException(409, "A render of this project is still running. Cancel it first, then delete the project.")
    media = _own_media(db, p) if delete_media else []
    name = p.name
    db.query(ContentItem).filter_by(project_id=p.id).update({"project_id": None})
    from app.models import AITask, UploadSession
    db.query(AITask).filter_by(project_id=p.id).update({"project_id": None})
    db.query(UploadSession).filter_by(project_id=p.id).update({"project_id": None})
    db.query(RenderJob).filter_by(project_id=p.id).delete()
    db.query(ProjectAsset).filter_by(project_id=p.id).delete()
    db.delete(p)  # timelines, tracks, clips and versions go with it
    db.flush()
    st, freed = get_storage(), 0
    for m in media:
        for k in (m.storage_key, m.proxy_key, m.thumbnail_key):
            if k:
                st.delete(k)
        freed += m.size_bytes or 0
        db.delete(m)
    audit(db, request, user.id, "project.delete", "project", pid, name=name, media_deleted=len(media), bytes_freed=freed)
    db.commit()
    return {"deleted": True, "media_deleted": len(media), "bytes_freed": freed}


def _fresh_ids(doc: cgproj.CgProj) -> cgproj.CgProj:
    import uuid
    links = {}
    for t in doc.tracks:
        t.id = str(uuid.uuid4())
        for c in t.clips:
            if c.link:
                c.link = links.setdefault(c.link, str(uuid.uuid4()))
        remap = {}
        for c in t.clips:
            new = str(uuid.uuid4())
            remap[c.id] = new
            c.id = new
        for x in t.transitions:
            x.from_clip, x.to_clip = remap.get(x.from_clip, x.from_clip), remap.get(x.to_clip, x.to_clip)
    return doc


# --------------------------------------------------------------------------- timelines
class TimelineIn(BaseModel):
    name: str = "Main"
    from_media: bool = True  # inherit resolution & exact fps from the project's first video


@router.post("/projects/{pid}/timelines", status_code=201)
def create_timeline(pid: str, body: TimelineIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    p = _project(db, pid, user)
    w, h, fps = 1920, 1080, "25/1"
    if body.from_media:
        w, h, fps = cgproj.default_timeline_settings(
            db.query(MediaFile).filter(in_project(p.id), MediaFile.kind == "video").order_by(MediaFile.created_at).all())
    t = Timeline(project_id=p.id, name=body.name, width=w, height=h, fps=fps)
    db.add(t)
    db.flush()
    cgproj.snapshot_version(db, t, "create")
    db.commit()
    return cgproj.to_document(db, t).model_dump() | {"id": t.id}


@router.get("/timelines/{tid}")
def get_timeline(tid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    tl = _timeline(db, tid, user)
    return {"id": tl.id, "project_id": tl.project_id, "document": cgproj.to_document(db, tl).model_dump()}


class SaveIn(BaseModel):
    document: Dict[str, Any]
    base_version: int
    reason: str = Field("manual", pattern="^(manual|autosave)$")


@router.put("/timelines/{tid}")
def save_timeline(tid: str, body: SaveIn, request: Request, db: Session = Depends(get_db),
                  user: User = Depends(require_role("editor"))):
    tl = _timeline(db, tid, user)
    try:
        doc = cgproj.CgProj(**body.document)
        cgproj.apply_document(db, tl, doc, user.id, expected_version=body.base_version)
    except ValidationError as exc:
        db.rollback()
        raise HTTPException(422, [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()][:20])
    except cgproj.VersionConflict as exc:
        db.rollback()
        raise HTTPException(409, str(exc))
    except ValueError as exc:
        db.rollback()
        raise HTTPException(400, str(exc))
    cgproj.snapshot_version(db, tl, body.reason)
    if body.reason == "manual":
        audit(db, request, user.id, "timeline.save", "timeline", tl.id, version=tl.version)
    db.commit()
    return {"id": tl.id, "document": cgproj.to_document(db, tl).model_dump(), "saved_at": utcnow().isoformat()}


@router.get("/timelines/{tid}/versions")
def list_versions(tid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    tl = _timeline(db, tid, user)
    rows = (db.query(TimelineVersion).filter_by(timeline_id=tl.id).order_by(TimelineVersion.created_at.desc())
            .limit(200).all())
    return [{"id": v.id, "version": v.version, "reason": v.reason, "created_at": v.created_at, "summary": v.summary}
            for v in rows]


@router.get("/timelines/{tid}/versions/{vid}")
def get_version(tid: str, vid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    tl = _timeline(db, tid, user)
    v = db.query(TimelineVersion).filter_by(id=vid, timeline_id=tl.id).first()
    if not v:
        raise HTTPException(404, "Version not found")
    return {"id": v.id, "version": v.version, "reason": v.reason, "created_at": v.created_at, "document": v.document}


@router.post("/timelines/{tid}/versions/{vid}/restore")
def restore_version(tid: str, vid: str, request: Request, db: Session = Depends(get_db),
                    user: User = Depends(require_role("editor"))):
    """Restore an earlier version as a new version (history is never rewritten)."""
    tl = _timeline(db, tid, user)
    v = db.query(TimelineVersion).filter_by(id=vid, timeline_id=tl.id).first()
    if not v:
        raise HTTPException(404, "Version not found")
    try:
        cgproj.apply_document(db, tl, cgproj.CgProj(**v.document), user.id)
    except (ValidationError, ValueError) as exc:
        db.rollback()
        raise HTTPException(400, f"This version can no longer be restored: {str(exc)[:300]}")
    cgproj.snapshot_version(db, tl, "restore")
    audit(db, request, user.id, "timeline.restore", "timeline", tl.id, from_version=v.version, version=tl.version)
    db.commit()
    return {"id": tl.id, "document": cgproj.to_document(db, tl).model_dump()}


@router.delete("/timelines/{tid}")
def delete_timeline(tid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    tl = _timeline(db, tid, user)
    db.delete(tl)
    db.commit()
    return {"deleted": True}


@router.get("/timelines/{tid}/cgproj")
def export_cgproj(tid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Download the native project file (instructions + media references, no media)."""
    tl = _timeline(db, tid, user)
    doc = cgproj.to_document(db, tl)
    name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in f"{doc.project.get('name', 'project')} - {tl.name}")
    return Response(json.dumps(doc.model_dump(), indent=2), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{name}.cgproj"'})


@router.post("/projects/{pid}/import-cgproj", status_code=201)
async def import_cgproj(pid: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                        user: User = Depends(require_role("editor"))):
    p = _project(db, pid, user)
    raw = await file.read(20 * 1024 * 1024)
    try:
        doc = _fresh_ids(cgproj.CgProj(**json.loads(raw)))
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(400, f"Not a valid .cgproj file: {str(exc)[:300]}")
    # Re-link media by SHA-256 so a project survives moving between installations.
    by_hash = {m.sha256: m.id for m in db.query(MediaFile).filter_by(owner_id=user.id).all()}
    remap = {}
    for mid, ref in doc.media.items():
        if db.get(MediaFile, mid) is None and ref.get("sha256") in by_hash:
            remap[mid] = by_hash[ref["sha256"]]
    for t in doc.tracks:
        for c in t.clips:
            if c.media_id in remap:
                c.media_id = remap[c.media_id]
    tl = Timeline(project_id=p.id, name=doc.timeline.name, width=doc.timeline.width, height=doc.timeline.height,
                  fps=doc.timeline.fps)
    db.add(tl)
    db.flush()
    try:
        cgproj.apply_document(db, tl, doc, user.id)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(400, f"{exc}. Upload the original media first; files are matched by SHA-256.")
    cgproj.snapshot_version(db, tl, "import")
    db.commit()
    return {"id": tl.id}


# --------------------------------------------------------------------------- Premiere / Resolve / Final Cut exchange
def _media_lookup(db: Session, p: Project, user: User):
    """File name (and name without extension) -> media info; this project's media wins over the rest of the library."""
    from app.services import interchange
    mine = db.query(MediaFile).filter(MediaFile.owner_id == user.id, MediaFile.kind.in_(("video", "audio", "image", "render"))).all()
    in_project = {m.id for m in mine if m.project_id == p.id} | {a.media_file_id for a in db.query(ProjectAsset).filter_by(project_id=p.id)}
    by_name, offsets = {}, {}
    for m in sorted(mine, key=lambda m: m.id in in_project):  # project media last, so it overrides
        info = {"id": m.id, "duration_s": m.duration_s, "kind": m.kind}
        for k in (m.filename.lower(), Path(m.filename).stem.lower()):
            by_name[k] = info
        off = interchange.tc_offset_seconds((m.probe or {}).get("timecode"), m.fps)
        if off is not None:
            offsets[m.filename.lower()] = offsets[Path(m.filename).stem.lower()] = off
    return by_name, offsets


@router.post("/projects/{pid}/import-timeline", status_code=201)
async def import_timeline(pid: str, request: Request, file: UploadFile = File(...), fps: Optional[str] = Form(None),
                          db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Open an edit from Premiere Pro, DaVinci Resolve or Final Cut: FCP 7 XML, FCPXML or EDL.
    Clips are matched to uploaded media by file name; files that are not uploaded yet are listed."""
    from app.services import interchange
    p = _project(db, pid, user)
    raw = await file.read(interchange.MAX_BYTES + 1)
    by_name, offsets = _media_lookup(db, p, user)
    if not fps:
        fps = next((t.fps for t in p.timelines), None) or "25/1"
    try:
        itl = interchange.parse(file.filename or "timeline", raw, fps_hint=fps, tc_offsets=offsets)
        doc, report = interchange.to_document(itl, by_name)
    except interchange.InterchangeError as exc:
        raise HTTPException(400, str(exc))
    except (ValidationError, ValueError) as exc:
        raise HTTPException(400, f"This timeline could not be converted: {str(exc)[:300]}")
    if not report["clips"]:
        names = ", ".join(m["file"] for m in report["missing"][:8])
        raise HTTPException(400, f"None of this timeline's media is uploaded yet. Upload these files to the project first, then import again: {names}")
    tl = Timeline(project_id=p.id, name=doc.timeline.name, width=doc.timeline.width, height=doc.timeline.height, fps=doc.timeline.fps)
    db.add(tl)
    db.flush()
    try:
        cgproj.apply_document(db, tl, doc, user.id)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(400, f"This timeline could not be converted: {str(exc)[:300]}")
    cgproj.snapshot_version(db, tl, "import")
    audit(db, request, user.id, "timeline.import", "timeline", tl.id, format=report["format"], clips=report["clips"],
          missing=len(report["missing"]))
    db.commit()
    return {"id": tl.id, **report}


@router.get("/timelines/{tid}/export")
def export_timeline(tid: str, format: str = "xml", db: Session = Depends(get_db), user: User = Depends(current_user)):
    """FCP 7 XML (Premiere Pro, DaVinci Resolve) or CMX3600 EDL, pointing at the original media files."""
    from app.services import interchange
    if format not in ("xml", "edl"):
        raise HTTPException(400, "format must be xml or edl")
    tl = _timeline(db, tid, user)
    doc = cgproj.to_document(db, tl)
    st = get_storage()
    media = {}
    for mid in doc.media_ids():
        m = db.get(MediaFile, mid)
        if m:
            media[mid] = {"filename": m.filename, "path": st.local_path(m.storage_key), "duration_s": m.duration_s,
                          "width": m.width, "height": m.height, "fps": m.fps,
                          "has_audio": bool((m.audio or {}).get("codec")) or m.kind == "audio"}
    name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in f"{doc.project.get('name', 'project')} - {tl.name}")
    if format == "xml":
        return Response(interchange.to_xmeml(doc, media), media_type="application/xml",
                        headers={"Content-Disposition": f'attachment; filename="{name}.xml"'})
    return Response(interchange.to_edl(doc, media), media_type="text/plain",
                    headers={"Content-Disposition": f'attachment; filename="{name}.edl"'})


# --------------------------------------------------------------------------- rendering
class ExportIn(BaseModel):
    export: Optional[Dict[str, Any]] = None  # overrides the timeline's saved export settings
    processing: Optional[str] = Field(None, pattern="^(local_first|local_only|cloud)$")  # per-render override


def _doc_with_export(db: Session, tl: Timeline, export: Optional[Dict[str, Any]]) -> cgproj.CgProj:
    doc = cgproj.to_document(db, tl)
    if export:
        try:
            doc.export = cgproj.ExportSettings(**{**doc.export.model_dump(), **export})
        except ValidationError as exc:
            raise HTTPException(422, [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()])
    return doc


@router.post("/timelines/{tid}/render-plan")
def render_plan(tid: str, body: ExportIn, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Quality and file-size estimate *before* rendering; explains any upscaling."""
    tl = _timeline(db, tid, user)
    doc = _doc_with_export(db, tl, body.export)
    try:
        return {"ok": True, "plan": render.plan_export(doc)}
    except render.PlanError as exc:
        return {"ok": False, "error": str(exc), "native_max": render.suggest_native(doc)}


@router.post("/timelines/{tid}/render", status_code=202)
def start_render(tid: str, body: ExportIn, request: Request, db: Session = Depends(get_db),
                 user: User = Depends(require_role("editor"))):
    tl = _timeline(db, tid, user)
    doc = _doc_with_export(db, tl, body.export)
    try:
        plan = render.plan_export(doc)
    except render.PlanError as exc:
        raise HTTPException(400, str(exc))
    not_ready = [m["filename"] for mid, m in doc.media.items() if db.get(MediaFile, mid).status != "ready"]
    if not_ready:
        raise HTTPException(409, f"Media still processing: {', '.join(not_ready[:5])}")
    from app.services.performance import get_performance
    from app.services.processing import QUEUE, choose_target
    perf = get_performance(db, user.id)
    location, agent, note = choose_target(db, body.processing or perf.processing)
    job = RenderJob(project_id=tl.project_id, timeline_id=tl.id, settings=doc.export.model_dump(), plan=plan,
                    cgproj_snapshot=doc.model_dump(),
                    processing={"target": location, "agent": agent, "note": note})
    db.add(job)
    audit(db, request, user.id, "render.start", "render_job", None, label=plan["label"], location=location)
    db.commit()
    enqueue("render", job.id, queue=QUEUE[location])
    return ser(job, exclude=("cgproj_snapshot",))


def _job(db: Session, jid: str, user: User) -> RenderJob:
    j = db.get(RenderJob, jid)
    if not j or db.get(Project, j.project_id).owner_id != user.id:
        raise HTTPException(404, "Render job not found")
    return j


@router.get("/renders")
def list_renders(status: Optional[str] = None, db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = db.query(RenderJob).join(Project, Project.id == RenderJob.project_id).filter(Project.owner_id == user.id)
    if status:
        q = q.filter(RenderJob.status == status)
    return [ser(j, exclude=("cgproj_snapshot",)) for j in q.order_by(RenderJob.created_at.desc()).limit(100)]


@router.get("/renders/{jid}")
def get_render(jid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    j = _job(db, jid, user)
    d = ser(j, exclude=("cgproj_snapshot",))
    if j.output_media_id:
        m = db.get(MediaFile, j.output_media_id)
        d["download_url"] = get_storage().signed_url(m.storage_key, 900, m.filename)
        d["output"] = {"filename": m.filename, "size_bytes": m.size_bytes, "sha256": m.sha256}
        if (m.analysis or {}).get("subtitles_key"):
            d["subtitles_url"] = get_storage().signed_url(m.analysis["subtitles_key"], 900)
    return d


@router.post("/renders/{jid}/cancel")
def cancel_render(jid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    j = _job(db, jid, user)
    if j.status in ("queued", "rendering"):
        j.status = "cancelled"
        db.commit()
    return ser(j, exclude=("cgproj_snapshot",))


@router.post("/renders/{jid}/retry", status_code=202)
def retry_render(jid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    j = _job(db, jid, user)
    if j.status not in ("failed", "cancelled"):
        raise HTTPException(409, "Only failed or cancelled renders can be retried")
    j.status, j.error, j.progress = "queued", None, 0
    db.commit()
    enqueue("render", j.id)
    return ser(j, exclude=("cgproj_snapshot",))


@router.post("/renders/{jid}/to-content", status_code=201)
def render_to_content(jid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Turn a finished render into a content item and open an owner approval request."""
    from app.agents.workforce import request_approval

    j = _job(db, jid, user)
    if j.status != "completed":
        raise HTTPException(409, "Render has not completed")
    item = ContentItem(owner_id=user.id, project_id=j.project_id, kind="video", title=j.plan.get("label", "Video"),
                       render_job_id=j.id, media_file_id=j.output_media_id, data={"plan": j.plan})
    db.add(item)
    db.flush()
    request_approval(db, item)
    db.commit()
    return ser(item)
