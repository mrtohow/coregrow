"""Dashboard, analytics, notifications, Brand Library, audit log and system status."""
import shutil
import subprocess
from datetime import timedelta
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.agents import llm
from app.api.common import get_owned, ser
from app.config import get_settings
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import (AITask, AgentRun, AnalyticsRecord, Approval, AuditLog, BrandAsset, ContentCalendarEntry, ContentItem,
                        MediaFile, Notification, Project, PublishedPost, RenderJob, SocialAccount, User, utcnow)
from app.publishing.providers import PROVIDERS
from app.services import color
from app.services.media import quota_for, storage_used
from app.services.storage import get_storage

router = APIRouter(tags=["insights"])


def latest_metrics(db: Session, owner_id: str, days: int = 30) -> Dict[str, Dict[str, float]]:
    """Analytics rows are daily cumulative snapshots: use the latest row per post (never sum days)."""
    since = utcnow() - timedelta(days=days)
    sub = (db.query(AnalyticsRecord.published_post_id, func.max(AnalyticsRecord.metric_date).label("d"))
           .filter(AnalyticsRecord.owner_id == owner_id, AnalyticsRecord.metric_date >= since)
           .group_by(AnalyticsRecord.published_post_id).subquery())
    rows = (db.query(AnalyticsRecord).join(sub, (AnalyticsRecord.published_post_id == sub.c.published_post_id)
                                           & (AnalyticsRecord.metric_date == sub.c.d)).all())
    agg: Dict[str, Dict[str, float]] = {}
    for r in rows:
        a = agg.setdefault(r.platform, {"views": 0, "likes": 0, "comments": 0, "shares": 0, "posts": 0})
        a["views"] += r.views
        a["likes"] += r.likes
        a["comments"] += r.comments
        a["shares"] += r.shares
        a["posts"] += 1
    return agg


@router.get("/dashboard")
def dashboard(db: Session = Depends(get_db), user: User = Depends(current_user)):
    uid = user.id
    projects = db.query(Project).filter_by(owner_id=uid, status="active").order_by(Project.updated_at.desc()).limit(6).all()
    pending = (db.query(Approval, ContentItem).join(ContentItem, ContentItem.id == Approval.content_item_id)
               .filter(ContentItem.owner_id == uid, Approval.status == "pending").order_by(Approval.created_at.desc()))
    scheduled = (db.query(PublishedPost, ContentItem).join(ContentItem, ContentItem.id == PublishedPost.content_item_id)
                 .filter(ContentItem.owner_id == uid, PublishedPost.status == "scheduled").order_by(PublishedPost.scheduled_at))
    published = (db.query(PublishedPost, ContentItem).join(ContentItem, ContentItem.id == PublishedPost.content_item_id)
                 .filter(ContentItem.owner_id == uid, PublishedPost.status == "published").order_by(PublishedPost.published_at.desc()))
    renders = (db.query(RenderJob).join(Project, Project.id == RenderJob.project_id).filter(Project.owner_id == uid)
               .order_by(RenderJob.created_at.desc()).limit(6).all())
    tasks = db.query(AITask).filter_by(owner_id=uid).order_by(AITask.created_at.desc()).limit(6).all()
    upcoming = (db.query(ContentCalendarEntry).filter(ContentCalendarEntry.owner_id == uid,
                                                      ContentCalendarEntry.scheduled_at >= utcnow())
                .order_by(ContentCalendarEntry.scheduled_at).limit(6).all())
    return {
        "counts": {"projects": db.query(Project).filter_by(owner_id=uid, status="active").count(),
                   "pending_approvals": pending.count(), "scheduled": scheduled.count(), "published": published.count(),
                   "rendering": sum(1 for r in renders if r.status in ("queued", "rendering", "quality_check")),
                   "ai_running": db.query(AITask).filter(AITask.owner_id == uid, AITask.status.in_(["planning", "running"])).count()},
        "projects": [ser(p) for p in projects],
        "pending_approvals": [{"id": a.id, "title": c.title, "kind": c.kind, "platform": c.platform, "created_at": a.created_at.isoformat()}
                              for a, c in pending.limit(5)],
        "scheduled": [{"id": p.id, "title": c.title, "platform": p.platform, "scheduled_at": p.scheduled_at.isoformat() if p.scheduled_at else None}
                      for p, c in scheduled.limit(5)],
        "published": [{"id": p.id, "title": c.title, "platform": p.platform, "url": p.url,
                       "published_at": p.published_at.isoformat() if p.published_at else None} for p, c in published.limit(5)],
        "renders": [{"id": r.id, "status": r.status, "progress": r.progress, "label": (r.plan or {}).get("label"),
                     "project_id": r.project_id, "error": r.error} for r in renders],
        "ai_tasks": [{"id": t.id, "instruction": t.instruction, "status": t.status, "summary": t.summary,
                      "created_at": t.created_at.isoformat()} for t in tasks],
        "upcoming": [ser(e) for e in upcoming],
        "performance": latest_metrics(db, uid, 30),
    }


@router.get("/analytics")
def analytics(days: int = 30, db: Session = Depends(get_db), user: User = Depends(current_user)):
    since = utcnow() - timedelta(days=days)
    series = (db.query(func.date(AnalyticsRecord.metric_date), AnalyticsRecord.platform, func.sum(AnalyticsRecord.views))
              .filter(AnalyticsRecord.owner_id == user.id, AnalyticsRecord.metric_date >= since)
              .group_by(func.date(AnalyticsRecord.metric_date), AnalyticsRecord.platform).order_by(func.date(AnalyticsRecord.metric_date)).all())
    top = (db.query(PublishedPost, ContentItem, func.max(AnalyticsRecord.views))
           .join(ContentItem, ContentItem.id == PublishedPost.content_item_id)
           .join(AnalyticsRecord, AnalyticsRecord.published_post_id == PublishedPost.id)
           .filter(ContentItem.owner_id == user.id).group_by(PublishedPost.id, ContentItem.id)
           .order_by(func.max(AnalyticsRecord.views).desc()).limit(10).all())
    return {"totals": latest_metrics(db, user.id, days),
            "series": [{"date": str(d), "platform": p, "views": int(v or 0)} for d, p, v in series],
            "top_posts": [{"post_id": p.id, "title": c.title, "platform": p.platform, "url": p.url, "views": int(v or 0)} for p, c, v in top],
            "connected_accounts": db.query(SocialAccount).filter_by(owner_id=user.id, status="connected").count()}


@router.post("/analytics/sync", status_code=202)
def analytics_sync(db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    from app.services.jobs import sync_analytics
    try:
        return {"updated": sync_analytics(db)}
    except Exception as exc:
        raise HTTPException(502, f"Analytics sync failed: {exc}")


@router.delete("/analytics/posts/{pid}")
def clear_post_stats(pid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    """Remove one post's stats from Analytics (the next sync brings them back while the post is live)."""
    p = db.get(PublishedPost, pid)
    if not p or db.get(ContentItem, p.content_item_id).owner_id != user.id:
        raise HTTPException(404, "Post not found")
    n = db.query(AnalyticsRecord).filter_by(owner_id=user.id, published_post_id=p.id).delete()
    audit(db, request, user.id, "analytics.remove", "published_post", p.id, records=n)
    db.commit()
    return {"deleted": n}


# --------------------------------------------------------------------------- notifications
@router.get("/notifications")
def notifications(unread: bool = False, db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = db.query(Notification).filter_by(user_id=user.id)
    if unread:
        q = q.filter(Notification.read_at.is_(None))
    return {"unread": db.query(Notification).filter_by(user_id=user.id, read_at=None).count(),
            "items": [ser(n) for n in q.order_by(Notification.created_at.desc()).limit(50)]}


@router.post("/notifications/read-all")
def read_all(db: Session = Depends(get_db), user: User = Depends(current_user)):
    db.query(Notification).filter_by(user_id=user.id, read_at=None).update({"read_at": utcnow()})
    db.commit()
    return {"ok": True}


@router.delete("/notifications/{nid}")
def delete_notification(nid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    n = db.get(Notification, nid)
    if not n or n.user_id != user.id:
        raise HTTPException(404, "Notification not found")
    db.delete(n)
    db.commit()
    return {"deleted": True}


@router.delete("/notifications")
def clear_notifications(db: Session = Depends(get_db), user: User = Depends(current_user)):
    n = db.query(Notification).filter_by(user_id=user.id).delete()
    db.commit()
    return {"deleted": n}


# --------------------------------------------------------------------------- brand library
class BrandIn(BaseModel):
    kind: str = Field(pattern="^(logo|colour|font|lut|template|guideline|voice)$")
    name: str = Field(min_length=1, max_length=200)
    value: Dict[str, Any] = {}
    media_file_id: Optional[str] = None


@router.get("/brand")
def brand(db: Session = Depends(get_db), user: User = Depends(current_user)):
    out = []
    for b in db.query(BrandAsset).filter_by(owner_id=user.id).order_by(BrandAsset.kind, BrandAsset.name):
        d = ser(b)
        if b.media_file_id:
            m = db.get(MediaFile, b.media_file_id)
            if m and m.kind == "image":
                d["preview_url"] = get_storage().signed_url(m.storage_key, 3600)
        out.append(d)
    return out


@router.post("/brand", status_code=201)
def add_brand(body: BrandIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    if body.media_file_id:
        m = get_owned(db, MediaFile, body.media_file_id, user.id)
        if body.kind == "lut" and m.kind != "lut":
            raise HTTPException(400, "Upload a .cube file for LUTs")
    if body.kind == "lut":
        # LUTs are never applied blindly: each declares the input profile it expects.
        ip = body.value.get("input_profile")
        if ip not in color.PROFILES or ip == "unknown":
            raise HTTPException(400, "Declare the LUT's input colour profile (e.g. slog3_sgamut3cine)")
        body.value.setdefault("output", "rec709")
    if body.kind == "colour":
        hx = str(body.value.get("hex", ""))
        if not (hx.startswith("#") and len(hx) in (4, 7)):
            raise HTTPException(400, "Colour needs a hex value like #1688FF")
    b = BrandAsset(owner_id=user.id, **body.model_dump())
    db.add(b)
    audit(db, request, user.id, "brand.add", "brand_asset", None, kind=body.kind, name=body.name)
    db.commit()
    return ser(b)


@router.delete("/brand/{bid}")
def delete_brand(bid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    db.delete(get_owned(db, BrandAsset, bid, user.id))
    db.commit()
    return {"deleted": True}


# --------------------------------------------------------------------------- admin
@router.get("/audit")
def audit_log(limit: int = 100, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    return [ser(a) for a in db.query(AuditLog).order_by(AuditLog.created_at.desc()).limit(min(limit, 500))]


def _tool_version(path: str) -> Optional[str]:
    try:
        out = subprocess.run([path, "-version"], capture_output=True, text=True, timeout=10).stdout
        return out.splitlines()[0] if out else None
    except Exception:
        return None


@router.get("/system/status")
def system_status(db: Session = Depends(get_db), user: User = Depends(current_user)):
    s = get_settings()
    from app.services.render import available_encoders
    encs = available_encoders()
    redis_ok = None
    if s.redis_url:
        try:
            import redis
            redis_ok = bool(redis.Redis.from_url(s.redis_url, socket_timeout=2).ping())
        except Exception:
            redis_ok = False
    return {
        "environment": s.environment,
        "ffmpeg": _tool_version(s.ffmpeg_path), "ffprobe": _tool_version(s.ffprobe_path),
        "encoders": {e: (e in encs) for e in ["libx264", "libx265", "prores_ks", "h264_nvenc", "hevc_nvenc",
                                               "h264_videotoolbox", "hevc_videotoolbox", "h264_qsv"]},
        "gpu_encoding_enabled": s.gpu_encoding,
        "openai_configured": llm.is_configured(), "openai_model": llm.model_name(), "ai_provider": llm.provider(),
        "redis": redis_ok, "background_jobs": "inline (CELERY_EAGER)" if s.celery_eager else "celery",
        "storage": {"backend": s.storage_backend, "used_bytes": storage_used(db, user.id), "quota_bytes": quota_for(user)},
        "credentials_encryption": bool(s.credentials_encryption_key),
        "social_providers": [p.status() for p in PROVIDERS.values()],
    }
