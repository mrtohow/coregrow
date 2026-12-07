"""Facebook Pages + Instagram Reels through one Meta app. Facebook is faked: these tests never call the real Graph API."""
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
import pytest

from app.config import get_settings
from app.db import SessionLocal
from app.models import SocialAccount, User
from app.security import CredentialVault

API = "/api/v1"
APP_ID, SECRET, CONFIG = "1234567890123", "a" * 32, "9876543210"


@pytest.fixture
def meta(monkeypatch):
    for k, v in {"META_APP_ID": APP_ID, "META_APP_SECRET": SECRET, "META_CONFIG_ID": CONFIG,
                 "PUBLIC_API_URL": "http://127.0.0.1:47800"}.items():
        monkeypatch.setenv(k, v)
    get_settings.cache_clear()
    yield
    monkeypatch.undo()
    get_settings.cache_clear()


class FakeGraph:
    """Answers Graph API calls by URL; records every call."""

    def __init__(self, routes):
        self.routes, self.calls = routes, []

    def __call__(self, method):
        def call(url, **kw):
            self.calls.append((method, url, kw))
            for key, reply in self.routes.items():
                if key in url:
                    body = reply(kw) if callable(reply) else reply
                    status, body = body if isinstance(body, tuple) else (200, body)
                    return httpx.Response(status, json=body, request=httpx.Request(method, url))
            raise AssertionError(f"unexpected call {method} {url}")
        return call


def _install(monkeypatch, routes):
    g = FakeGraph(routes)
    monkeypatch.setattr(httpx, "get", g("GET"))
    monkeypatch.setattr(httpx, "post", g("POST"))
    return g


PAGES = {"data": [
    {"id": "p1", "name": "CoreGrow Page", "access_token": "PAGE1", "tasks": ["CREATE_CONTENT", "MANAGE"],
     "instagram_business_account": {"id": "ig1", "username": "coregrow"}},
    {"id": "p2", "name": "Read-only Page", "access_token": "PAGE2", "tasks": ["ANALYZE"]},
]}


def test_meta_needs_setup_then_signs_in_with_localhost(auth, meta, monkeypatch):
    monkeypatch.delenv("META_CONFIG_ID")
    get_settings.cache_clear()
    prov = {p["platform"]: p for p in auth.get(f"{API}/social/providers").json()}
    assert prov["facebook"]["available"] is True and prov["facebook"]["public_only"] is True
    assert prov["instagram"]["implemented"] is True and prov["instagram"]["available"] is False  # needs the config id
    monkeypatch.setenv("META_CONFIG_ID", CONFIG)
    get_settings.cache_clear()
    url = auth.get(f"{API}/social/instagram/connect").json()["auth_url"]
    q = parse_qs(urlparse(url).query)
    assert url.startswith("https://www.facebook.com/v27.0/dialog/oauth?")
    assert q["client_id"] == [APP_ID] and q["config_id"] == [CONFIG] and "scope" not in q
    assert q["redirect_uri"] == ["http://localhost:47800/api/v1/social/instagram/callback"]  # Meta allows http only for localhost


def _state(platform):
    db = SessionLocal()
    uid = db.query(User).filter_by(role="owner").first().id
    db.close()
    return jwt.encode({"sub": uid, "p": platform, "exp": 9999999999}, get_settings().secret_key, algorithm="HS256")


def test_connecting_adds_each_page_and_instagram_account(auth, meta, monkeypatch):
    g = _install(monkeypatch, {
        "/oauth/access_token": lambda kw: {"access_token": "LONG" if "fb_exchange_token" in kw["params"] else "SHORT",
                                           "expires_in": 5184000},
        "/me/accounts": PAGES})
    def cb(platform, state):
        return auth.get(f"{API}/social/{platform}/callback", params={"code": "c", "state": _state(state)}, follow_redirects=False)
    r = cb("facebook", "facebook")
    assert r.status_code == 307 and r.headers["location"].endswith("/settings?connected=facebook")
    assert cb("instagram", "instagram").headers["location"].endswith("/settings?connected=instagram")
    # a state made for one platform can't be used to connect another
    assert cb("instagram", "facebook").status_code == 400
    db = SessionLocal()
    rows = {(a.platform, a.external_id): a for a in db.query(SocialAccount).filter(SocialAccount.platform.in_(["facebook", "instagram"]))}
    assert set(rows) == {("facebook", "p1"), ("instagram", "ig1")}  # the read-only Page is skipped
    assert rows[("instagram", "ig1")].account_name == "@coregrow"
    tok = CredentialVault().decrypt(rows[("instagram", "ig1")].encrypted_tokens)
    assert tok["page_token"] == "PAGE1" and tok["ig_id"] == "ig1" and tok["user_token"] == "LONG"
    assert all("SHORT" not in str(c) or "fb_exchange_token" in str(c) for c in g.calls)
    for a in rows.values():
        db.delete(a)
    db.commit()


def test_publish_to_facebook_page_uses_resumable_upload(meta, monkeypatch, tmp_path):
    import time

    from app.publishing.providers import get_provider
    video = tmp_path / "v.mp4"
    video.write_bytes(b"x" * 1000)
    g = _install(monkeypatch, {
        f"/{APP_ID}/uploads": {"id": "upload:S1"},
        "/upload:S1": {"h": "HANDLE"},
        "/p1/videos": {"id": "V9"}})
    tokens = {"page_id": "p1", "page_token": "PAGE1", "user_token": "LONG", "user_expires_at": time.time() + 999}
    res = get_provider("facebook").publish(tokens, str(video), {"title": "Launch", "description": "Hello", "tags": ["grow"]})
    assert res == {"platform_post_id": "V9", "url": "https://www.facebook.com/p1/videos/V9"}
    start, upload, finish = g.calls
    assert start[2]["params"]["file_length"] == 1000 and start[2]["params"]["file_type"] == "video/mp4"
    assert upload[2]["headers"] == {"Authorization": "OAuth LONG", "file_offset": "0"}
    assert finish[1].startswith("https://graph-video.facebook.com/v27.0/")
    assert finish[2]["data"]["fbuploader_video_file_chunk"] == "HANDLE" and finish[2]["data"]["access_token"] == "PAGE1"
    assert finish[2]["data"]["description"] == "Hello\n\n#grow"
    tokens["user_expires_at"] = time.time() - 1
    with pytest.raises(Exception, match="Reconnect"):
        get_provider("facebook").publish(tokens, str(video), {"title": "Launch"})


def test_publish_instagram_reel_waits_for_processing(meta, monkeypatch, tmp_path):
    from app.publishing import providers
    video = tmp_path / "v.mp4"
    video.write_bytes(b"x" * 500)
    states = iter(["IN_PROGRESS", "FINISHED"])
    g = _install(monkeypatch, {
        "/ig1/media_publish": {"id": "M1"},
        "/ig1/media": {"id": "C1"},
        "rupload.facebook.com": {"success": True},
        "/C1": lambda kw: {"status_code": next(states)},
        "/M1": {"permalink": "https://www.instagram.com/reel/abc/"}})
    p = providers.get_provider("instagram")
    tokens = {"page_id": "p1", "page_token": "PAGE1", "ig_id": "ig1", "user_token": "LONG", "user_expires_at": 0}
    res = p._publish_instagram(tokens, str(video), {"title": "Launch"}, "Hello", wait=0)
    assert res == {"platform_post_id": "M1", "url": "https://www.instagram.com/reel/abc/"}
    create, upload = g.calls[0], g.calls[1]
    assert create[2]["data"]["media_type"] == "REELS" and create[2]["data"]["upload_type"] == "resumable"
    assert create[2]["data"]["caption"] == "Launch\n\nHello"
    assert upload[1] == "https://rupload.facebook.com/ig-api-upload/v27.0/C1"
    assert upload[2]["headers"]["file_size"] == "500" and upload[2]["headers"]["offset"] == "0"

    _install(monkeypatch, {"/ig1/media": {"id": "C2"}, "rupload.facebook.com": {"success": True},
                           "/C2": {"status_code": "ERROR", "status": "Unsupported format"}})
    with pytest.raises(providers.ProviderError, match="Unsupported format"):
        p._publish_instagram(tokens, str(video), {}, "", wait=0)


def test_expired_facebook_sign_in_says_reconnect(meta, monkeypatch):
    from app.publishing import providers
    _install(monkeypatch, {"/me/accounts": (400, {"error": {"message": "Session has expired", "code": 190}})})
    with pytest.raises(providers.ProviderError, match="Reconnect"):
        providers.get_provider("facebook").accounts({"user_token": "OLD", "user_expires_at": 0})


def test_facebook_and_instagram_posts_must_be_public(auth, meta):
    from tests.test_api import _owner_id
    db = SessionLocal()
    a = SocialAccount(owner_id=_owner_id(), platform="instagram", external_id="ig-pub", account_name="@x", status="connected",
                      encrypted_tokens=CredentialVault().encrypt({"page_token": "t", "ig_id": "ig-pub"}))
    db.add(a)
    db.commit()
    item = auth.post(f"{API}/content", json={"kind": "post", "title": "Reel", "platform": "instagram"}).json()
    auth.post(f"{API}/content/{item['id']}/submit")
    ap = [x for x in auth.get(f"{API}/approvals").json() if x["content_item_id"] == item["id"]][0]
    auth.post(f"{API}/approvals/{ap['id']}/decide", json={"decision": "approve"})
    r = auth.post(f"{API}/publishing/schedule", json={"content_item_id": item["id"], "social_account_id": a.id, "privacy": "private"})
    assert r.status_code == 400 and "always public" in r.json()["detail"]
    r = auth.post(f"{API}/publishing/schedule", json={"content_item_id": item["id"], "social_account_id": a.id, "privacy": "public"})
    assert r.status_code == 201, r.text


def test_meta_app_keys_are_checked(monkeypatch):
    from app.services import appkeys
    assert appkeys.validate("meta_app_id", " 1234567890123 ") == "1234567890123"
    for field, bad in (("meta_app_id", "abc"), ("meta_app_secret", "short"), ("meta_config_id", "12a")):
        with pytest.raises(ValueError):
            appkeys.validate(field, bad)
    _install(monkeypatch, {"/oauth/access_token": (400, {"error": {"message": "Error validating client secret", "code": 1}})})
    assert "didn't accept" in appkeys.test_meta(APP_ID, SECRET)
    _install(monkeypatch, {"/oauth/access_token": {"access_token": "APP|TOKEN"}})
    assert appkeys.test_meta(APP_ID, SECRET) is None
