"""Central configuration. Every value comes from the environment (see .env.example)."""
from functools import lru_cache
from typing import List, Optional

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "CoreGrow"
    environment: str = "development"  # development | test | production
    desktop_mode: bool = False  # set by the desktop app: binds to 127.0.0.1 and allows first-run owner setup
    api_prefix: str = "/api/v1"
    frontend_origins: List[str] = ["http://localhost:3000"]

    # Security
    secret_key: str = "change-me-in-production-please-use-64-random-bytes"
    access_token_minutes: int = 60 * 12
    # Fernet key (urlsafe base64, 32 bytes) used to encrypt third-party OAuth tokens at rest.
    credentials_encryption_key: Optional[str] = None
    cookie_secure: bool = False
    login_rate_limit_per_minute: int = 10
    frontend_url: str = "http://localhost:3000"  # used in emailed links; must be https in production
    password_reset_minutes: int = 30
    email_verify_hours: int = 48
    password_reset_per_hour: int = 5  # per IP; per-email requests are limited silently

    # Email (password reset, verification, security notices)
    email_backend: str = "console"  # smtp | console (development only: writes to WORK_DIR/outbox) | none
    email_from: str = "CoreGrow <info@coregrow.co.uk>"
    smtp_host: Optional[str] = None
    smtp_port: int = 587
    smtp_username: Optional[str] = None
    smtp_password: Optional[str] = None
    smtp_security: str = "starttls"  # starttls | ssl | none
    smtp_timeout: int = 20

    # Data stores
    database_url: str = "sqlite:///./coregrow.db"
    redis_url: Optional[str] = None
    celery_eager: bool = True  # run background jobs inline when no worker/Redis is available
    jobs_synchronous: bool = False  # tests: run eager jobs in the request thread

    # Storage
    storage_backend: str = "local"  # local | s3
    storage_local_root: str = "./storage"
    s3_bucket: Optional[str] = None
    s3_endpoint_url: Optional[str] = None
    s3_region: Optional[str] = None
    s3_access_key_id: Optional[str] = None
    s3_secret_access_key: Optional[str] = None
    storage_quota_bytes: int = 500 * 1024**3  # 500 GB default owner quota
    upload_chunk_bytes: int = 16 * 1024**2
    max_upload_bytes: int = 200 * 1024**3

    # Video
    ffmpeg_path: str = "ffmpeg"
    ffprobe_path: str = "ffprobe"
    work_dir: str = "./work"
    gpu_encoding: bool = True  # use hardware encode/decode (NVENC/CUDA, AMF, QSV, VideoToolbox) when verified working
    hw_decoding: bool = True
    # Where this server runs. "local" = on the owner's own computer (it is then the secure local
    # processing agent and reports this machine's hardware); "cloud" = a hosted server.
    processing_location: str = "local"  # local | cloud
    agent_name: Optional[str] = None  # shown in the hardware dashboard; defaults to the hostname
    agent_heartbeat_seconds: int = 10
    render_memory_limit_percent: int = 70  # default cap on RAM a render may use (owner can change)
    render_min_free_mb: int = 1024  # never start a render that would leave less than this free

    # AI
    openai_api_key: Optional[str] = None
    openai_model: str = "gpt-5"
    openai_image_model: str = "gpt-image-1"
    openai_web_search: bool = True  # also turns web search on for Claude
    # Claude (Anthropic) for text AI. AI_PROVIDER: "claude" | "openai" | "" (= Claude when its key is set)
    anthropic_api_key: Optional[str] = None
    claude_model: str = "claude-opus-5-5"
    ai_provider: str = ""
    # speech-to-text on this computer when there is no OpenAI key: auto | tiny | base | small | medium
    # (bigger = more accurate, slower; auto = small on Apple Silicon / ARM, base on Intel and AMD)
    local_stt_model: str = "auto"

    # Social publishing (OAuth apps you register with each platform)
    public_api_url: str = "http://localhost:8000"
    google_client_id: Optional[str] = None
    google_client_secret: Optional[str] = None
    # Facebook Pages + Instagram (one Meta app). The config id comes from Facebook Login for Business.
    meta_app_id: Optional[str] = None
    meta_app_secret: Optional[str] = None
    meta_config_id: Optional[str] = None

    @property
    def is_production(self) -> bool:
        return self.environment == "production"


@lru_cache
def get_settings() -> Settings:
    s = Settings()
    if s.is_production and s.secret_key.startswith("change-me"):
        raise RuntimeError("SECRET_KEY must be set in production")
    if s.is_production and not s.frontend_url.startswith("https://"):
        raise RuntimeError("FRONTEND_URL must be an https:// URL in production (emailed links)")
    if s.is_production and s.email_backend == "console":
        raise RuntimeError("EMAIL_BACKEND=console is for development only; configure smtp in production")
    return s
