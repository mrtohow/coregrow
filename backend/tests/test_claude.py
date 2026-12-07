"""Claude as the text-AI provider. The Anthropic client is faked: these tests never call the real API."""
from types import SimpleNamespace as NS

import pytest

from app.config import get_settings

FAKE_KEY = "sk-ant-test-" + "x" * 30


@pytest.fixture
def env(monkeypatch):
    """Set AI env vars for one test; settings and cached clients are reset before and after."""
    from app.agents import llm

    def set_(**kv):
        for k, v in kv.items():
            if v is None:
                monkeypatch.delenv(k, raising=False)
            else:
                monkeypatch.setenv(k, v)
        get_settings.cache_clear()
        llm.reset_client()
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AI_PROVIDER", "CLAUDE_MODEL"):
        monkeypatch.delenv(k, raising=False)
    get_settings.cache_clear()
    yield set_
    monkeypatch.undo()
    get_settings.cache_clear()
    llm.reset_client()


class FakeMessages:
    def __init__(self, replies):
        self.replies, self.calls = list(replies), []

    def create(self, **kw):
        self.calls.append(kw)
        return self.replies.pop(0)


def fake_client(monkeypatch, replies):
    from app.agents import llm_claude
    msgs = FakeMessages(replies)
    monkeypatch.setattr(llm_claude, "client", lambda: NS(beta=NS(messages=msgs)))
    return msgs


def reply(content, stop="end_turn"):
    return NS(content=content, stop_reason=stop, usage=NS(input_tokens=100, output_tokens=20))


def text(t):
    return NS(type="text", text=t)


def test_claude_settings_are_validated():
    from app.services import appkeys
    assert appkeys.validate("anthropic_api_key", " " + FAKE_KEY + " ") == FAKE_KEY
    assert appkeys.validate("claude_model", "claude-sonnet-5-5") == "claude-sonnet-5-5"
    assert appkeys.validate("ai_provider", "claude") == "claude"
    assert appkeys.validate("ai_provider", "") == ""  # "" = automatic
    for field, bad in (("anthropic_api_key", "sk-proj-abcdefghijklmnopqrstuvwxyz"), ("claude_model", "claude-2; rm -rf /"),
                       ("ai_provider", "gemini")):
        with pytest.raises(ValueError):
            appkeys.validate(field, bad)


def test_provider_choice(env):
    from app.agents import llm
    env()
    assert llm.provider() == "openai" and not llm.is_configured()
    env(ANTHROPIC_API_KEY=FAKE_KEY)
    assert llm.provider() == "claude" and llm.is_configured() and llm.model_name() == "claude-opus-5-5"
    env(OPENAI_API_KEY="sk-" + "a" * 30, AI_PROVIDER="openai")
    assert llm.provider() == "openai" and llm.model_name() == get_settings().openai_model
    env(AI_PROVIDER="claude", ANTHROPIC_API_KEY=None)
    assert llm.provider() == "claude" and not llm.is_configured()
    with pytest.raises(llm.AINotConfigured, match="Claude"):
        llm.complete_json("sys", "hi", {"type": "object", "properties": {}})


def test_status_never_shows_the_claude_key(env):
    from app.services import appkeys
    env(ANTHROPIC_API_KEY=FAKE_KEY, CLAUDE_MODEL="claude-haiku-5-5")
    st = appkeys.status()
    assert st["provider"] == "claude" and st["claude"]["set"] and st["claude"]["model"] == "claude-haiku-5-5"
    assert st["claude"]["hint"] == "…xxxx" and FAKE_KEY not in str(st)
    assert [m["id"] for m in st["claude"]["models"]] == ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]


def test_text_ai_runs_on_claude_with_structured_output_and_sources(env, monkeypatch):
    from app.agents import llm
    env(ANTHROPIC_API_KEY=FAKE_KEY)
    search = NS(type="web_search_tool_result", content=[NS(url="https://a.example/x", title="A"),
                                                        NS(url="https://a.example/x", title="A dup")])
    msgs = fake_client(monkeypatch, [
        reply([text("partial")], stop="pause_turn"),  # a long web search pauses the turn: it is continued
        reply([search, text('{"ideas": ["one", "two"]}')]),
    ])
    schema = {"type": "object", "properties": {"ideas": {"type": "array", "items": {"type": "string"}}}, "required": ["ideas"]}
    out = llm.complete_json("You plan videos.", "Give ideas", schema, web_search=True, images=[b"\xff\xd8jpeg"])
    assert out["data"] == {"ideas": ["one", "two"]}
    assert out["sources"] == [{"url": "https://a.example/x", "title": "A"}] and out["tokens"] == 120
    first = msgs.calls[0]
    assert first["model"] == "claude-opus-5-5" and first["system"] == "You plan videos."
    assert first["output_config"]["format"]["schema"]["additionalProperties"] is False
    assert first["tools"][0]["type"].startswith("web_search")
    assert first["fallbacks"] == "default"
    assert [b["type"] for b in first["messages"][0]["content"]] == ["image", "text"]
    assert len(msgs.calls) == 2 and msgs.calls[1]["messages"][-1]["role"] == "assistant"


def test_claude_refusal_and_cut_off_answers_are_errors(env, monkeypatch):
    from app.agents import llm
    env(ANTHROPIC_API_KEY=FAKE_KEY, CLAUDE_MODEL="claude-haiku-5-5")
    msgs = fake_client(monkeypatch, [reply([], stop="refusal"), reply([text('{"a":')], stop="max_tokens")])
    with pytest.raises(llm.AIError, match="declined"):
        llm.complete_json("s", "u", {"type": "object"})
    assert "fallbacks" not in msgs.calls[0]  # Haiku has no server-side fallback
    with pytest.raises(llm.AIError, match="cut off"):
        llm.complete_json("s", "u", {"type": "object"})


def test_claude_errors_are_explained():
    import anthropic
    import httpx
    from app.agents.llm_claude import explain

    def err(cls, code, msg="x"):
        return cls(msg, response=httpx.Response(code, request=httpx.Request("POST", "https://api.anthropic.com")), body=None)
    assert "rejected the API key" in explain(err(anthropic.AuthenticationError, 401))
    assert "rate limit" in explain(err(anthropic.RateLimitError, 429))
    assert "no credit" in explain(err(anthropic.BadRequestError, 400, "Your credit balance is too low"))
    assert "Couldn't reach Claude" in explain(anthropic.APIConnectionError(request=httpx.Request("POST", "https://x")))


def test_test_button_checks_the_chosen_provider(env, monkeypatch):
    from app.services import appkeys
    seen = []
    monkeypatch.setattr(appkeys, "test_claude", lambda k, m=None: seen.append(("claude", k)) or None)
    monkeypatch.setattr(appkeys, "test_openai", lambda k: seen.append(("openai", k)) or "no credit")
    env(AI_PROVIDER="claude")
    assert appkeys.test_saved() == "No Claude key is saved yet."
    env(ANTHROPIC_API_KEY=FAKE_KEY)
    assert appkeys.test_saved() is None and seen == [("claude", FAKE_KEY)]
    env(AI_PROVIDER="openai", OPENAI_API_KEY="sk-" + "b" * 30)
    assert appkeys.test_saved() == "no credit" and seen[-1][0] == "openai"


def test_speech_to_text_runs_locally_without_an_openai_key(env, monkeypatch):
    from app.agents import llm, stt_local
    calls = []
    monkeypatch.setattr(stt_local, "transcribe_words", lambda p, lang=None, prompt=None: calls.append((p, prompt)) or
                        {"language": "en", "words": [{"w": "Um,", "s": 0.0, "e": 0.2}], "segments": []})
    monkeypatch.setattr(stt_local, "transcribe", lambda p, lang=None: calls.append((p, None)) or [])
    env(ANTHROPIC_API_KEY=FAKE_KEY)  # Claude only: no OpenAI key at all
    assert llm.transcribe_words("a.mp3")["words"][0]["w"] == "Um,"
    assert calls[0][0] == "a.mp3" and "Umm" in calls[0][1]  # the filler-word prompt is kept
    assert llm.transcribe("b.mp3") == [] and calls[1][0] == "b.mp3"


def test_local_model_size(env, monkeypatch):
    from app.agents import stt_local
    env()
    monkeypatch.setattr(stt_local.platform, "machine", lambda: "arm64")
    assert stt_local.model_size() == "small"
    monkeypatch.setattr(stt_local.platform, "machine", lambda: "x86_64")
    assert stt_local.model_size() == "base" and stt_local._threads() >= 1
    env(LOCAL_STT_MODEL="medium")
    assert stt_local.model_size() == "medium"


def test_brand_background_needs_no_image_generator():
    import io

    from PIL import Image

    from app.agents.workforce import _brand_background
    from app.services import design
    png = _brand_background("youtube_thumbnail", {"primary": "#FF5500"}, 1)
    img = Image.open(io.BytesIO(png))
    assert img.size == design.FORMATS["youtube_thumbnail"] and len(img.resize((8, 8)).getcolors(64) or []) > 4


def test_footage_steps_find_my_latest_project(auth):
    """'Analyse the footage in my latest project' from the AI Command (no project open) uses the owner's most
    recently opened project that has footage; a project named in the instruction wins."""
    from datetime import datetime, timedelta, timezone

    from app.agents import workforce
    from app.db import SessionLocal
    from app.models import AITask, MediaFile, Project, User
    db = SessionLocal()
    owner = db.query(User).filter_by(role="owner").first()
    now = datetime.now(timezone.utc)
    empty = Project(owner_id=owner.id, name="Empty", last_opened_at=now)  # newest, but no footage
    old = Project(owner_id=owner.id, name="Wedding", last_opened_at=now - timedelta(days=9))
    new = Project(owner_id=owner.id, name="Podcast", last_opened_at=now - timedelta(days=1))
    db.add_all([empty, old, new])
    db.flush()
    for pr in (old, new):
        db.add(MediaFile(owner_id=owner.id, project_id=pr.id, filename=f"{pr.name}.mp4", kind="video",
                         storage_key=f"x/{pr.name}.mp4", sha256=pr.id.replace("-", "")[:32] * 2, size_bytes=10, status="ready"))
    db.flush()

    def ctx(text):
        task = AITask(owner_id=owner.id, instruction=text, status="running")
        return NS(db=db, task=task, owner_id=owner.id, project_id=None)
    c = ctx("Analyse the footage in my latest project")
    assert [m.filename for m in workforce._project_media(c, {})] == ["Podcast.mp4"] and c.project_id == new.id
    assert workforce._project_id(ctx("edit my wedding video"), {}) == old.id
    other = User(email="x@example.com", password_hash="x", role="owner")
    db.add(other)
    db.flush()
    stranger = Project(owner_id=other.id, name="Theirs")
    db.add(stranger)
    db.flush()
    assert workforce._project_id(ctx("go"), {"project_id": stranger.id}) == new.id  # never another owner's project
    db.rollback()
    db.close()


def test_free_form_plan_params_reach_the_steps(env, monkeypatch):
    """Structured outputs close every object, which would empty a plan step's free-form params ({}): such schemas
    ask for JSON in the prompt instead, so 'target_seconds' and 'versions' reach the edit step."""
    from app.agents import llm, workforce
    env(ANTHROPIC_API_KEY=FAKE_KEY)
    plan = ('Here is the plan:\n```json\n{"summary": "Edit", "steps": [{"key": "s1", "agent": "video_producer", '
            '"action": "auto_edit", "description": "30 s edit", "params": {"target_seconds": 30, '
            '"versions": ["youtube", "reels_tiktok_shorts"]}, "depends_on": []}]}\n```')
    msgs = fake_client(monkeypatch, [reply([text(plan)])])
    out = llm.complete_json("s", "plan it", workforce.PLAN_SCHEMA)
    assert out["data"]["steps"][0]["params"] == {"target_seconds": 30, "versions": ["youtube", "reels_tiktok_shorts"]}
    assert "format" not in msgs.calls[0]["output_config"]  # not forced through the closed-object format
    assert "JSON schema" in msgs.calls[0]["messages"][0]["content"][-1]["text"]
    # schemas with only named fields still use structured outputs
    fake_client(monkeypatch, [reply([text('{"a": "x"}')])])
    from app.agents import llm_claude
    assert not llm_claude._has_open_object({"type": "object", "properties": {"a": {"type": "string"}}})


def test_edit_versions_understand_plain_words():
    from app.agents.workforce import _version_key
    assert [_version_key(v) for v in ("9:16 Reels", "vertical", "TikTok", "16:9", "YouTube", "square", "reels_tiktok_shorts", "4k")] == \
        ["reels_tiktok_shorts", "reels_tiktok_shorts", "reels_tiktok_shorts", "youtube", "youtube", "square_feed",
         "reels_tiktok_shorts", None]
