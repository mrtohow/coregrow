"""Thin, honest wrapper around the AI providers.

Text AI (complete_json) runs on Claude or OpenAI, whichever the owner picked in Settings (see `provider()`).
Speech-to-text uses OpenAI when its key is saved, otherwise Whisper on this computer (stt_local); image
generation needs OpenAI (thumbnails fall back to video frames). If the chosen provider has no key every call raises
`AINotConfigured`; nothing is ever faked. Callers surface that error on the task so the owner knows what to set up.
"""
import base64
import json
from typing import Any, Dict, List, Optional

from app.config import get_settings


class AINotConfigured(RuntimeError):
    pass


class AIError(RuntimeError):
    pass


_client = None


def client():
    global _client
    s = get_settings()
    if not s.openai_api_key:
        raise AINotConfigured("OpenAI is not configured. Add your OpenAI API key in Settings → AI & connections.")
    if _client is None:
        from openai import OpenAI

        _client = OpenAI(api_key=s.openai_api_key, timeout=180, max_retries=2)
    return _client


def reset_client() -> None:
    """Called when the owner changes a key in Settings."""
    global _client
    _client = None
    from app.agents import llm_claude
    llm_claude.reset_client()


def provider() -> str:
    """Which service runs text AI: the owner's choice, else Claude when its key is set, else OpenAI."""
    s = get_settings()
    p = (s.ai_provider or "").strip().lower()
    if p in ("claude", "openai"):
        return p
    return "claude" if s.anthropic_api_key else "openai"


def model_name() -> str:
    s = get_settings()
    return s.claude_model if provider() == "claude" else s.openai_model


def explain(exc: Exception) -> str:
    """Turn an OpenAI failure into something the owner can act on (the raw error is kept at the end)."""
    raw = str(exc)
    low = raw.lower()
    if "insufficient_quota" in low or "credit_balance" in low or "no credits" in low:
        return ("Your OpenAI account has no credit left, so OpenAI refuses every request (the key itself is fine). "
                "Add credit at platform.openai.com → Settings → Billing, then press Retry.")
    if "invalid_api_key" in low or "incorrect api key" in low or "error code: 401" in low:
        return "OpenAI rejected the API key. Copy a new key from platform.openai.com/api-keys into Settings → AI & connections."
    if "model_not_found" in low or ("does not exist" in low and "model" in low) or "must be verified" in low:
        return (f"Your OpenAI account can't use the model '{get_settings().openai_model}' yet "
                "(new accounts may need organisation verification on platform.openai.com). " + raw[:300])
    if "rate_limit" in low or "error code: 429" in low:
        return "OpenAI is limiting requests right now (rate limit). Wait a minute, then press Retry."
    if "connection" in low or "timed out" in low or "timeout" in low:
        return "Couldn't reach OpenAI. Check your internet connection, then press Retry."
    return f"OpenAI request failed: {raw[:500]}"


def is_configured() -> bool:
    s = get_settings()
    return bool(s.anthropic_api_key if provider() == "claude" else s.openai_api_key)


def _sources(resp) -> List[Dict[str, str]]:
    out, seen = [], set()
    for item in getattr(resp, "output", []) or []:
        for part in getattr(item, "content", []) or []:
            for ann in getattr(part, "annotations", []) or []:
                url = getattr(ann, "url", None)
                if url and url not in seen:
                    seen.add(url)
                    out.append({"url": url, "title": getattr(ann, "title", "") or url})
    return out


def complete_json(system: str, user: str, schema: Dict[str, Any], name: str = "result",
                  web_search: bool = False, images: Optional[List[bytes]] = None) -> Dict[str, Any]:
    """Structured output (JSON matching `schema`). Returns {'data', 'sources', 'tokens'}."""
    if provider() == "claude":
        from app.agents import llm_claude
        return llm_claude.complete_json(system, user, schema, name=name, web_search=web_search, images=images)
    s = get_settings()
    content: List[Dict[str, Any]] = [{"type": "input_text", "text": user}]
    for img in images or []:
        content.append({"type": "input_image", "image_url": "data:image/jpeg;base64," + base64.b64encode(img).decode()})
    kwargs: Dict[str, Any] = {
        "model": s.openai_model,
        "instructions": system,
        "input": [{"role": "user", "content": content}],
        "text": {"format": {"type": "json_schema", "name": name, "schema": schema, "strict": False}},
    }
    if web_search and s.openai_web_search:
        kwargs["tools"] = [{"type": "web_search"}]
    try:
        resp = client().responses.create(**kwargs)
    except AINotConfigured:
        raise
    except Exception as exc:  # network, quota, invalid key, model access ...
        raise AIError(explain(exc)) from exc
    text = getattr(resp, "output_text", "") or ""
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise AIError("The model returned invalid JSON; retry the task") from exc
    usage = getattr(resp, "usage", None)
    tokens = int(getattr(usage, "total_tokens", 0) or 0) if usage else 0
    return {"data": data, "sources": _sources(resp), "tokens": tokens}


def generate_image(prompt: str, size: str = "1536x1024") -> bytes:
    s = get_settings()
    try:
        r = client().images.generate(model=s.openai_image_model, prompt=prompt, size=size, n=1)
    except AINotConfigured:
        raise
    except Exception as exc:
        raise AIError("Image generation failed: " + explain(exc)) from exc
    return base64.b64decode(r.data[0].b64_json)


def transcribe(audio_path: str, language: Optional[str] = None) -> List[Dict[str, Any]]:
    """Speech-to-text with segment timestamps (used for captions/subtitles). On this computer when there's no OpenAI key."""
    if not get_settings().openai_api_key:
        from app.agents import stt_local
        return stt_local.transcribe(audio_path, language)
    try:
        with open(audio_path, "rb") as fh:
            r = client().audio.transcriptions.create(model="whisper-1", file=fh, response_format="verbose_json",
                                                     timestamp_granularities=["segment"],
                                                     **({"language": language} if language else {}))
    except AINotConfigured:
        raise
    except Exception as exc:
        raise AIError("Transcription failed: " + explain(exc)) from exc
    segs = getattr(r, "segments", None) or []
    return [{"start": float(s.start if hasattr(s, "start") else s["start"]),
             "end": float(s.end if hasattr(s, "end") else s["end"]),
             "text": (s.text if hasattr(s, "text") else s["text"]).strip()} for s in segs]


# whisper drops "um"/"uh" unless the prompt shows them: this keeps filler words in the transcript
_FILLER_PROMPT = "Umm, let me think like, hmm... Okay, uh, here's what I'm, like, thinking. Er, you know, so..."


def transcribe_words(audio_path: str, language: Optional[str] = None) -> Dict[str, Any]:
    """Speech-to-text with word and segment timings (for edit-by-text, filler removal and word captions)."""
    if not get_settings().openai_api_key:
        from app.agents import stt_local
        return stt_local.transcribe_words(audio_path, language, prompt=_FILLER_PROMPT)
    try:
        with open(audio_path, "rb") as fh:
            r = client().audio.transcriptions.create(model="whisper-1", file=fh, response_format="verbose_json",
                                                     timestamp_granularities=["word", "segment"], prompt=_FILLER_PROMPT,
                                                     **({"language": language} if language else {}))
    except AINotConfigured:
        raise
    except Exception as exc:
        raise AIError("Transcription failed: " + explain(exc)) from exc

    def g(o, k):
        return getattr(o, k) if hasattr(o, k) else o[k]
    words = [{"w": str(g(w, "word")).strip(), "s": float(g(w, "start")), "e": float(g(w, "end"))}
             for w in (getattr(r, "words", None) or [])]
    segs = [{"s": float(g(x, "start")), "e": float(g(x, "end")), "text": str(g(x, "text")).strip()}
            for x in (getattr(r, "segments", None) or [])]
    return {"language": getattr(r, "language", None) or language, "words": [w for w in words if w["w"]], "segments": segs}
