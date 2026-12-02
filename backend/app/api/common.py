from datetime import datetime
from typing import Any, Dict, Iterable, Optional, Type, TypeVar

from fastapi import HTTPException
from sqlalchemy import inspect
from sqlalchemy.orm import Session

from app.db import Base
from app.jsonsafe import finite

T = TypeVar("T", bound=Base)

SECRET_FIELDS = {"password_hash", "encrypted_tokens"}


def ser(obj: Any, exclude: Iterable[str] = ()) -> Dict[str, Any]:
    if obj is None:
        return None  # type: ignore
    ex = set(exclude) | SECRET_FIELDS
    out = {}
    for col in inspect(obj).mapper.column_attrs:
        if col.key in ex:
            continue
        v = getattr(obj, col.key)
        out[col.key] = v.isoformat() if isinstance(v, datetime) else finite(v)
    return out


def get_owned(db: Session, model: Type[T], ident: str, owner_id: str, field: str = "owner_id") -> T:
    obj = db.get(model, ident)
    if obj is None or getattr(obj, field) != owner_id:
        raise HTTPException(404, f"{model.__name__} not found")
    return obj


def page(q, limit: int = 50, offset: int = 0):
    limit = max(1, min(limit, 200))
    return q.limit(limit).offset(max(0, offset)).all()
