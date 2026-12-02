"""Owner performance settings: GPU use, memory limits, threads, processing location, proxies, autosave.

Stored in the owner's profile preferences; defaults come from the environment.
"""
from typing import Any, Dict, Literal

from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import Profile


class PerformanceSettings(BaseModel):
    gpu: Literal["auto", "off"] = "auto"  # auto = use a verified hardware encoder when one exists
    hw_decode: bool = True
    memory_limit_percent: int = Field(70, ge=20, le=95)  # max share of total RAM one render may use
    max_threads: int = Field(0, ge=0, le=256)  # 0 = automatic
    processing: Literal["local_first", "local_only", "cloud"] = "local_first"
    proxy_height: Literal[540, 720, 1080] = 720
    proxy_threshold_height: int = Field(1440, ge=720, le=4320)  # make proxies for footage taller than this
    autosave_seconds: int = Field(15, ge=5, le=600)


def defaults() -> PerformanceSettings:
    s = get_settings()
    return PerformanceSettings(gpu="auto" if s.gpu_encoding else "off", hw_decode=s.hw_decoding,
                               memory_limit_percent=s.render_memory_limit_percent)


def get_performance(db: Session, user_id: str) -> PerformanceSettings:
    p = db.query(Profile).filter_by(user_id=user_id).first()
    stored: Dict[str, Any] = ((p.preferences or {}).get("performance") or {}) if p else {}
    return PerformanceSettings(**{**defaults().model_dump(), **stored})


def set_performance(db: Session, user_id: str, values: PerformanceSettings) -> PerformanceSettings:
    p = db.query(Profile).filter_by(user_id=user_id).first()
    if p is None:
        p = Profile(user_id=user_id)
        db.add(p)
    p.preferences = {**(p.preferences or {}), "performance": values.model_dump()}
    db.commit()
    return values
