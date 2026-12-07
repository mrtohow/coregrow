"""Claude (Anthropic) for CoreGrow's text AI: AI Command, Research, Content Studio, AI edit plans.

Used when the owner picks Claude in Settings → AI & connections. Image generation and speech-to-text stay on
OpenAI (Claude doesn't make images or transcribe audio). Like the OpenAI wrapper, nothing is ever faked: with no
key every call raises `AINotConfigured`, and every failure becomes a message the owner can act on.
"""
import base64
import json
import re
from typing import Any, Dict, List, Optional

from app.config import get_settings

# What the owner can pick in Settings. Prices per million tokens (input / output), Anthropic's list prices.
MODELS = [
    {"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "tag": "Best quality", "cost": "$4 / $20 per M tokens",
     "use": "Deep research with sources, strategy, long scripts and plans."},
    {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "tag": "Recommended", "cost": "$2 / $10 per M tokens",
     "use": "Everyday work: ideas, captions, scripts, AI Command. Half the price of Opus."},
    {"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5", "tag": "Cheapest", "cost": "$0.10 / $0.50 per M tokens",
     "use": "Short captions, hashtags, quick rewrites. Weaker at research and long plans."},
]
MODEL_IDS = [m["id"] for m in MODELS]
# models that support the server-side refusal fallback ("default" routing picks the fallback model itself)
_FALLBACK_OK = {"claude-opus-5-5", "claude-sonnet-5-5"}

_client = None


def client():
    from app.agents.llm import AINotConfigured
    global _client
    s = get_settings()
    if not s.anthropic_api_key:
        raise AINotConfigured("Claude is not configured. Add your Claude API key in Settings → AI & connections.")
    if _client is None:
        import anthropic
        _client = anthropic.Anthropic(api_key=s.anthropic_api_key, timeout=300, max_retries=2)
    return _client


def reset_client() -> None:
    global _client
    _client = None


def explain(exc: Exception) -> str:
    """Turn a Claude API failure into something the owner can act on."""
    import anthropic
    raw = str(getattr(exc, "message", None) or exc)
    low = raw.lower()
    if isinstance(exc, anthropic.AuthenticationError):
        return "Claude rejected the API key. Create a new key at console.anthropic.com → API Keys and save it in Settings → AI & connections."
    if isinstance(exc, anthropic.PermissionDeniedError):
        return "This Claude API key isn't allowed to use that model or feature. Check the key's workspace at console.anthropic.com."
    if "credit balance" in low or "billing" in low:
        return "Your Claude account has no credit left. Add credit at console.anthropic.com → Settings → Billing, then press Retry."
    if isinstance(exc, anthropic.NotFoundError):
        return f"Claude doesn't know the model '{get_settings().claude_model}'. Pick another model in Settings → AI & connections."
    if isinstance(exc, anthropic.RateLimitError):
        return "Claude is limiting requests right now (rate limit). Wait a minute, then press Retry."
    if isinstance(exc, anthropic.APIConnectionError):  # includes timeouts
        return "Couldn't reach Claude. Check your internet connection, then press Retry."
    if isinstance(exc, anthropic.APIStatusError) and exc.status_code >= 500:
        return f"Claude's servers had a problem ({exc.status_code}). Press Retry in a minute."
    return f"Claude request failed: {raw[:500]}"


def _strict(schema: Any) -> Any:
    """Structured outputs need every object closed (additionalProperties: false)."""
    if isinstance(schema, dict):
        out = {k: _strict(v) for k, v in schema.items()}
        if out.get("type") == "object" or "properties" in out:
            out.setdefault("additionalProperties", False)
        return out
    if isinstance(schema, list):
        return [_strict(x) for x in schema]
    return schema


def _has_open_object(schema: Any) -> bool:
    """A free-form object ({"type": "object"} with no properties, e.g. a plan step's params). Structured outputs
    must close every object, which would force it to be empty ({}), so such schemas ask for JSON in the prompt."""
    if isinstance(schema, dict):
        if schema.get("type") == "object" and "properties" not in schema and schema.get("additionalProperties") is not False:
            return True
        return any(_has_open_object(v) for v in schema.values())
    if isinstance(schema, list):
        return any(_has_open_object(x) for x in schema)
    return False


def _parse_json(text: str) -> Dict[str, Any]:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", text, re.S)  # a reply with prose around the JSON (fallback path only)
        if not m:
            raise
        return json.loads(m.group(0))


def complete_json(system: str, user: str, schema: Dict[str, Any], name: str = "result",
                  web_search: bool = False, images: Optional[List[bytes]] = None) -> Dict[str, Any]:
    """Same contract as llm.complete_json: returns {'data', 'sources', 'tokens'}."""
    import anthropic
    from app.agents.llm import AIError, AINotConfigured
    s = get_settings()
    content: List[Dict[str, Any]] = []
    for img in images or []:
        content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                                     "data": base64.standard_b64encode(img).decode("utf-8")}})
    content.append({"type": "text", "text": user})
    messages: List[Dict[str, Any]] = [{"role": "user", "content": content}]
    base: Dict[str, Any] = {"model": s.claude_model, "max_tokens": 16000, "system": system}
    if web_search and s.openai_web_search:  # the same "research uses the web" switch as OpenAI
        base["tools"] = [{"type": "web_search_20260209", "name": "web_search", "max_uses": 8}]
    if s.claude_model in _FALLBACK_OK:  # if a safety check declines, the API retries on a fallback model in the same call
        base["betas"] = ["server-side-fallback-2026-07-01"]
        base["fallbacks"] = "default"

    def call(structured: bool):
        out: Dict[str, Any] = {"effort": "medium"}
        if structured:
            out["format"] = {"type": "json_schema", "schema": _strict(schema)}
        msgs = list(messages)
        if not structured:
            msgs[0] = {"role": "user", "content": content + [{"type": "text", "text":
                       "Reply with only one JSON object that matches this JSON schema, no other text:\n" + json.dumps(schema)}]}
        resp = None
        for _ in range(4):  # web search can pause a long turn: continue it
            resp = client().beta.messages.create(messages=msgs, output_config=out, **base)
            if resp.stop_reason != "pause_turn":
                break
            msgs = msgs + [{"role": "assistant", "content": resp.content}]
        return resp

    try:
        try:
            resp = call(not _has_open_object(schema))
        except anthropic.BadRequestError as exc:
            if "schema" not in str(exc).lower():
                raise
            resp = call(False)  # a schema feature structured outputs doesn't support: ask for JSON in the prompt
    except AINotConfigured:
        raise
    except Exception as exc:  # network, credit, invalid key, model access ...
        raise AIError(explain(exc)) from exc

    if resp.stop_reason == "refusal":
        raise AIError("Claude declined this request. Rephrase the task and try again.")
    if resp.stop_reason == "max_tokens":
        raise AIError("Claude's answer was too long and got cut off. Ask for less at once and retry.")
    text = "".join(b.text for b in resp.content if b.type == "text")
    try:
        data = _parse_json(text)
    except (json.JSONDecodeError, ValueError) as exc:
        raise AIError("Claude returned invalid JSON; retry the task") from exc
    sources, seen = [], set()
    for b in resp.content:
        if b.type == "web_search_tool_result" and isinstance(b.content, list):  # an error result is an object
            for r in b.content:
                url = getattr(r, "url", None)
                if url and url not in seen:
                    seen.add(url)
                    sources.append({"url": url, "title": getattr(r, "title", "") or url})
    u = resp.usage
    tokens = int((u.input_tokens or 0) + (u.output_tokens or 0)) if u else 0
    return {"data": data, "sources": sources, "tokens": tokens}


def test_key(key: str, model: str) -> Optional[str]:
    """None when Claude answers a tiny request with this key (a fraction of a penny), otherwise why not."""
    import anthropic
    try:
        r = anthropic.Anthropic(api_key=key, timeout=60, max_retries=1).messages.create(
            model=model, max_tokens=64, messages=[{"role": "user", "content": "Reply with OK."}])
    except Exception as exc:
        return explain(exc)
    return None if r.content is not None else "Claude gave an empty answer."
