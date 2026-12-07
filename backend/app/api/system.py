"""Hardware dashboard, processing agents and performance settings."""
from fastapi import APIRouter, Depends, Request
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import Project, ProcessingAgent, RenderJob, User
from app.services import hardware
from app.services.performance import PerformanceSettings, get_performance, set_performance
from app.services.processing import agent_out, online_agents

router = APIRouter(tags=["hardware"])


@router.get("/system/hardware")
def hardware_dashboard(db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Live hardware of every processing agent plus active renders (speed, ETA, memory)."""
    s = get_settings()
    this = None
    if s.celery_eager:  # this API process is the processing agent: read the machine directly
        this = {**hardware.static_info(), "metrics": hardware.live_metrics(), "acceleration": hardware.acceleration()}
    agents = [agent_out(a) for a in db.query(ProcessingAgent).order_by(ProcessingAgent.last_seen_at.desc()).limit(20)]
    renders = []
    q = (db.query(RenderJob, Project).join(Project, Project.id == RenderJob.project_id)
         .filter(Project.owner_id == user.id, RenderJob.status.in_(("queued", "rendering", "quality_check")))
         .order_by(RenderJob.created_at.desc()).limit(10))
    for j, p in q:
        renders.append({"id": j.id, "project": p.name, "project_id": p.id, "status": j.status, "progress": j.progress,
                        "label": (j.plan or {}).get("label"), "duration_s": (j.plan or {}).get("duration_s"),
                        "processing": j.processing})
    return {"mode": "single-machine" if s.celery_eager else "distributed", "location": s.processing_location,
            "this_machine": this, "agents": agents, "online_agents": len(online_agents(db)),
            "renders": renders, "performance": get_performance(db, user.id).model_dump()}


@router.post("/system/hardware/rescan")
def rescan(request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    """Re-detect GPUs and re-test hardware encoders/decoders (e.g. after a driver update)."""
    info = hardware.static_info(refresh=True)
    accel = hardware.acceleration(refresh=True)
    audit(db, request, user.id, "hardware.rescan", "system", None, method=accel["method"])
    db.commit()
    return {**info, "acceleration": accel}


@router.get("/system/performance")
def read_performance(db: Session = Depends(get_db), user: User = Depends(current_user)):
    return get_performance(db, user.id).model_dump()


@router.put("/system/performance")
def write_performance(body: PerformanceSettings, request: Request, db: Session = Depends(get_db),
                      user: User = Depends(require_role("owner"))):
    out = set_performance(db, user.id, body)
    audit(db, request, user.id, "performance.update", "user", user.id, **body.model_dump())
    db.commit()
    return out.model_dump()


@router.get("/system/email")
def email_status(db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    """Email configuration and the last real delivery result (never assumed)."""
    from app.models import AuditLog
    from app.services import email as mail
    last_ok = (db.query(AuditLog).filter(AuditLog.action == "email.sent").order_by(AuditLog.created_at.desc()).first())
    last_fail = (db.query(AuditLog).filter(AuditLog.action == "email.failed").order_by(AuditLog.created_at.desc()).first())
    st = mail.status()
    return {**st, "account_email": user.email,
            "last_delivery": {"at": last_ok.created_at, **(last_ok.details or {})} if last_ok else None,
            "last_failure": {"at": last_fail.created_at, **(last_fail.details or {})} if last_fail else None,
            "verified_working": bool(st["backend"] == "smtp" and last_ok
                                     and str((last_ok.details or {}).get("detail", "")).startswith("accepted by")
                                     and (not last_fail or last_ok.created_at >= last_fail.created_at))}


@router.post("/system/email/test")
def email_test(request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("owner"))):
    """Send a test message to the owner's address now and report the real outcome."""
    from app.security import rate_limiter
    from app.services import email as mail
    from fastapi import HTTPException
    if not rate_limiter.hit(f"emailtest:{user.id}", 5, 3600):
        raise HTTPException(429, "Too many test emails. Try again later.")
    m = mail.test_message(user.email)
    msg = mail.build(user.email, m["subject"], m["text"], m["html"])
    try:
        detail = mail.deliver(msg)
        ok = True
    except Exception as exc:
        detail, ok = str(exc)[:300], False
    audit(db, request, user.id, "email.sent" if ok else "email.failed", "email", None,
          purpose="test", to=user.email[0] + "***@" + user.email.split("@")[-1], detail=detail)
    db.commit()
    if not ok:
        raise HTTPException(502, f"Test email failed: {detail}")
    return {"ok": True, "detail": detail}


# ---- API keys (desktop app: the owner pastes them here instead of editing .env)
from typing import Optional as _Opt  # noqa: E402

from pydantic import BaseModel as _BM  # noqa: E402


class AppKeysIn(_BM):
    openai_api_key: _Opt[str] = None        # None = leave unchanged, "" = remove
    google_client_id: _Opt[str] = None
    google_client_secret: _Opt[str] = None
    openai_model: _Opt[str] = None          # gpt-5 | gpt-5-mini | gpt-5-nano
    anthropic_api_key: _Opt[str] = None     # Claude
    claude_model: _Opt[str] = None          # claude-opus-5-5 | claude-sonnet-5-5 | claude-haiku-5-5
    ai_provider: _Opt[str] = None           # openai | claude (which one runs text AI)
    meta_app_id: _Opt[str] = None           # Facebook + Instagram (one Meta app)
    meta_app_secret: _Opt[str] = None
    meta_config_id: _Opt[str] = None        # Facebook Login for Business configuration (needed for Instagram)


@router.get("/system/app-keys")
def app_keys(user: User = Depends(require_role("owner"))):
    from app.services import appkeys
    return appkeys.status()


@router.put("/system/app-keys")
def save_app_keys(body: AppKeysIn, request: Request, db: Session = Depends(get_db),
                  user: User = Depends(require_role("owner"))):
    from fastapi import HTTPException
    from app.services import appkeys
    if not appkeys.editable():
        raise HTTPException(403, "On a server, keys are set in the server's environment file, not here.")
    if (request.client.host if request.client else "") not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "Keys can only be changed on this computer.")
    values = {}
    try:
        for field in appkeys.FIELDS:
            v = getattr(body, field)
            if v is not None:
                values[field] = appkeys.validate(field, v)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if not values:
        raise HTTPException(400, "Nothing to save.")
    if values.get("openai_api_key"):
        problem = appkeys.test_openai(values["openai_api_key"])
        if problem:
            raise HTTPException(400, problem)
    if values.get("anthropic_api_key"):
        problem = appkeys.test_claude(values["anthropic_api_key"], values.get("claude_model"))
        if problem:
            raise HTTPException(400, problem)
    if values.get("meta_app_id") or values.get("meta_app_secret"):
        s = get_settings()
        app_id, secret = values.get("meta_app_id", s.meta_app_id), values.get("meta_app_secret", s.meta_app_secret)
        if app_id and secret:
            problem = appkeys.test_meta(app_id, secret)
            if problem:
                raise HTTPException(400, problem)
    if values.get("ai_provider") == "claude" and not (values.get("anthropic_api_key") or get_settings().anthropic_api_key):
        raise HTTPException(400, "Save a Claude API key first, then choose Claude.")
    if values.get("ai_provider") == "openai" and not (values.get("openai_api_key") or get_settings().openai_api_key):
        raise HTTPException(400, "Save an OpenAI API key first, then choose OpenAI.")
    appkeys.save(values)
    audit(db, request, user.id, "settings.keys_changed", "settings", None,
          changed=sorted(k for k in values), removed=sorted(k for k, v in values.items() if not v))
    db.commit()
    return appkeys.status()


@router.post("/system/app-keys/test")
def test_app_keys(request: Request, user: User = Depends(require_role("owner"))):
    """Run a tiny real AI request with the saved key and say plainly whether AI works."""
    from app.agents import llm
    from app.services import appkeys
    problem = appkeys.test_saved()
    who = "Claude" if llm.provider() == "claude" else "OpenAI"
    return {"ok": problem is None, "message": problem or f"AI is working: {who} answered a test request."}
