from typing import Callable, Optional

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.db import get_db
from datetime import timedelta, timezone

from app.models import AuditLog, AuthSession, User, utcnow
from app.security import ROLE_RANK, decode_access_token

COOKIE_NAME = "cg_session"


def _token_from_request(request: Request) -> Optional[str]:
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request.cookies.get(COOKIE_NAME)


def current_user(request: Request, db: Session = Depends(get_db)) -> User:
    token = _token_from_request(request)
    payload = decode_access_token(token) if token else None
    if not payload:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    user = db.get(User, payload["sub"])
    if not user or not user.is_active:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Account not available")
    sess = db.get(AuthSession, payload.get("sid") or "")
    now = utcnow()
    if (sess is None or sess.user_id != user.id or sess.revoked_at is not None
            or _aware(sess.expires_at) <= now):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Session ended. Sign in again.")
    if now - _aware(sess.last_seen_at) > timedelta(minutes=1):
        sess.last_seen_at = now
        db.commit()
    request.state.user_id = user.id
    request.state.session_id = sess.id
    return user


def _aware(dt):
    return dt.replace(tzinfo=timezone.utc) if dt is not None and dt.tzinfo is None else dt


def require_role(minimum: str) -> Callable[[User], User]:
    def checker(user: User = Depends(current_user)) -> User:
        if ROLE_RANK.get(user.role, -1) < ROLE_RANK[minimum]:
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"Requires {minimum} role")
        return user

    return checker


def audit(db: Session, request: Optional[Request], user_id: Optional[str], action: str,
          entity_type: Optional[str] = None, entity_id: Optional[str] = None, **details) -> None:
    ip = None
    if request is not None and request.client:
        ip = request.client.host
    db.add(AuditLog(user_id=user_id, action=action, entity_type=entity_type, entity_id=entity_id,
                    ip=ip, details=details))
