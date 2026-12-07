"""Content items, Approval Centre, Content Calendar, Publishing and social accounts."""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import jwt
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agents.workforce import PLATFORMS, fingerprint, request_approval
from app.api.common import get_owned, ser
from app.config import get_settings
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import (Approval, ContentCalendarEntry, ContentItem, MediaFile, Notification, PublishedPost, SocialAccount,
                        User, utcnow)
from app.publishing.providers import PROVIDERS, ProviderError, get_provider
from app.security import CredentialVault
from app.services.jobs import PublishBlocked, assert_publishable
from app.services.storage import get_storage
from app.worker import enqueue

router = APIRouter(tags=["content"])


def item_out(db: Session, i: ContentItem) -> dict:
    d = ser(i)
    if i.media_file_id:
        m = db.get(MediaFile, i.media_file_id)
        if m:
            key = m.thumbnail_key or (m.storage_key if m.kind == "image" else None)
            d["preview_url"] = get_storage().signed_url(key, 3600) if key else None
            d["media"] = {"filename": m.filename, "kind": m.kind, "width": m.width, "height": m.height,
                          "codec": m.video_codec}
            if m.kind in ("video", "render"):
                # the owner must be able to watch exactly what they approve: the browser proxy if one
                # exists, otherwise the rendered file itself (H.264 plays everywhere; HEVC/ProRes may not)
                play_key = m.proxy_key or m.storage_key
                d["video_url"] = get_storage().signed_url(play_key, 3600) if play_key else None
    ap = db.query(Approval).filter_by(content_item_id=i.id).order_by(Approval.created_at.desc()).first()
    d["approval"] = ser(ap) if ap else None
    return d


# --------------------------------------------------------------------------- content items
@router.get("/content")
def list_content(kind: Optional[str] = None, status: Optional[str] = None, project_id: Optional[str] = None,
                 limit: int = 100, db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = db.query(ContentItem).filter_by(owner_id=user.id)
    if kind:
        q = q.filter(ContentItem.kind.in_(kind.split(",")))
    if status:
        q = q.filter(ContentItem.status.in_(status.split(",")))
    if project_id:
        q = q.filter_by(project_id=project_id)
    return [item_out(db, i) for i in q.order_by(ContentItem.created_at.desc()).limit(min(limit, 300))]


class ContentIn(BaseModel):
    kind: str = Field(pattern="^(research|strategy|idea|script|caption|design|video|post|report|feedback)$")
    title: str = Field(min_length=1, max_length=300)
    body: str = ""
    data: Dict[str, Any] = {}
    platform: Optional[str] = None
    project_id: Optional[str] = None
    media_file_id: Optional[str] = None


@router.post("/content", status_code=201)
def create_content(body: ContentIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    if body.platform and body.platform not in PLATFORMS:
        raise HTTPException(400, "Unknown platform")
    if body.media_file_id:
        get_owned(db, MediaFile, body.media_file_id, user.id)
    i = ContentItem(owner_id=user.id, **body.model_dump())
    db.add(i)
    db.commit()
    return item_out(db, i)


class ContentPatch(BaseModel):
    title: Optional[str] = Field(None, max_length=300)
    body: Optional[str] = None
    data: Optional[Dict[str, Any]] = None
    platform: Optional[str] = None


@router.get("/content/{cid}")
def get_content(cid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    return item_out(db, get_owned(db, ContentItem, cid, user.id))


@router.patch("/content/{cid}")
def update_content(cid: str, body: ContentPatch, request: Request, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    i = get_owned(db, ContentItem, cid, user.id)
    if i.status == "published":
        raise HTTPException(409, "Published content cannot be edited")
    for k, v in body.model_dump(exclude_none=True).items():
        setattr(i, k, v)
    if i.status in ("approved", "scheduled"):
        # Editing approved content invalidates the approval (fingerprint check) and cancels schedules.
        i.status = "draft"
        db.query(PublishedPost).filter_by(content_item_id=i.id, status="scheduled").update({"status": "cancelled"})
    audit(db, request, user.id, "content.update", "content_item", i.id)
    db.commit()
    return item_out(db, i)


@router.post("/content/{cid}/submit", status_code=201)
def submit_for_approval(cid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    i = get_owned(db, ContentItem, cid, user.id)
    if db.query(Approval).filter_by(content_item_id=i.id, status="pending").first():
        raise HTTPException(409, "Already waiting for approval")
    request_approval(db, i)
    db.commit()
    return item_out(db, i)


def _free_design_image(db: Session, media_id: Optional[str], keep_item: Optional[str] = None) -> None:
    """A design's rendered PNG belongs to the design: remove it when nothing else uses it."""
    from app.models import BrandAsset, Project, TimelineClip
    if not media_id:
        return
    m = db.get(MediaFile, media_id)
    if not m or m.kind != "image" or not (m.filename or "").startswith("design-"):
        return
    q = db.query(ContentItem).filter(ContentItem.media_file_id == m.id)
    if keep_item:
        q = q.filter(ContentItem.id != keep_item)
    if q.first() or db.query(TimelineClip).filter_by(media_file_id=m.id).first() \
            or db.query(BrandAsset).filter_by(media_file_id=m.id).first():
        return
    st = get_storage()
    for k in (m.storage_key, m.proxy_key, m.thumbnail_key):
        if k:
            st.delete(k)
    db.delete(m)


@router.delete("/content/{cid}")
def delete_content(cid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Delete one research result, idea, script, caption, design, report... with its approval requests,
    calendar entries and publishing history. Nothing already posted on a social network is touched."""
    i = get_owned(db, ContentItem, cid, user.id)
    if db.query(PublishedPost).filter_by(content_item_id=i.id, status="publishing").first():
        raise HTTPException(409, "This is being published right now. Try again in a minute.")
    media_id = i.media_file_id if i.kind == "design" else None
    audit(db, request, user.id, "content.delete", "content_item", i.id, kind=i.kind, title=i.title[:120])
    db.delete(i)
    db.flush()
    _free_design_image(db, media_id)
    db.commit()
    return {"deleted": True}


# --------------------------------------------------------------------------- approvals
@router.delete("/approvals/{aid}")
def remove_approval(aid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Take a request out of the Approval Centre. The content stays (as a draft) in its own page."""
    ap = db.get(Approval, aid)
    item = db.get(ContentItem, ap.content_item_id) if ap else None
    if not ap or item.owner_id != user.id:
        raise HTTPException(404, "Approval not found")
    if db.query(PublishedPost).filter(PublishedPost.content_item_id == item.id,
                                      PublishedPost.status.in_(("scheduled", "publishing"))).first():
        raise HTTPException(409, "This content is scheduled to publish. Cancel the post in Publishing first.")
    latest = db.query(Approval).filter_by(content_item_id=item.id).order_by(Approval.created_at.desc()).first()
    audit(db, request, user.id, "approval.remove", "content_item", item.id, approval_id=ap.id, status=ap.status)
    db.delete(ap)
    if latest and latest.id == ap.id and item.status != "published":
        item.status = "draft"
    db.commit()
    return {"deleted": True}


@router.get("/approvals")
def list_approvals(status: str = "pending", db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = (db.query(Approval, ContentItem).join(ContentItem, ContentItem.id == Approval.content_item_id)
         .filter(ContentItem.owner_id == user.id))
    if status != "all":
        q = q.filter(Approval.status == status)
    return [{**ser(a), "content": item_out(db, c)} for a, c in q.order_by(Approval.created_at.desc()).limit(200)]


class DecisionIn(BaseModel):
    decision: str = Field(pattern="^(approve|request_changes|reject)$")
    notes: str = ""


@router.post("/approvals/{aid}/decide")
def decide(aid: str, body: DecisionIn, request: Request, db: Session = Depends(get_db),
           user: User = Depends(require_role("owner"))):
    """Only the owner can approve. The approval binds to the exact content (fingerprint)."""
    ap = db.get(Approval, aid)
    item = db.get(ContentItem, ap.content_item_id) if ap else None
    if not ap or item.owner_id != user.id:
        raise HTTPException(404, "Approval not found")
    if ap.status != "pending":
        raise HTTPException(409, f"Already {ap.status}")
    if body.decision == "request_changes" and not body.notes.strip():
        raise HTTPException(400, "Tell the team what to change")
    ap.status = {"approve": "approved", "request_changes": "changes_requested", "reject": "rejected"}[body.decision]
    ap.owner_notes, ap.decided_by, ap.decided_at = body.notes, user.id, utcnow()
    ap.content_fingerprint = fingerprint(item)
    item.status = ap.status
    audit(db, request, user.id, f"approval.{ap.status}", "content_item", item.id, approval_id=ap.id)
    db.commit()
    return {**ser(ap), "content": item_out(db, item)}


# --------------------------------------------------------------------------- calendar
class CalendarIn(BaseModel):
    title: str = Field(min_length=1, max_length=300)
    scheduled_at: datetime
    platform: Optional[str] = None
    content_item_id: Optional[str] = None
    notes: str = ""


@router.get("/calendar")
def calendar(start: datetime, end: datetime, db: Session = Depends(get_db), user: User = Depends(current_user)):
    es = (db.query(ContentCalendarEntry).filter(ContentCalendarEntry.owner_id == user.id,
                                                 ContentCalendarEntry.scheduled_at >= start, ContentCalendarEntry.scheduled_at < end)
          .order_by(ContentCalendarEntry.scheduled_at).all())
    posts = (db.query(PublishedPost, ContentItem).join(ContentItem, ContentItem.id == PublishedPost.content_item_id)
             .filter(ContentItem.owner_id == user.id, PublishedPost.scheduled_at >= start, PublishedPost.scheduled_at < end).all())
    return {"entries": [ser(e) for e in es],
            "posts": [{**ser(p), "title": c.title} for p, c in posts]}


@router.post("/calendar", status_code=201)
def add_calendar(body: CalendarIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    if body.content_item_id:
        get_owned(db, ContentItem, body.content_item_id, user.id)
    e = ContentCalendarEntry(owner_id=user.id, **body.model_dump())
    db.add(e)
    db.commit()
    return ser(e)


class CalendarPatch(BaseModel):
    title: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: Optional[str] = Field(None, pattern="^(planned|cancelled)$")
    notes: Optional[str] = None


@router.patch("/calendar/{eid}")
def patch_calendar(eid: str, body: CalendarPatch, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    e = get_owned(db, ContentCalendarEntry, eid, user.id)
    for k, v in body.model_dump(exclude_none=True).items():
        setattr(e, k, v)
    db.commit()
    return ser(e)


@router.delete("/calendar/{eid}")
def delete_calendar(eid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    db.delete(get_owned(db, ContentCalendarEntry, eid, user.id))
    db.commit()
    return {"deleted": True}


# --------------------------------------------------------------------------- publishing
class ScheduleIn(BaseModel):
    content_item_id: str
    social_account_id: str
    scheduled_at: Optional[datetime] = None  # None = publish as soon as the worker picks it up
    privacy: str = Field("private", pattern="^(public|unlisted|private)$")


@router.post("/publishing/schedule", status_code=201)
def schedule(body: ScheduleIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    item = get_owned(db, ContentItem, body.content_item_id, user.id)
    acct = get_owned(db, SocialAccount, body.social_account_id, user.id)
    try:
        ap = assert_publishable(db, item)
    except PublishBlocked as exc:
        raise HTTPException(403, str(exc))
    provider = get_provider(acct.platform)
    if not provider.available:
        raise HTTPException(400, f"{provider.display} publishing is not available yet. {provider.requirements}")
    if acct.status != "connected":
        raise HTTPException(400, "Reconnect this account first")
    if provider.public_only and body.privacy != "public":
        raise HTTPException(400, f"{provider.display} posts are always public. Choose Public to post here.")
    when = body.scheduled_at or utcnow()
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    item.data = {**(item.data or {}), "privacy": body.privacy}
    ap.content_fingerprint = fingerprint(item)  # privacy is part of what the owner just confirmed
    post = PublishedPost(content_item_id=item.id, approval_id=ap.id, social_account_id=acct.id, platform=acct.platform,
                         scheduled_at=when, status="scheduled")
    db.add(post)
    item.status = "scheduled"
    db.add(ContentCalendarEntry(owner_id=user.id, content_item_id=item.id, social_account_id=acct.id, title=item.title,
                                platform=acct.platform, scheduled_at=when, status="scheduled"))
    audit(db, request, user.id, "publishing.schedule", "content_item", item.id, platform=acct.platform, at=when.isoformat())
    db.commit()
    return ser(post)


@router.get("/publishing/posts")
def list_posts(db: Session = Depends(get_db), user: User = Depends(current_user)):
    rows = (db.query(PublishedPost, ContentItem).join(ContentItem, ContentItem.id == PublishedPost.content_item_id)
            .filter(ContentItem.owner_id == user.id).order_by(PublishedPost.created_at.desc()).limit(200).all())
    return [{**ser(p), "title": c.title} for p, c in rows]


@router.post("/publishing/posts/{pid}/cancel")
def cancel_post(pid: str, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    p = db.get(PublishedPost, pid)
    if not p or db.get(ContentItem, p.content_item_id).owner_id != user.id:
        raise HTTPException(404, "Post not found")
    if p.status not in ("scheduled", "failed"):
        raise HTTPException(409, f"Cannot cancel a post that is {p.status}")
    p.status = "cancelled"
    db.commit()
    return ser(p)


@router.delete("/publishing/posts/{pid}")
def delete_post(pid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    """Remove a post from the publishing list (and its stats). A post already live on the platform stays
    there: delete it on the platform itself."""
    p = db.get(PublishedPost, pid)
    item = db.get(ContentItem, p.content_item_id) if p else None
    if not p or item.owner_id != user.id:
        raise HTTPException(404, "Post not found")
    if p.status == "publishing":
        raise HTTPException(409, "This post is being published right now. Try again in a minute.")
    if p.status == "scheduled":
        db.query(ContentCalendarEntry).filter_by(content_item_id=item.id, social_account_id=p.social_account_id,
                                                 scheduled_at=p.scheduled_at).delete()
    audit(db, request, user.id, "publishing.remove", "content_item", item.id, post_id=p.id, status=p.status)
    db.delete(p)
    db.flush()
    if item.status == "scheduled" and not db.query(PublishedPost).filter_by(content_item_id=item.id, status="scheduled").first():
        item.status = "approved"
    db.commit()
    return {"deleted": True}


@router.post("/publishing/posts/{pid}/retry", status_code=202)
def retry_post(pid: str, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    p = db.get(PublishedPost, pid)
    if not p or db.get(ContentItem, p.content_item_id).owner_id != user.id:
        raise HTTPException(404, "Post not found")
    if p.status != "failed":
        raise HTTPException(409, "Only failed posts can be retried")
    p.status = "scheduled"
    db.commit()
    enqueue("publish", p.id)
    return ser(p)


# --------------------------------------------------------------------------- social accounts
@router.get("/social/providers")
def providers():
    return [p.status() for p in PROVIDERS.values()]


@router.get("/social/accounts")
def accounts(db: Session = Depends(get_db), user: User = Depends(current_user)):
    return [ser(a) for a in db.query(SocialAccount).filter_by(owner_id=user.id).all()]


@router.get("/social/{platform}/connect")
def connect(platform: str, user: User = Depends(require_role("owner"))):
    p = get_provider(platform)
    if not (p.available and p.configured()):
        raise HTTPException(400, f"{p.display} is not configured: {p.requirements}")
    state = jwt.encode({"sub": user.id, "p": platform, "exp": int(utcnow().timestamp()) + 600}, get_settings().secret_key,
                       algorithm="HS256")
    return {"auth_url": p.auth_url(state)}


@router.get("/social/{platform}/callback", include_in_schema=False)
def callback(platform: str, request: Request, code: str = Query(None), state: str = Query(...), error: Optional[str] = None,
             db: Session = Depends(get_db)):
    front = get_settings().frontend_origins[0]
    done = RedirectResponse
    if get_settings().desktop_mode:
        # the desktop app opens Google sign-in in the normal browser, which has no CoreGrow session:
        # show a plain "done" page there; the app's Settings page refreshes when you switch back to it
        def done(url: str):
            from fastapi.responses import HTMLResponse
            ok = "connected=" in url
            text = (f"{platform.title()} is connected." if ok else f"Couldn't connect {platform.title()}. CoreGrow shows the reason under notifications.")
            return HTMLResponse(f"<!doctype html><meta charset=utf-8><title>CoreGrow</title><body style=\"font:16px system-ui;"
                                f"background:#0b0f17;color:#e3e7ed;display:grid;place-items:center;height:100vh;margin:0\">"
                                f"<div style=\"text-align:center\"><h2>{text}</h2><p>You can close this tab and go back to CoreGrow.</p></div>")
    try:
        st = jwt.decode(state, get_settings().secret_key, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(400, "Invalid or expired connection request")
    if error or not code:
        return done(f"{front}/settings?social_error={platform}")
    if st.get("p") != platform:
        raise HTTPException(400, "Invalid or expired connection request")
    p = get_provider(platform)
    try:
        tokens = p.exchange(code)
        # one sign-in can give several accounts (e.g. every Facebook Page the owner manages)
        infos = p.accounts(tokens) if hasattr(p, "accounts") else [{**p.account_info(tokens), "tokens": tokens}]
    except ProviderError as exc:
        db.add(Notification(user_id=st["sub"], kind="error", title=f"{p.display} connection failed", body=str(exc)))
        db.commit()
        return done(f"{front}/settings?social_error={platform}")
    vault = CredentialVault()
    for info in infos:
        acct = db.query(SocialAccount).filter_by(owner_id=st["sub"], platform=platform, external_id=info["external_id"]).first()
        if not acct:
            acct = SocialAccount(owner_id=st["sub"], platform=platform, external_id=info["external_id"])
            db.add(acct)
        acct.account_name = info["account_name"]
        acct.encrypted_tokens = vault.encrypt(info["tokens"])
        acct.scopes, acct.status = (tokens.get("scope") or "").split(), "connected"
        db.flush()
        audit(db, request, st["sub"], "social.connect", "social_account", acct.id, platform=platform)
    db.commit()
    return done(f"{front}/settings?connected={platform}")


@router.delete("/social/accounts/{aid}")
def disconnect(aid: str, request: Request, forget: bool = False, db: Session = Depends(get_db),
               user: User = Depends(require_role("owner"))):
    """Disconnect: forget the sign-in and cancel scheduled posts. forget=true on an already disconnected account
    removes it from the list (past posts keep their history)."""
    a = get_owned(db, SocialAccount, aid, user.id)
    if forget:
        if a.status == "connected":
            raise HTTPException(409, "Disconnect the account first")
        audit(db, request, user.id, "social.remove", "social_account", a.id, platform=a.platform)
        db.delete(a)
        db.commit()
        return {"deleted": True}
    a.encrypted_tokens, a.status = None, "disconnected"
    db.query(PublishedPost).filter_by(social_account_id=a.id, status="scheduled").update({"status": "cancelled"})
    audit(db, request, user.id, "social.disconnect", "social_account", a.id)
    db.commit()
    return ser(a)


# --------------------------------------------------------------------------- design studio
class DesignIn(BaseModel):
    format: str = "youtube_thumbnail"
    headline: str = Field(min_length=1, max_length=120)
    subline: str = Field("", max_length=200)
    background_media_id: Optional[str] = None
    project_id: Optional[str] = None


class DesignUpdate(BaseModel):
    design: Dict[str, Any]


def _design_images(db: Session, user: User, spec: Dict[str, Any]) -> Dict[str, bytes]:
    from pathlib import Path as _P

    from app.services.storage import ensure_local

    images = {}
    for ref, mid in (spec.get("refs") or {}).items():
        m = get_owned(db, MediaFile, mid, user.id)
        if m.kind != "image":
            raise HTTPException(400, f"'{m.filename}' is not a picture")
        images[ref] = _P(ensure_local(m.storage_key, f"design/{m.id}")).read_bytes()
    return images


def _check_spec(spec: Dict[str, Any]) -> None:
    for k in ("width", "height", "layers"):
        if k not in spec:
            raise HTTPException(400, f"Design is missing '{k}'")
    if not (16 <= int(spec["width"]) <= 8000 and 16 <= int(spec["height"]) <= 8000):
        raise HTTPException(400, "Design size must be between 16 and 8000 pixels")
    if len(spec["layers"]) > 200:
        raise HTTPException(400, "A design can have up to 200 layers")


def _render_design(db: Session, user: User, spec: Dict[str, Any], name: str) -> MediaFile:
    import tempfile
    from pathlib import Path as _P

    from app.services import design as design_svc
    from app.services.media import ingest_file

    images = _design_images(db, user, spec)
    try:
        png = design_svc.render(spec, images)
    except Exception as exc:
        raise HTTPException(400, f"Design could not be rendered: {exc}")
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        fh.write(png)
    m = ingest_file(db, user.id, fh.name, name, None, kind_hint="image")
    m.width, m.height, m.status = spec["width"], spec["height"], "ready"
    _P(fh.name).unlink(missing_ok=True)
    return m


class DesignSpecIn(BaseModel):
    design: Dict[str, Any]
    title: str = Field("Design", max_length=200)
    project_id: Optional[str] = None


@router.post("/designs/preview")
def preview_design(body: DesignUpdate, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """A quick, smaller render of a design while it is being edited; nothing is saved."""
    from fastapi import Response

    from app.services import design as design_svc

    _check_spec(body.design)
    try:
        png = design_svc.render(body.design, _design_images(db, user, body.design), max_side=960)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f"Design could not be rendered: {exc}")
    return Response(png, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/designs/from-spec", status_code=201)
def design_from_spec(body: DesignSpecIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Save a design as a new item: duplicate, resize to another format, or start from a blank canvas."""
    _check_spec(body.design)
    m = _render_design(db, user, body.design, f"design-{body.title[:30]}.png")
    item = ContentItem(owner_id=user.id, project_id=body.project_id, kind="design", title=body.title,
                       body=body.title, data={"design": body.design}, media_file_id=m.id)
    db.add(item)
    db.commit()
    return item_out(db, item)


@router.get("/designs/fonts")
def design_fonts(user: User = Depends(current_user)):
    """Fonts on this computer for designs, by family with their styles (Bold, Italic, Light...)."""
    from app.services import fonts
    return fonts.listing()


@router.get("/designs/formats")
def design_formats():
    from app.services.design import FORMATS
    return {k: {"width": w, "height": h} for k, (w, h) in FORMATS.items()}


@router.post("/designs", status_code=201)
def create_design(body: DesignIn, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Brand-template design without AI (optional uploaded background, brand logo if present)."""
    from app.models import BrandAsset
    from app.services import design as design_svc

    if body.format not in design_svc.FORMATS:
        raise HTTPException(400, "Unknown format")
    colours = {b.name: b.value.get("hex") for b in db.query(BrandAsset).filter_by(owner_id=user.id, kind="colour")}
    logo = db.query(BrandAsset).filter(BrandAsset.owner_id == user.id, BrandAsset.kind == "logo",
                                       BrandAsset.media_file_id.isnot(None)).first()
    logo_ok = bool(logo and db.get(MediaFile, logo.media_file_id).kind == "image")
    spec = design_svc.thumbnail_template(body.format, body.headline, body.subline,
                                         {"primary": colours.get("Primary") or "#1688FF", "background": colours.get("Background") or "#0B0F17"},
                                         bool(body.background_media_id), logo_ok)
    spec["refs"] = {}
    if body.background_media_id:
        spec["refs"]["background"] = get_owned(db, MediaFile, body.background_media_id, user.id).id
    if logo_ok:
        spec["refs"]["logo"] = logo.media_file_id
    m = _render_design(db, user, spec, f"design-{body.headline[:30]}.png")
    item = ContentItem(owner_id=user.id, project_id=body.project_id, kind="design", title=f"Design: {body.headline}",
                       body=body.headline, data={"design": spec}, media_file_id=m.id)
    db.add(item)
    db.commit()
    return item_out(db, item)


@router.put("/designs/{cid}")
def update_design(cid: str, body: DesignUpdate, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    item = get_owned(db, ContentItem, cid, user.id)
    if item.kind != "design":
        raise HTTPException(400, "Not a design")
    spec = {**(item.data or {}).get("design", {}), **body.design}
    _check_spec(spec)
    old_media = item.media_file_id
    m = _render_design(db, user, spec, f"design-{item.id[:8]}.png")
    item.data = {**(item.data or {}), "design": spec}
    item.media_file_id = m.id
    if item.status in ("approved", "scheduled", "pending_approval"):
        item.status = "draft"  # edited designs need approval again
    db.commit()
    if old_media and old_media != m.id:
        _free_design_image(db, old_media)  # the previous render is no longer used: free its space
        db.commit()
    return item_out(db, item)
