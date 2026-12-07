"""Desktop app only: the owner pastes API keys in Settings instead of editing the .env file by hand.

Keys are written to <data folder>/.env (readable by this user only), applied to the running server at once,
and never sent back to the browser: the UI only sees whether a key is set and its last 4 characters.
"""
import os
import re
from pathlib import Path
from typing import Dict, Optional

from app.config import get_settings

FIELDS = {  # API field -> .env variable, accepted format
    "openai_api_key": ("OPENAI_API_KEY", re.compile(r"^sk-[A-Za-z0-9_\-]{20,300}$")),
    "google_client_id": ("GOOGLE_CLIENT_ID", re.compile(r"^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$")),
    "google_client_secret": ("GOOGLE_CLIENT_SECRET", re.compile(r"^[A-Za-z0-9_\-]{10,200}$")),
    "openai_model": ("OPENAI_MODEL", re.compile(r"^(gpt-5|gpt-5-mini|gpt-5-nano)$")),
    "anthropic_api_key": ("ANTHROPIC_API_KEY", re.compile(r"^sk-ant-[A-Za-z0-9_\-]{20,300}$")),
    "claude_model": ("CLAUDE_MODEL", re.compile(r"^(claude-opus-5-5|claude-sonnet-5-5|claude-haiku-5-5)$")),
    "ai_provider": ("AI_PROVIDER", re.compile(r"^(openai|claude)$")),
    "meta_app_id": ("META_APP_ID", re.compile(r"^[0-9]{6,25}$")),
    "meta_app_secret": ("META_APP_SECRET", re.compile(r"^[a-f0-9]{32}$")),
    "meta_config_id": ("META_CONFIG_ID", re.compile(r"^[0-9]{6,25}$")),
}

# What the owner can pick in Settings: cost is relative to the main model (OpenAI's prices change; see their pricing page)
MODELS = [
    {"id": "gpt-5", "name": "GPT-5", "tag": "Best quality", "cost": "highest",
     "use": "Deep research with sources, strategy, long scripts. Costs several times more per task."},
    {"id": "gpt-5-mini", "name": "GPT-5 mini", "tag": "Recommended", "cost": "about 5× cheaper",
     "use": "Everyday work: ideas, captions, scripts, AI Command. Good research quality."},
    {"id": "gpt-5-nano", "name": "GPT-5 nano", "tag": "Cheapest", "cost": "about 25× cheaper",
     "use": "Short captions, hashtags, quick rewrites. Weaker at research and long plans."},
]


def env_file() -> Path:
    data = os.environ.get("COREGROW_DATA_DIR")
    return (Path(data).expanduser() if data else Path.cwd()) / ".env"


def editable() -> bool:
    return bool(get_settings().desktop_mode)


def _hint(v: Optional[str]) -> Optional[str]:
    return f"…{v[-4:]}" if v else None


def status() -> Dict:
    from app.agents import llm, llm_claude
    from app.publishing.providers import PROVIDERS
    s = get_settings()
    return {"editable": editable(),
            "provider": llm.provider(),
            "openai": {"set": bool(s.openai_api_key), "hint": _hint(s.openai_api_key), "model": s.openai_model, "models": MODELS},
            "claude": {"set": bool(s.anthropic_api_key), "hint": _hint(s.anthropic_api_key), "model": s.claude_model,
                       "models": llm_claude.MODELS},
            "google": {"client_id_set": bool(s.google_client_id), "client_secret_set": bool(s.google_client_secret),
                       "client_id_hint": _hint(s.google_client_id),
                       "redirect_uri": f"{s.public_api_url}{s.api_prefix}/social/youtube/callback"},
            "meta": {"app_id_set": bool(s.meta_app_id), "app_secret_set": bool(s.meta_app_secret),
                     "config_id_set": bool(s.meta_config_id), "app_id_hint": _hint(s.meta_app_id),
                     "redirect_uris": [PROVIDERS[p].redirect_uri() for p in ("facebook", "instagram")]}}


def validate(field: str, value: str) -> str:
    value = (value or "").strip().strip('"').strip("'")
    if value and not FIELDS[field][1].match(value):
        raise ValueError({"openai_api_key": "That doesn't look like an OpenAI key (it starts with sk-).",
                          "google_client_id": "That doesn't look like a Google OAuth client ID (…apps.googleusercontent.com).",
                          "google_client_secret": "That doesn't look like a Google client secret.",
                          "openai_model": "Choose GPT-5, GPT-5 mini or GPT-5 nano.",
                          "anthropic_api_key": "That doesn't look like a Claude API key (it starts with sk-ant-).",
                          "claude_model": "Choose Claude Opus 5.5, Sonnet 5.5 or Haiku 5.5.",
                          "ai_provider": "Choose OpenAI or Claude.",
                          "meta_app_id": "That doesn't look like a Meta App ID (only digits, from App settings → Basic).",
                          "meta_app_secret": "That doesn't look like a Meta App secret (32 letters and numbers, from App settings → Basic).",
                          "meta_config_id": "That doesn't look like a Configuration ID (only digits, from Facebook Login for Business → Configurations)."}[field])
    return value


def save(values: Dict[str, str]) -> None:
    """Write/replace the given variables in the .env file and apply them to this process."""
    f = env_file()
    lines = f.read_text(encoding="utf-8").splitlines() if f.exists() else []
    for field, value in values.items():
        var = FIELDS[field][0]
        new = f"{var}={value}"
        for i, line in enumerate(lines):
            if re.match(rf"^\s*{var}\s*=", line):
                lines[i] = new
                break
        else:
            lines.append(new)
        if value:
            os.environ[var] = value
        else:
            os.environ.pop(var, None)
    tmp = f.with_suffix(".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        tmp.chmod(0o600)
    except OSError:
        pass
    tmp.replace(f)
    get_settings.cache_clear()
    from app.agents import llm
    llm.reset_client()


def test_openai(key: str) -> Optional[str]:
    """None when OpenAI accepts the key, otherwise a short reason."""
    import httpx
    try:
        r = httpx.get("https://api.openai.com/v1/models", headers={"Authorization": f"Bearer {key}"}, timeout=20)
    except httpx.HTTPError as exc:
        return f"Couldn't reach OpenAI ({type(exc).__name__}). Check your internet connection."
    if r.status_code == 200:
        return _test_generate(key)
    if r.status_code == 401:
        return "OpenAI rejected this key. Copy it again from platform.openai.com/api-keys."
    if r.status_code == 429:
        return "OpenAI says this account has no credit or hit a limit. Add credit under Billing."
    return f"OpenAI answered {r.status_code}."


def _test_generate(key: str) -> Optional[str]:
    """Listing models works even on an account with no credit; a tiny real request (a few tokens,
    a fraction of a penny) is the only way to know AI will actually work."""
    import httpx
    from app.config import get_settings
    model = get_settings().openai_model
    try:
        r = httpx.post("https://api.openai.com/v1/responses", headers={"Authorization": f"Bearer {key}"},
                       json={"model": model, "input": "Reply with OK.", "max_output_tokens": 16}, timeout=60)
    except httpx.HTTPError as exc:
        return f"Couldn't reach OpenAI ({type(exc).__name__}). Check your internet connection."
    if r.status_code < 300:
        return None
    try:
        err = r.json().get("error") or {}
    except ValueError:
        err = {}
    code, msg = str(err.get("code") or err.get("type") or ""), str(err.get("message") or "")
    from app.agents.llm import explain
    return explain(RuntimeError(f"Error code: {r.status_code} - {code} {msg}"))


def test_claude(key: str, model: Optional[str] = None) -> Optional[str]:
    """None when Claude answers a tiny request with this key, otherwise a short reason."""
    from app.agents import llm_claude
    return llm_claude.test_key(key, model or get_settings().claude_model)


def test_saved() -> Optional[str]:
    """Check the key of the provider text AI uses now (after adding credit, for example)."""
    from app.agents import llm
    s = get_settings()
    if llm.provider() == "claude":
        if not s.anthropic_api_key:
            return "No Claude key is saved yet."
        return test_claude(s.anthropic_api_key)
    key = s.openai_api_key
    if not key:
        return "No OpenAI key is saved yet."
    return test_openai(key)


def test_meta(app_id: str, secret: str) -> Optional[str]:
    """Ask Meta for an app token: it only succeeds when the App ID and App secret belong together."""
    import httpx

    from app.publishing.providers import GRAPH
    try:
        r = httpx.get(f"{GRAPH}/oauth/access_token", params={"client_id": app_id, "client_secret": secret,
                                                             "grant_type": "client_credentials"}, timeout=20)
    except httpx.HTTPError:
        return "Couldn't reach Facebook to check the app. Check your internet connection and try again."
    if r.status_code != 200 or "access_token" not in r.json():
        return "Facebook didn't accept that App ID and App secret together. Copy both again from App settings → Basic."
    return None
