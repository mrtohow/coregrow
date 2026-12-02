"""Database schema for Coregrow AI.

Portable across PostgreSQL (production) and SQLite (local tests): UUIDs are stored as
36-char strings and structured data uses the generic JSON type (JSONB on Postgres via
the migration).
"""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import (
    JSON, BigInteger, Boolean, DateTime, Float, ForeignKey, Index, Integer, String, Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base


def _uuid() -> str:
    return str(uuid.uuid4())


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class TimestampMixin:
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )


# --------------------------------------------------------------------------- identity
class User(TimestampMixin, Base):
    __tablename__ = "users"
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(200))
    role: Mapped[str] = mapped_column(String(20), default="owner")  # owner|admin|editor|viewer
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    last_login_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    email_verified_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    password_changed_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    storage_quota_bytes: Mapped[Optional[int]] = mapped_column(BigInteger)

    profile: Mapped[Optional["Profile"]] = relationship(back_populates="user", uselist=False, cascade="all, delete-orphan")


class AuthSession(TimestampMixin, Base):
    """A signed-in browser/device. The session id is inside the JWT; revoking the row ends the session."""
    __tablename__ = "auth_sessions"
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    revoked_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    ip: Mapped[Optional[str]] = mapped_column(String(64))
    user_agent: Mapped[Optional[str]] = mapped_column(String(300))


class AuthToken(TimestampMixin, Base):
    """Single-use, time-limited email tokens. Only the SHA-256 of the token is stored."""
    __tablename__ = "auth_tokens"
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    purpose: Mapped[str] = mapped_column(String(30), index=True)  # password_reset | email_verify
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    ip: Mapped[Optional[str]] = mapped_column(String(64))


class Profile(TimestampMixin, Base):
    __tablename__ = "profiles"
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    display_name: Mapped[str] = mapped_column(String(120), default="")
    company: Mapped[str] = mapped_column(String(160), default="Coregrow")
    industry: Mapped[str] = mapped_column(String(160), default="")
    timezone: Mapped[str] = mapped_column(String(60), default="Europe/London")
    preferences: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)

    user: Mapped[User] = relationship(back_populates="profile")


# --------------------------------------------------------------------------- projects & media
class Project(TimestampMixin, Base):
    __tablename__ = "projects"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    kind: Mapped[str] = mapped_column(String(30), default="video")  # video|campaign|general
    status: Mapped[str] = mapped_column(String(20), default="active", index=True)
    last_opened_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))

    timelines: Mapped[List["Timeline"]] = relationship(back_populates="project", cascade="all, delete-orphan")


class MediaFile(TimestampMixin, Base):
    """An original uploaded file. Originals are immutable: edits live in timelines."""
    __tablename__ = "media_files"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[Optional[str]] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"), index=True)
    filename: Mapped[str] = mapped_column(String(400))
    kind: Mapped[str] = mapped_column(String(20), default="video")  # video|audio|image|lut|sidecar|render
    mime: Mapped[str] = mapped_column(String(120), default="application/octet-stream")
    storage_key: Mapped[str] = mapped_column(String(600), unique=True)
    sha256: Mapped[str] = mapped_column(String(64), index=True)
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(20), default="uploaded", index=True)  # uploaded|analysing|ready|failed
    error: Mapped[Optional[str]] = mapped_column(Text)

    width: Mapped[Optional[int]] = mapped_column(Integer)
    height: Mapped[Optional[int]] = mapped_column(Integer)
    fps: Mapped[Optional[str]] = mapped_column(String(20))  # exact rational e.g. "24000/1001"
    duration_s: Mapped[Optional[float]] = mapped_column(Float)
    video_codec: Mapped[Optional[str]] = mapped_column(String(40))
    bit_depth: Mapped[Optional[int]] = mapped_column(Integer)
    chroma: Mapped[Optional[str]] = mapped_column(String(10))
    audio: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    probe: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    camera: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)

    # Colour: never assumed. 'unknown' or 'suspected' requires owner confirmation before log transforms.
    color_profile: Mapped[str] = mapped_column(String(40), default="unknown")
    color_profile_source: Mapped[str] = mapped_column(String(20), default="none")  # metadata|sidecar|owner|suspected|none
    analysis: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    proxy_key: Mapped[Optional[str]] = mapped_column(String(600))
    thumbnail_key: Mapped[Optional[str]] = mapped_column(String(600))


class ProjectAsset(TimestampMixin, Base):
    __tablename__ = "project_assets"
    __table_args__ = (UniqueConstraint("project_id", "media_file_id", name="uq_project_media"),)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(20), default="media")
    media_file_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="CASCADE"))
    brand_asset_id: Mapped[Optional[str]] = mapped_column(ForeignKey("brand_assets.id", ondelete="CASCADE"))
    label: Mapped[str] = mapped_column(String(200), default="")


# --------------------------------------------------------------------------- timeline (.cgproj)
class Timeline(TimestampMixin, Base):
    __tablename__ = "timelines"
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(120), default="Main")
    width: Mapped[int] = mapped_column(Integer, default=1920)
    height: Mapped[int] = mapped_column(Integer, default=1080)
    fps: Mapped[str] = mapped_column(String(20), default="25/1")
    color_space: Mapped[str] = mapped_column(String(20), default="rec709")
    version: Mapped[int] = mapped_column(Integer, default=1)  # optimistic concurrency
    captions: Mapped[List[Dict[str, Any]]] = mapped_column(JSON, default=list)
    export_settings: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    meta: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)

    project: Mapped[Project] = relationship(back_populates="timelines")
    tracks: Mapped[List["TimelineTrack"]] = relationship(
        back_populates="timeline", cascade="all, delete-orphan", order_by="TimelineTrack.index"
    )


class TimelineTrack(TimestampMixin, Base):
    __tablename__ = "timeline_tracks"
    timeline_id: Mapped[str] = mapped_column(ForeignKey("timelines.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(20))  # video|audio|text|graphics|adjustment
    index: Mapped[int] = mapped_column(Integer, default=0)
    name: Mapped[str] = mapped_column(String(80), default="")
    muted: Mapped[bool] = mapped_column(Boolean, default=False)
    locked: Mapped[bool] = mapped_column(Boolean, default=False)
    hidden: Mapped[bool] = mapped_column(Boolean, default=False)
    solo: Mapped[bool] = mapped_column(Boolean, default=False)
    group_name: Mapped[Optional[str]] = mapped_column(String(80))
    volume: Mapped[float] = mapped_column(Float, default=1.0)
    settings: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # audio role, ducking, eq ...

    timeline: Mapped[Timeline] = relationship(back_populates="tracks")
    clips: Mapped[List["TimelineClip"]] = relationship(
        back_populates="track", cascade="all, delete-orphan", order_by="TimelineClip.start"
    )
    transitions: Mapped[List["Transition"]] = relationship(back_populates="track", cascade="all, delete-orphan")


class TimelineClip(TimestampMixin, Base):
    __tablename__ = "timeline_clips"
    track_id: Mapped[str] = mapped_column(ForeignKey("timeline_tracks.id", ondelete="CASCADE"), index=True)
    media_file_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="RESTRICT"), index=True)
    start: Mapped[float] = mapped_column(Float)  # seconds on the timeline
    in_point: Mapped[float] = mapped_column(Float, default=0.0)  # seconds into the source
    out_point: Mapped[float] = mapped_column(Float)
    link_group: Mapped[Optional[str]] = mapped_column(String(36), index=True)  # linked audio/video move together
    properties: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # text, transform, volume, grade, keyframes

    track: Mapped[TimelineTrack] = relationship(back_populates="clips")
    effects: Mapped[List["Effect"]] = relationship(back_populates="clip", cascade="all, delete-orphan", order_by="Effect.order")


class Effect(TimestampMixin, Base):
    __tablename__ = "effects"
    clip_id: Mapped[str] = mapped_column(ForeignKey("timeline_clips.id", ondelete="CASCADE"), index=True)
    type: Mapped[str] = mapped_column(String(40))
    params: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    order: Mapped[int] = mapped_column(Integer, default=0)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)

    clip: Mapped[TimelineClip] = relationship(back_populates="effects")


class Transition(TimestampMixin, Base):
    __tablename__ = "transitions"
    __mapper_args__ = {"confirm_deleted_rows": False}  # DB-level cascade from clips may remove rows first
    track_id: Mapped[str] = mapped_column(ForeignKey("timeline_tracks.id", ondelete="CASCADE"), index=True)
    from_clip_id: Mapped[str] = mapped_column(ForeignKey("timeline_clips.id", ondelete="CASCADE"))
    to_clip_id: Mapped[str] = mapped_column(ForeignKey("timeline_clips.id", ondelete="CASCADE"))
    type: Mapped[str] = mapped_column(String(30), default="crossfade")
    duration: Mapped[float] = mapped_column(Float, default=0.5)

    track: Mapped[TimelineTrack] = relationship(back_populates="transitions")


class TimelineVersion(TimestampMixin, Base):
    """Snapshot of a saved .cgproj document: version history, restore and crash recovery."""
    __tablename__ = "timeline_versions"
    timeline_id: Mapped[str] = mapped_column(ForeignKey("timelines.id", ondelete="CASCADE"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    reason: Mapped[str] = mapped_column(String(20), default="manual")  # manual|autosave|restore|import|create
    document: Mapped[Dict[str, Any]] = mapped_column(JSON)
    summary: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # tracks/clips/duration for the list


class ProcessingAgent(TimestampMixin, Base):
    """A machine that processes video: the owner's computer (local) or a hosted worker (cloud)."""
    __tablename__ = "processing_agents"
    name: Mapped[str] = mapped_column(String(120))
    hostname: Mapped[str] = mapped_column(String(255), index=True)
    location: Mapped[str] = mapped_column(String(10), default="local")  # local | cloud
    platform: Mapped[str] = mapped_column(String(40), default="")
    hardware: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # static info + acceleration
    metrics: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # latest live metrics
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RenderJob(TimestampMixin, Base):
    __tablename__ = "render_jobs"
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    timeline_id: Mapped[str] = mapped_column(ForeignKey("timelines.id", ondelete="CASCADE"), index=True)
    status: Mapped[str] = mapped_column(String(20), default="queued", index=True)  # queued|rendering|quality_check|completed|failed|cancelled
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    settings: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    plan: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # resolution honesty + estimates
    cgproj_snapshot: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    output_media_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="SET NULL"))
    quality_report: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    error: Mapped[Optional[str]] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    processing: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)  # agent, encoder, speed, eta, memory
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))


# --------------------------------------------------------------------------- AI workforce
class AITask(TimestampMixin, Base):
    __tablename__ = "ai_tasks"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[Optional[str]] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"))
    instruction: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(20), default="planning", index=True)  # planning|running|completed|partial|failed
    plan: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    summary: Mapped[str] = mapped_column(Text, default="")
    error: Mapped[Optional[str]] = mapped_column(Text)

    runs: Mapped[List["AgentRun"]] = relationship(back_populates="task", cascade="all, delete-orphan", order_by="AgentRun.created_at")


class AgentRun(TimestampMixin, Base):
    __tablename__ = "agent_runs"
    ai_task_id: Mapped[str] = mapped_column(ForeignKey("ai_tasks.id", ondelete="CASCADE"), index=True)
    step_key: Mapped[str] = mapped_column(String(40))
    agent: Mapped[str] = mapped_column(String(40))
    action: Mapped[str] = mapped_column(String(60))
    depends_on: Mapped[List[str]] = mapped_column(JSON, default=list)
    input: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    output: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True)  # pending|running|completed|failed|skipped
    error: Mapped[Optional[str]] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    tokens_used: Mapped[int] = mapped_column(Integer, default=0)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))

    task: Mapped[AITask] = relationship(back_populates="runs")


# --------------------------------------------------------------------------- content & publishing
class ContentItem(TimestampMixin, Base):
    __tablename__ = "content_items"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[Optional[str]] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"), index=True)
    ai_task_id: Mapped[Optional[str]] = mapped_column(ForeignKey("ai_tasks.id", ondelete="SET NULL"))
    agent_run_id: Mapped[Optional[str]] = mapped_column(ForeignKey("agent_runs.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(String(30))  # research|strategy|idea|script|caption|design|video|post
    title: Mapped[str] = mapped_column(String(300))
    body: Mapped[str] = mapped_column(Text, default="")
    data: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    platform: Mapped[Optional[str]] = mapped_column(String(30))
    status: Mapped[str] = mapped_column(String(30), default="draft", index=True)
    media_file_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="SET NULL"))
    render_job_id: Mapped[Optional[str]] = mapped_column(ForeignKey("render_jobs.id", ondelete="SET NULL"))


class ContentCalendarEntry(TimestampMixin, Base):
    __tablename__ = "content_calendar"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    content_item_id: Mapped[Optional[str]] = mapped_column(ForeignKey("content_items.id", ondelete="CASCADE"))
    social_account_id: Mapped[Optional[str]] = mapped_column(ForeignKey("social_accounts.id", ondelete="SET NULL"))
    title: Mapped[str] = mapped_column(String(300))
    platform: Mapped[Optional[str]] = mapped_column(String(30))
    scheduled_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    status: Mapped[str] = mapped_column(String(20), default="planned")  # planned|scheduled|published|failed|cancelled
    notes: Mapped[str] = mapped_column(Text, default="")


class Approval(TimestampMixin, Base):
    __tablename__ = "approvals"
    content_item_id: Mapped[str] = mapped_column(ForeignKey("content_items.id", ondelete="CASCADE"), index=True)
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True)  # pending|approved|changes_requested|rejected
    ai_review: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    owner_notes: Mapped[str] = mapped_column(Text, default="")
    decided_by: Mapped[Optional[str]] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    decided_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    # Snapshot hash of the content at approval time: edits after approval invalidate it.
    content_fingerprint: Mapped[Optional[str]] = mapped_column(String(64))


class SocialAccount(TimestampMixin, Base):
    __tablename__ = "social_accounts"
    __table_args__ = (UniqueConstraint("owner_id", "platform", "external_id", name="uq_social_account"),)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    platform: Mapped[str] = mapped_column(String(30))
    account_name: Mapped[str] = mapped_column(String(200), default="")
    external_id: Mapped[str] = mapped_column(String(200), default="")
    encrypted_tokens: Mapped[Optional[str]] = mapped_column(Text)  # Fernet ciphertext, never returned by the API
    scopes: Mapped[List[str]] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String(20), default="disconnected")
    token_expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))


class PublishedPost(TimestampMixin, Base):
    __tablename__ = "published_posts"
    content_item_id: Mapped[str] = mapped_column(ForeignKey("content_items.id", ondelete="CASCADE"), index=True)
    approval_id: Mapped[str] = mapped_column(ForeignKey("approvals.id", ondelete="RESTRICT"))
    social_account_id: Mapped[str] = mapped_column(ForeignKey("social_accounts.id", ondelete="RESTRICT"))
    platform: Mapped[str] = mapped_column(String(30))
    status: Mapped[str] = mapped_column(String(20), default="scheduled", index=True)  # scheduled|uploading|published|failed|cancelled
    scheduled_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), index=True)
    published_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))
    platform_post_id: Mapped[Optional[str]] = mapped_column(String(200))
    url: Mapped[Optional[str]] = mapped_column(String(600))
    error: Mapped[Optional[str]] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, default=0)


class AnalyticsRecord(TimestampMixin, Base):
    __tablename__ = "analytics"
    __table_args__ = (Index("ix_analytics_post_date", "published_post_id", "metric_date"),)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    social_account_id: Mapped[Optional[str]] = mapped_column(ForeignKey("social_accounts.id", ondelete="CASCADE"))
    published_post_id: Mapped[Optional[str]] = mapped_column(ForeignKey("published_posts.id", ondelete="CASCADE"))
    platform: Mapped[str] = mapped_column(String(30))
    metric_date: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    views: Mapped[int] = mapped_column(BigInteger, default=0)
    likes: Mapped[int] = mapped_column(BigInteger, default=0)
    comments: Mapped[int] = mapped_column(BigInteger, default=0)
    shares: Mapped[int] = mapped_column(BigInteger, default=0)
    watch_time_s: Mapped[float] = mapped_column(Float, default=0.0)
    followers: Mapped[int] = mapped_column(BigInteger, default=0)
    impressions: Mapped[int] = mapped_column(BigInteger, default=0)
    raw: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)


# --------------------------------------------------------------------------- brand, notifications, audit
class BrandAsset(TimestampMixin, Base):
    __tablename__ = "brand_assets"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(20))  # logo|colour|font|lut|template|guideline|voice
    name: Mapped[str] = mapped_column(String(200))
    value: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)
    media_file_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="SET NULL"))


class Notification(TimestampMixin, Base):
    __tablename__ = "notifications"
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(30), default="info")  # info|success|warning|error
    title: Mapped[str] = mapped_column(String(300))
    body: Mapped[str] = mapped_column(Text, default="")
    link: Mapped[Optional[str]] = mapped_column(String(400))
    read_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True))


class AuditLog(Base):
    __tablename__ = "audit_logs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    user_id: Mapped[Optional[str]] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    action: Mapped[str] = mapped_column(String(80), index=True)
    entity_type: Mapped[Optional[str]] = mapped_column(String(40))
    entity_id: Mapped[Optional[str]] = mapped_column(String(36))
    ip: Mapped[Optional[str]] = mapped_column(String(64))
    details: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict)


class UploadSession(TimestampMixin, Base):
    """Server side state of a resumable chunked upload."""
    __tablename__ = "upload_sessions"
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[Optional[str]] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"))
    filename: Mapped[str] = mapped_column(String(400))
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    chunk_bytes: Mapped[int] = mapped_column(Integer)
    received: Mapped[List[int]] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String(20), default="open")  # open|completed|aborted
    media_file_id: Mapped[Optional[str]] = mapped_column(ForeignKey("media_files.id", ondelete="SET NULL"))
