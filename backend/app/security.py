"""Password hashing, session tokens, credential encryption and rate limiting."""
import base64
import hashlib
import json
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Any, Deque, Dict, Optional

import bcrypt
import jwt
from cryptography.fernet import Fernet, InvalidToken

from app.config import get_settings

ROLE_RANK = {"viewer": 0, "editor": 1, "admin": 2, "owner": 3}


# --------------------------------------------------------------------------- passwords
def hash_password(password: str) -> str:
    if len(password) < 12:
        raise ValueError("Password must be at least 12 characters")
    # bcrypt only reads 72 bytes; pre-hash so long passphrases keep full entropy.
    digest = base64.b64encode(hashlib.sha256(password.encode()).digest())
    return bcrypt.hashpw(digest, bcrypt.gensalt(rounds=12)).decode()


def verify_password(password: str, hashed: str) -> bool:
    digest = base64.b64encode(hashlib.sha256(password.encode()).digest())
    try:
        return bcrypt.checkpw(digest, hashed.encode())
    except ValueError:
        return False


# --------------------------------------------------------------------------- session tokens
def create_access_token(user_id: str, role: str, session_id: str) -> str:
    s = get_settings()
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user_id,
        "sid": session_id,  # server-side session: revocable (logout, password change/reset)
        "role": role,
        "iat": now,
        "exp": now + timedelta(minutes=s.access_token_minutes),
        "iss": "coregrow",
    }
    return jwt.encode(payload, s.secret_key, algorithm="HS256")


def decode_access_token(token: str) -> Optional[Dict[str, Any]]:
    try:
        return jwt.decode(token, get_settings().secret_key, algorithms=["HS256"], issuer="coregrow")
    except jwt.PyJWTError:
        return None


# --------------------------------------------------------------------------- credential encryption
class CredentialVault:
    """Encrypts OAuth tokens before they touch the database."""

    def __init__(self, key: Optional[str] = None):
        key = key or get_settings().credentials_encryption_key
        if not key:
            raise RuntimeError(
                "CREDENTIALS_ENCRYPTION_KEY is not set. Generate one with "
                "`python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\"`"
            )
        self._f = Fernet(key.encode())

    def encrypt(self, data: Dict[str, Any]) -> str:
        return self._f.encrypt(json.dumps(data).encode()).decode()

    def decrypt(self, token: str) -> Dict[str, Any]:
        try:
            return json.loads(self._f.decrypt(token.encode()))
        except InvalidToken as exc:
            raise RuntimeError("Stored credentials could not be decrypted (key changed?)") from exc


# --------------------------------------------------------------------------- rate limiting
class RateLimiter:
    """Sliding-window limiter. Uses Redis when configured (multi-instance safe), memory otherwise."""

    def __init__(self) -> None:
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()
        self._redis = None
        url = get_settings().redis_url
        if url:
            try:
                import redis

                self._redis = redis.Redis.from_url(url)
                self._redis.ping()
            except Exception:
                self._redis = None

    def hit(self, key: str, limit: int, window_s: int = 60) -> bool:
        """Record a hit. Returns False when the caller is over the limit."""
        if self._redis is not None:
            bucket = f"rl:{key}:{int(time.time() // window_s)}"
            n = self._redis.incr(bucket)
            if n == 1:
                self._redis.expire(bucket, window_s)
            return n <= limit
        now = time.time()
        with self._lock:
            q = self._hits[key]
            while q and q[0] < now - window_s:
                q.popleft()
            if len(q) >= limit:
                return False
            q.append(now)
            return True

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


rate_limiter = RateLimiter()


# --------------------------------------------------------------------------- single-use email tokens
def new_url_token() -> "tuple[str, str]":
    """Return (token for the link, sha256 hex to store). The raw token is never stored."""
    import secrets
    tok = secrets.token_urlsafe(32)
    return tok, hashlib.sha256(tok.encode()).hexdigest()


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()
