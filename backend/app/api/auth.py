"""Authentication: sign-in sessions, logout, password change, forgot/reset password, email verification.

Security properties
* Passwords: bcrypt (sha256 pre-hash), minimum 12 characters; never stored or logged in clear.
* Sessions: server-side rows referenced by the JWT (`sid`), so logout and password changes really end
  them. Cookie is httpOnly + SameSite=Lax (+ Secure behind HTTPS).
* Reset / verification links: 256-bit random, single-use, time-limited; only their SHA-256 is stored.
  A new reset request invalidates earlier unused links.
* No account enumeration: forgot-password always answers the same way, sends mail in the background,
  and silently limits repeated requests per address. Per-IP rate limits apply.
* Every security event is written to the audit log; the owner is emailed when the password changes.
"""
from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy.orm import Session

from app.api.common import ser
from app.config import get_settings
from app.db import get_db
from app.deps import COOKIE_NAME, _aware, audit, current_user
from app.models import AuthSession, AuthToken, Profile, User, utcnow
from app.security import (create_access_token, hash_password, new_url_token, rate_limiter, token_digest,
                          verify_password)
from app.services import email as mail

router = APIRouter(prefix="/auth", tags=["auth"])

FORGOT_REPLY = {"ok": True, "message": "If that email belongs to a Coregrow AI account, a reset link is on its way. "
                                       "Check your inbox (and spam folder). The link expires soon and works once."}


class LoginIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=512)


class PasswordIn(BaseModel):
    current_password: str
    new_password: str = Field(min_length=12, max_length=512)


class ProfileIn(BaseModel):
    display_name: Optional[str] = Field(None, max_length=120)
    company: Optional[str] = Field(None, max_length=160)
    industry: Optional[str] = Field(None, max_length=160)
    timezone: Optional[str] = Field(None, max_length=60)


class ForgotIn(BaseModel):
    email: EmailStr


class ResetIn(BaseModel):
    token: str = Field(min_length=20, max_length=200)
    new_password: str = Field(min_length=12, max_length=512)


class TokenIn(BaseModel):
    token: str = Field(min_length=20, max_length=200)


def _ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def _me(db: Session, user: User):
    prof = db.query(Profile).filter_by(user_id=user.id).first()
    return {"user": ser(user), "profile": ser(prof) if prof else None,
            "email_verified": user.email_verified_at is not None}


def _start_session(db: Session, request: Request, response: Response, user: User) -> AuthSession:
    s = get_settings()
    sess = AuthSession(user_id=user.id, expires_at=utcnow() + timedelta(minutes=s.access_token_minutes),
                       ip=_ip(request), user_agent=(request.headers.get("user-agent") or "")[:300])
    db.add(sess)
    db.flush()
    token = create_access_token(user.id, user.role, sess.id)
    response.set_cookie(COOKIE_NAME, token, httponly=True, secure=s.cookie_secure, samesite="lax",
                        max_age=s.access_token_minutes * 60, path="/")
    return sess


def _revoke_sessions(db: Session, user_id: str, keep: Optional[str] = None) -> int:
    n = 0
    for sess in db.query(AuthSession).filter(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None)).all():
        if sess.id != keep:
            sess.revoked_at = utcnow()
            n += 1
    return n


# --------------------------------------------------------------------------- first run (desktop app only)
class SetupIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=512)
    display_name: Optional[str] = Field(None, max_length=120)


def _setup_allowed(request: Request, db: Session) -> bool:
    """Only the desktop app, only from this computer, only while no account exists at all."""
    return (get_settings().desktop_mode and _ip(request) in ("127.0.0.1", "::1")
            and db.query(User).count() == 0)


@router.get("/setup-status")
def setup_status(request: Request, db: Session = Depends(get_db)):
    return {"needs_setup": _setup_allowed(request, db)}


@router.post("/setup-owner", status_code=201)
def setup_owner(body: SetupIn, request: Request, response: Response, db: Session = Depends(get_db)):
    if not _setup_allowed(request, db):
        raise HTTPException(403, "Setup is already complete. Sign in instead.")
    email_addr = body.email.lower()
    user = User(email=email_addr, password_hash=hash_password(body.password), role="owner")
    db.add(user)
    db.flush()
    db.add(Profile(user_id=user.id, display_name=body.display_name or email_addr.split("@")[0], company="Coregrow",
                   industry="Digital growth & content for SMEs"))
    user.last_login_at = utcnow()
    sess = _start_session(db, request, response, user)
    audit(db, request, user.id, "auth.owner_created", "user", user.id, via="desktop_setup")
    db.commit()
    return {**_me(db, user), "token_type": "cookie"}


# --------------------------------------------------------------------------- sign in / out
@router.post("/login")
def login(body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)):
    ip = _ip(request)
    s = get_settings()
    if not rate_limiter.hit(f"login:{ip}", s.login_rate_limit_per_minute) or \
            not rate_limiter.hit(f"login:{body.email.lower()}", s.login_rate_limit_per_minute):
        raise HTTPException(429, "Too many sign-in attempts. Wait a minute and try again.")
    user = db.query(User).filter(User.email == body.email.lower()).first()
    if not user or not user.is_active or not verify_password(body.password, user.password_hash):
        audit(db, request, user.id if user else None, "auth.login_failed", email=body.email.lower())
        db.commit()
        raise HTTPException(401, "Email or password is incorrect")
    user.last_login_at = utcnow()
    sess = _start_session(db, request, response, user)
    audit(db, request, user.id, "auth.login", "session", sess.id)
    db.commit()
    return {**_me(db, user), "token_type": "cookie"}


@router.post("/logout")
def logout(request: Request, response: Response, db: Session = Depends(get_db), user: User = Depends(current_user)):
    sess = db.get(AuthSession, getattr(request.state, "session_id", ""))
    if sess:
        sess.revoked_at = utcnow()
    response.delete_cookie(COOKIE_NAME, path="/")
    audit(db, request, user.id, "auth.logout", "session", sess.id if sess else None)
    db.commit()
    return {"ok": True}


@router.get("/me")
def me(db: Session = Depends(get_db), user: User = Depends(current_user)):
    return _me(db, user)


# --------------------------------------------------------------------------- session management
@router.get("/sessions")
def list_sessions(request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    now = utcnow()
    rows = (db.query(AuthSession).filter(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None))
            .order_by(AuthSession.last_seen_at.desc()).all())
    current = getattr(request.state, "session_id", None)
    return [{"id": r.id, "created_at": r.created_at, "last_seen_at": r.last_seen_at, "expires_at": r.expires_at,
             "ip": r.ip, "user_agent": r.user_agent, "current": r.id == current}
            for r in rows if _aware(r.expires_at) > now]


@router.delete("/sessions/{sid}")
def revoke_session(sid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    sess = db.get(AuthSession, sid)
    if not sess or sess.user_id != user.id:
        raise HTTPException(404, "Session not found")
    sess.revoked_at = utcnow()
    audit(db, request, user.id, "auth.session_revoked", "session", sid)
    db.commit()
    return {"ok": True}


@router.post("/sessions/revoke-others")
def revoke_others(request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    n = _revoke_sessions(db, user.id, keep=getattr(request.state, "session_id", None))
    audit(db, request, user.id, "auth.sessions_revoked", count=n)
    db.commit()
    return {"revoked": n}


# --------------------------------------------------------------------------- profile & password
@router.patch("/profile")
def update_profile(body: ProfileIn, request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    prof = db.query(Profile).filter_by(user_id=user.id).first() or Profile(user_id=user.id)
    for k, v in body.model_dump(exclude_none=True).items():
        setattr(prof, k, v)
    db.add(prof)
    audit(db, request, user.id, "profile.update")
    db.commit()
    return _me(db, user)


@router.post("/password")
def change_password(body: PasswordIn, request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    if not rate_limiter.hit(f"pwchange:{user.id}", 10, 600):
        raise HTTPException(429, "Too many attempts. Wait a few minutes.")
    if not verify_password(body.current_password, user.password_hash):
        audit(db, request, user.id, "auth.password_change_failed")
        db.commit()
        raise HTTPException(400, "Current password is incorrect")
    try:
        user.password_hash = hash_password(body.new_password)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    user.password_changed_at = utcnow()
    n = _revoke_sessions(db, user.id, keep=getattr(request.state, "session_id", None))
    audit(db, request, user.id, "auth.password_changed", other_sessions_revoked=n)
    db.commit()
    m = mail.password_changed(user.email, utcnow().strftime("%d %b %Y %H:%M UTC"), _ip(request), "from Settings")
    mail.send(user.email, m["subject"], m["text"], m["html"], purpose="password_changed", user_id=user.id)
    return {"ok": True, "other_sessions_revoked": n}


# --------------------------------------------------------------------------- forgot / reset password
@router.post("/forgot-password")
def forgot_password(body: ForgotIn, request: Request, db: Session = Depends(get_db)):
    s = get_settings()
    ip = _ip(request)
    if not rate_limiter.hit(f"forgot:{ip}", s.password_reset_per_hour, 3600):
        raise HTTPException(429, "Too many reset requests from this network. Try again later.")
    email_addr = body.email.lower()
    token, digest = new_url_token()  # generated for every request so timing does not depend on the account
    user = db.query(User).filter(User.email == email_addr, User.is_active.is_(True)).first()
    if user is None:
        audit(db, request, None, "auth.password_reset_requested_unknown")
        db.commit()
        return FORGOT_REPLY
    recent = db.query(AuthToken).filter(AuthToken.user_id == user.id, AuthToken.purpose == "password_reset",
                                        AuthToken.created_at >= utcnow() - timedelta(hours=1)).count()
    if recent >= 3:  # silent per-account limit: same reply, no email, logged
        audit(db, request, user.id, "auth.password_reset_throttled")
        db.commit()
        return FORGOT_REPLY
    # a new link invalidates every earlier unused one
    for old in db.query(AuthToken).filter(AuthToken.user_id == user.id, AuthToken.purpose == "password_reset",
                                          AuthToken.used_at.is_(None)).all():
        old.used_at = utcnow()
    db.add(AuthToken(user_id=user.id, purpose="password_reset", token_hash=digest, ip=ip,
                     expires_at=utcnow() + timedelta(minutes=s.password_reset_minutes)))
    audit(db, request, user.id, "auth.password_reset_requested")
    db.commit()
    url = f"{s.frontend_url.rstrip('/')}/reset-password#token={token}"
    m = mail.password_reset(user.email, url, s.password_reset_minutes, ip)
    mail.send(user.email, m["subject"], m["text"], m["html"], purpose="password_reset", user_id=user.id)
    return FORGOT_REPLY


def _consume(db: Session, token: str, purpose: str) -> Optional[AuthToken]:
    row = db.query(AuthToken).filter(AuthToken.token_hash == token_digest(token), AuthToken.purpose == purpose).first()
    if row is None or row.used_at is not None or _aware(row.expires_at) <= utcnow():
        return None
    return row


@router.post("/reset-password")
def reset_password(body: ResetIn, request: Request, db: Session = Depends(get_db)):
    if not rate_limiter.hit(f"reset:{_ip(request)}", 20, 3600):
        raise HTTPException(429, "Too many attempts. Try again later.")
    row = _consume(db, body.token, "password_reset")
    user = db.get(User, row.user_id) if row else None
    if row is None or user is None or not user.is_active:
        audit(db, request, None, "auth.password_reset_invalid_link")
        db.commit()
        raise HTTPException(400, "This reset link is invalid, has expired or has already been used. Request a new one.")
    try:
        user.password_hash = hash_password(body.new_password)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    now = utcnow()
    row.used_at = now
    for other in db.query(AuthToken).filter(AuthToken.user_id == user.id, AuthToken.purpose == "password_reset",
                                            AuthToken.used_at.is_(None)).all():
        other.used_at = now
    user.password_changed_at = now
    if user.email_verified_at is None:
        user.email_verified_at = now  # opening the emailed link proves control of the address
    n = _revoke_sessions(db, user.id)
    audit(db, request, user.id, "auth.password_reset", sessions_revoked=n)
    db.commit()
    m = mail.password_changed(user.email, now.strftime("%d %b %Y %H:%M UTC"), _ip(request), "with a reset link")
    mail.send(user.email, m["subject"], m["text"], m["html"], purpose="password_changed", user_id=user.id)
    return {"ok": True, "message": "Password changed. Sign in with your new password. Other sessions were signed out."}


# --------------------------------------------------------------------------- email verification
@router.post("/verify-email/send")
def send_verification(request: Request, db: Session = Depends(get_db), user: User = Depends(current_user)):
    s = get_settings()
    if user.email_verified_at:
        return {"ok": True, "already_verified": True}
    if not rate_limiter.hit(f"verify:{user.id}", 3, 3600):
        raise HTTPException(429, "A verification email was sent recently. Check your inbox or try again later.")
    if not mail.status()["configured"]:
        raise HTTPException(503, "Email delivery is not configured on the server (see Settings → Email).")
    for old in db.query(AuthToken).filter(AuthToken.user_id == user.id, AuthToken.purpose == "email_verify",
                                          AuthToken.used_at.is_(None)).all():
        old.used_at = utcnow()
    token, digest = new_url_token()
    db.add(AuthToken(user_id=user.id, purpose="email_verify", token_hash=digest, ip=_ip(request),
                     expires_at=utcnow() + timedelta(hours=s.email_verify_hours)))
    audit(db, request, user.id, "auth.verification_sent")
    db.commit()
    url = f"{s.frontend_url.rstrip('/')}/verify-email#token={token}"
    m = mail.verify_email(user.email, url, s.email_verify_hours)
    mail.send(user.email, m["subject"], m["text"], m["html"], purpose="email_verify", user_id=user.id)
    return {"ok": True}


@router.post("/verify-email")
def confirm_verification(body: TokenIn, request: Request, db: Session = Depends(get_db)):
    if not rate_limiter.hit(f"verifyconfirm:{_ip(request)}", 30, 3600):
        raise HTTPException(429, "Too many attempts. Try again later.")
    row = _consume(db, body.token, "email_verify")
    if row is None:
        raise HTTPException(400, "This verification link is invalid, has expired or has already been used.")
    user = db.get(User, row.user_id)
    row.used_at = utcnow()
    user.email_verified_at = utcnow()
    audit(db, request, user.id, "auth.email_verified")
    db.commit()
    return {"ok": True, "email": user.email}
