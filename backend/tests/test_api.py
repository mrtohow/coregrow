"""Integration tests through the HTTP API (real FFmpeg, real database, local storage)."""
import json
import subprocess
from pathlib import Path

import pytest

from app.agents import llm, workforce
from app.db import SessionLocal
from app.models import AITask, ContentItem, MediaFile, Notification, SocialAccount, User
from app.security import CredentialVault
from tests.conftest import OWNER, make_clip, needs_ffmpeg, upload

API = "/api/v1"


# --------------------------------------------------------------------------- auth
def test_requires_login(client):
    assert client.get(f"{API}/dashboard").status_code == 401


def test_login_logout_and_bad_password(client):
    assert client.post(f"{API}/auth/login", json={**OWNER, "password": "wrong-password-xx"}).status_code == 401
    r = client.post(f"{API}/auth/login", json=OWNER)
    assert r.status_code == 200 and "password_hash" not in json.dumps(r.json())
    assert client.get(f"{API}/auth/me").json()["user"]["email"] == OWNER["email"]
    client.post(f"{API}/auth/logout")
    client.cookies.clear()
    assert client.get(f"{API}/auth/me").status_code == 401


def test_login_rate_limit(client):
    for _ in range(10):
        client.post(f"{API}/auth/login", json={**OWNER, "password": "wrong-password-xx"})
    assert client.post(f"{API}/auth/login", json=OWNER).status_code == 429


def test_viewer_cannot_approve_or_edit(client):
    from app.security import hash_password
    db = SessionLocal()
    db.add(User(email="viewer@example.com", password_hash=hash_password("viewer-password-123"), role="viewer"))
    db.commit()
    client.post(f"{API}/auth/login", json={"email": "viewer@example.com", "password": "viewer-password-123"})
    assert client.post(f"{API}/projects", json={"name": "x"}).status_code == 403


def test_dashboard_empty_state(auth):
    d = auth.get(f"{API}/dashboard").json()
    assert d["counts"]["projects"] == 0 and d["pending_approvals"] == [] and d["performance"] == {}


# --------------------------------------------------------------------------- uploads & storage
def test_resumable_upload_and_quota(auth, tmp_path):
    f = tmp_path / "notes.srt"
    f.write_bytes(b"1\n00:00:00,000 --> 00:00:01,000\nHi\n" * 20000)
    data = f.read_bytes()
    r = auth.post(f"{API}/uploads", json={"filename": f.name, "size_bytes": len(data)}).json()
    cb = r["chunk_bytes"]
    # send chunks out of order and skip one: completion must refuse and report missing chunk
    for i in reversed(range(1, r["total_chunks"])):
        auth.put(f"{API}/uploads/{r['upload_id']}/chunks/{i}", content=data[i * cb:(i + 1) * cb])
    resp = auth.post(f"{API}/uploads/{r['upload_id']}/complete")
    assert resp.status_code == 409 and 0 in resp.json()["detail"]["missing_chunks"]
    assert auth.get(f"{API}/uploads/{r['upload_id']}").json()["received"] == list(range(1, r["total_chunks"]))
    auth.put(f"{API}/uploads/{r['upload_id']}/chunks/0", content=data[:cb])  # resume
    m = auth.post(f"{API}/uploads/{r['upload_id']}/complete").json()
    assert m["size_bytes"] == len(data)
    assert auth.post(f"{API}/uploads", json={"filename": "big.mov", "size_bytes": 10 ** 15}).status_code in (413, 507)
    assert auth.post(f"{API}/uploads", json={"filename": "evil.exe", "size_bytes": 10}).status_code == 400


def test_same_file_uploaded_again_in_a_project_shows_in_that_project(auth, tmp_path):
    """A file first uploaded outside a project is stored once; uploading it again inside a project must
    make it appear in that project's media (it used to finish 'done' and show nothing)."""
    f = tmp_path / "logo.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"x" * 500)

    def send(project_id):
        r = auth.post(f"{API}/uploads", json={"filename": f.name, "size_bytes": f.stat().st_size, "project_id": project_id}).json()
        auth.put(f"{API}/uploads/{r['upload_id']}/chunks/0", content=f.read_bytes())
        return auth.post(f"{API}/uploads/{r['upload_id']}/complete").json()

    first = send(None)
    a = auth.post(f"{API}/projects", json={"name": "intro"}).json()["id"]
    b = auth.post(f"{API}/projects", json={"name": "other"}).json()["id"]
    assert auth.get(f"{API}/media", params={"project_id": a}).json() == []
    again = send(a)
    assert again["id"] == first["id"]  # still stored once
    assert [m["id"] for m in auth.get(f"{API}/media", params={"project_id": a}).json()] == [first["id"]]
    assert auth.get(f"{API}/media", params={"project_id": b}).json() == []  # not in other projects
    counts = {p["id"]: p["media_count"] for p in auth.get(f"{API}/projects").json()}
    assert counts[a] == 1 and counts[b] == 0


def test_wrong_chunk_size_rejected(auth):
    r = auth.post(f"{API}/uploads", json={"filename": "a.wav", "size_bytes": 1000}).json()
    assert auth.put(f"{API}/uploads/{r['upload_id']}/chunks/0", content=b"x" * 10).status_code == 400


@needs_ffmpeg
def test_original_is_preserved_byte_for_byte(auth, tmp_path):
    from app.services.storage import get_storage
    clip = make_clip(tmp_path / "C0001.MP4")
    m = upload(auth, clip)
    stored = Path(get_storage().local_path(m["storage_key"]))
    assert stored.read_bytes() == clip.read_bytes()
    with pytest.raises(FileExistsError):
        get_storage().put_file(str(clip), m["storage_key"])
    # duplicate upload re-uses the stored original
    assert upload(auth, clip)["id"] == m["id"]


# --------------------------------------------------------------------------- video pipeline end to end
@needs_ffmpeg
def test_video_pipeline_4k_render_and_cgproj(auth, tmp_path):
    p = auth.post(f"{API}/projects", json={"name": "Launch film"}).json()
    uhd = upload(auth, make_clip(tmp_path / "UHD.MP4", size="3840x2160", seconds=2), p["id"])
    hd = upload(auth, make_clip(tmp_path / "HD.MP4", size="1920x1080", seconds=2, tone=660), p["id"])
    m = auth.get(f"{API}/media/{uhd['id']}").json()
    assert m["status"] == "ready", m.get("error")
    assert (m["width"], m["height"], m["fps"]) == (3840, 2160, "25/1")
    assert m["analysis"]["segments"] and m["proxy_url"] and m["thumbnail_url"]

    tl = auth.post(f"{API}/projects/{p['id']}/timelines", json={"name": "Edit"}).json()
    assert (tl["timeline"]["width"], tl["timeline"]["fps"]) == (3840, "25/1")  # inherited from source
    doc = auth.get(f"{API}/timelines/{tl['id']}").json()["document"]
    doc["tracks"] = [
        {"kind": "video", "clips": [{"id": "11111111-1111-1111-1111-111111111111", "media_id": uhd["id"], "start": 0, "in_point": 0, "out_point": 1.5},
                                    {"id": "22222222-2222-2222-2222-222222222222", "media_id": uhd["id"], "start": 1.2, "in_point": 0.2, "out_point": 1.5,
                                     "props": {"grade": {"contrast": 10, "saturation": 5}}}],
         "transitions": [{"from_clip": "11111111-1111-1111-1111-111111111111", "to_clip": "22222222-2222-2222-2222-222222222222", "duration": 0.3}]},
        {"kind": "text", "clips": [{"start": 0.1, "in_point": 0, "out_point": 1.0, "props": {"text": "We Listen."}}]},
        {"kind": "audio", "clips": [{"media_id": uhd["id"], "start": 0, "in_point": 0, "out_point": 2.0,
                                      "props": {"keyframes": {"volume": [{"t": 0, "v": 0}, {"t": 0.5, "v": 1}]}}}]}]
    doc["captions"] = [{"start": 0, "end": 1, "text": "CoreGrow"}]
    saved = auth.put(f"{API}/timelines/{tl['id']}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert saved.status_code == 200, saved.text
    # stale version is rejected (no lost edits)
    assert auth.put(f"{API}/timelines/{tl['id']}", json={"document": doc, "base_version": doc["timeline"]["version"]}).status_code == 409
    v2 = saved.json()["document"]
    assert v2["tracks"][0]["clips"][0]["id"] == "11111111-1111-1111-1111-111111111111"  # ids stable across saves

    # markers, rotation and the newer keyframes are saved and read back
    v2["markers"] = [{"t": 1.5, "label": "Hook", "color": "#EF4444"}]
    c0 = v2["tracks"][0]["clips"][0]["props"]
    c0["transform"]["rotation"] = 12
    c0["keyframes"] = {"rotation": [{"t": 0, "v": 0}, {"t": 1, "v": 30}], "opacity": [{"t": 0, "v": 0.5}]}
    r3 = auth.put(f"{API}/timelines/{tl['id']}", json={"document": v2, "base_version": v2["timeline"]["version"]})
    assert r3.status_code == 200, r3.text
    v3 = auth.get(f"{API}/timelines/{tl['id']}").json()["document"]
    assert v3["markers"] == [{"t": 1.5, "label": "Hook", "color": "#EF4444"}]
    assert v3["tracks"][0]["clips"][0]["props"]["transform"]["rotation"] == 12
    assert set(v3["tracks"][0]["clips"][0]["props"]["keyframes"]) == {"rotation", "opacity"}
    v3["tracks"][0]["clips"][0]["props"]["transform"]["rotation"] = 0
    v3["tracks"][0]["clips"][0]["props"]["keyframes"] = {}
    v3["tracks"][0]["clips"][0]["props"]["keyframes"]["spin"] = [{"t": 0, "v": 1}]
    assert auth.put(f"{API}/timelines/{tl['id']}", json={"document": v3, "base_version": v3["timeline"]["version"]}).status_code == 422
    del v3["tracks"][0]["clips"][0]["props"]["keyframes"]["spin"]
    assert auth.put(f"{API}/timelines/{tl['id']}", json={"document": v3, "base_version": v3["timeline"]["version"]}).status_code == 200

    plan = auth.post(f"{API}/timelines/{tl['id']}/render-plan", json={"export": {"resolution": "3840x2160"}}).json()
    assert plan["ok"] and plan["plan"]["native_4k"] and plan["plan"]["estimated_size_bytes"] > 0

    job = auth.post(f"{API}/timelines/{tl['id']}/render", json={"export": {"resolution": "3840x2160"}}).json()
    job = auth.get(f"{API}/renders/{job['id']}").json()
    assert job["status"] == "completed", job.get("error")
    assert job["quality_report"]["passed"]
    checks = {c["check"]: c for c in job["quality_report"]["checks"]}
    assert checks["resolution"]["detail"].startswith("3840x2160") and checks["frame_rate"]["passed"]
    assert job["download_url"] and job["subtitles_url"]

    # HD clip in a 4K export must be refused unless explicitly allowed (then labelled)
    doc = auth.get(f"{API}/timelines/{tl['id']}").json()["document"]
    doc["tracks"][0]["clips"][1]["media_id"] = hd["id"]
    auth.put(f"{API}/timelines/{tl['id']}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    bad = auth.post(f"{API}/timelines/{tl['id']}/render-plan", json={"export": {"resolution": "3840x2160"}}).json()
    assert not bad["ok"] and bad["native_max"] == "1920x1080"
    up = auth.post(f"{API}/timelines/{tl['id']}/render-plan",
                   json={"export": {"resolution": "3840x2160", "allow_upscale": True}}).json()
    assert up["plan"]["upscaled"] and "UPSCALED" in up["plan"]["label"]

    # .cgproj export -> import into another project re-links media by SHA-256
    raw = auth.get(f"{API}/timelines/{tl['id']}/cgproj")
    assert raw.headers["content-disposition"].endswith('.cgproj"')
    p2 = auth.post(f"{API}/projects", json={"name": "Copy target"}).json()
    imp = auth.post(f"{API}/projects/{p2['id']}/import-cgproj", files={"file": ("x.cgproj", raw.content, "application/json")})
    assert imp.status_code == 201, imp.text
    dup = auth.post(f"{API}/projects/{p['id']}/duplicate").json()
    assert len(auth.get(f"{API}/projects/{dup['id']}").json()["timelines"]) == 2

    # media used in a timeline cannot be deleted
    assert auth.delete(f"{API}/media/{uhd['id']}").status_code == 409


@needs_ffmpeg
def test_slog3_sidecar_identification_and_owner_confirmation(auth, tmp_path):
    clip = make_clip(tmp_path / "C0007.MP4", pix="yuv422p10le")
    m = upload(auth, clip)
    xml = tmp_path / "C0007M01.XML"
    xml.write_text('<?xml version="1.0" encoding="UTF-8"?><NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20">'
                   '<Device manufacturer="Sony" modelName="ILCE-7SM3" serialNo="1"/><VideoFrame captureFps="25p" formatFps="25p"/>'
                   '<AcquisitionRecord><Group name="CameraUnitMetadataSet">'
                   '<Item name="CaptureGammaEquation" value="s-log3-cine"/><Item name="CaptureColorPrimaries" value="S-Gamut3Cine-SLog3"/>'
                   '</Group></AcquisitionRecord></NonRealTimeMeta>')
    upload(auth, xml)
    got = auth.get(f"{API}/media/{m['id']}").json()
    assert got["color_profile"] == "slog3_sgamut3cine" and got["color_profile_source"] == "sidecar"
    assert got["camera"]["model"] == "ILCE-7SM3" and got["bit_depth"] == 10 and got["chroma"] == "422"
    # owner overrides; invalid profile rejected
    assert auth.post(f"{API}/media/{m['id']}/color-profile", json={"color_profile": "banana"}).status_code == 400
    r = auth.post(f"{API}/media/{m['id']}/color-profile", json={"color_profile": "rec709"}).json()
    assert r["color_profile_source"] == "owner"


# --------------------------------------------------------------------------- approvals & publishing gate
def _owner_id():
    db = SessionLocal()
    return db.query(User).filter_by(role="owner").first().id


def _connected_youtube():
    db = SessionLocal()
    a = SocialAccount(owner_id=_owner_id(), platform="youtube", external_id="UC1", account_name="CoreGrow",
                      status="connected", encrypted_tokens=CredentialVault().encrypt({"access_token": "x"}))
    db.add(a)
    db.commit()
    return a.id


def test_approval_gate_blocks_unapproved_and_edited_content(auth):
    item = auth.post(f"{API}/content", json={"kind": "post", "title": "Launch post", "body": "Hello", "platform": "youtube"}).json()
    acct = _connected_youtube()
    r = auth.post(f"{API}/publishing/schedule", json={"content_item_id": item["id"], "social_account_id": acct})
    assert r.status_code == 403 and "approved" in r.json()["detail"]

    auth.post(f"{API}/content/{item['id']}/submit")
    ap = auth.get(f"{API}/approvals").json()[0]
    assert auth.post(f"{API}/approvals/{ap['id']}/decide", json={"decision": "request_changes"}).status_code == 400
    assert auth.post(f"{API}/approvals/{ap['id']}/decide", json={"decision": "approve"}).json()["status"] == "approved"

    # editing after approval invalidates it
    auth.patch(f"{API}/content/{item['id']}", json={"body": "Changed after approval"})
    r = auth.post(f"{API}/publishing/schedule", json={"content_item_id": item["id"], "social_account_id": acct})
    assert r.status_code == 403 and "changed" in r.json()["detail"]


def test_pending_platform_never_pretends(auth):
    providers = {p["platform"]: p for p in auth.get(f"{API}/social/providers").json()}
    assert providers["tiktok"]["available"] is False and providers["tiktok"]["requirements"]
    assert providers["youtube"]["implemented"] is True and providers["youtube"]["configured"] is False


def test_publish_failure_is_reported_not_faked(auth):
    from app.models import Approval, PublishedPost
    from app.services.jobs import publish_post
    item = auth.post(f"{API}/content", json={"kind": "post", "title": "T", "platform": "youtube"}).json()
    auth.post(f"{API}/content/{item['id']}/submit")
    ap = auth.get(f"{API}/approvals").json()[0]
    auth.post(f"{API}/approvals/{ap['id']}/decide", json={"decision": "approve"})
    acct = _connected_youtube()
    post = auth.post(f"{API}/publishing/schedule", json={"content_item_id": item["id"], "social_account_id": acct}).json()
    db = SessionLocal()
    publish_post(db, post["id"])  # no rendered video attached -> must fail with a clear error
    p = db.get(PublishedPost, post["id"])
    assert p.status == "failed" and p.platform_post_id is None and "video" in p.error.lower()


# --------------------------------------------------------------------------- AI workforce
def test_ai_task_fails_honestly_without_openai(auth):
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "Research five trending topics"}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "failed" and "OpenAI API key" in t["error"]


def test_ai_orchestration_with_stubbed_model(auth, monkeypatch):
    """Runs planner + agents end to end with a deterministic model stub (no network)."""
    def fake(system, user, schema, name="result", web_search=False, images=None):
        props = schema.get("properties", {})
        if "steps" in props:
            return {"data": {"summary": "plan", "steps": [
                {"key": "s1", "agent": "research", "action": "trending_topics", "params": {"count": 2}, "depends_on": []},
                {"key": "s2", "agent": "strategist", "action": "video_ideas", "params": {"count": 2}, "depends_on": ["s1"]},
                {"key": "s3", "agent": "strategist", "action": "scripts", "params": {}, "depends_on": ["s2"]},
                {"key": "s4", "agent": "publisher", "action": "prepare_posts", "params": {}, "depends_on": ["s3"]}]},
                "sources": [], "tokens": 10}
        if "topics" in props:
            return {"data": {"summary": "s", "topics": [{"title": "AI for SMEs", "why_now": "x", "audience": "y",
                                                         "evidence": [{"claim": "c", "source_url": "https://example.com", "verified": True}],
                                                         "content_angles": []}], "assumptions": ["a"]},
                    "sources": [{"url": "https://example.com", "title": "Ex"}], "tokens": 5}
        if "ideas" in props:
            return {"data": {"ideas": [{"title": "Idea 1", "hook": "h", "concept": "c", "format": "short", "platforms": ["tiktok"],
                                        "length_seconds": 30, "shot_list": [], "why_it_works": "w"}]}, "sources": [], "tokens": 5}
        if "scripts" in props:
            return {"data": {"scripts": [{"title": "Script 1", "hook": "h", "scenes": [{"visual": "v", "voiceover": "vo",
                                                                                          "on_screen_text": "t", "seconds": 3}],
                                          "call_to_action": "Book a call", "estimated_seconds": 30}]}, "sources": [], "tokens": 5}
        if "score" in props:
            return {"data": {"score": 8, "strengths": ["clear"], "risks": []}, "sources": [], "tokens": 2}
        raise AssertionError(f"unexpected schema {list(props)}")

    monkeypatch.setattr(llm, "complete_json", fake)
    monkeypatch.setattr(llm, "is_configured", lambda: True)
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "Research topics, create concepts and scripts"}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t
    assert [r["status"] for r in t["runs"]] == ["completed"] * 4
    approvals = auth.get(f"{API}/approvals").json()
    assert approvals and approvals[0]["ai_review"]["score"] == 8
    # nothing was published by the AI
    assert auth.get(f"{API}/publishing/posts").json() == []


def test_failed_step_skips_dependents_and_retry(auth, monkeypatch):
    calls = {"n": 0}

    def flaky(system, user, schema, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise llm.AIError("rate limited")
        return {"data": {"summary": "s", "topics": [], "assumptions": []}, "sources": [], "tokens": 1} if "topics" in schema["properties"] \
            else {"data": {"ideas": []}, "sources": [], "tokens": 1}

    monkeypatch.setattr(llm, "complete_json", flaky)
    steps = [{"key": "s1", "agent": "research", "action": "trending_topics"},
             {"key": "s2", "agent": "strategist", "action": "video_ideas", "depends_on": ["s1"]}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "direct", "steps": steps}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "failed" and [r["status"] for r in t["runs"]] == ["failed", "skipped"]
    assert "rate limited" in t["runs"][0]["error"]
    auth.post(f"{API}/ai/tasks/{t['id']}/retry")
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed"


def test_audit_log_records_actions(auth):
    auth.post(f"{API}/projects", json={"name": "Audited"})
    actions = [a["action"] for a in auth.get(f"{API}/audit").json()]
    assert "auth.login" in actions and "project.create" in actions


@needs_ffmpeg
def test_auto_edit_versions_and_slog3_render(auth, tmp_path):
    """Video Producer auto-edit (no LLM needed) -> editable timelines -> S-Log3 graded render."""
    p = auth.post(f"{API}/projects", json={"name": "Auto"}).json()
    ids = [upload(auth, make_clip(tmp_path / f"C000{i}.MP4", seconds=4, tone=300 + i * 100), p["id"])["id"] for i in range(3)]
    # owner marks the first clip as S-Log3 so the LUT transform path is exercised
    auth.post(f"{API}/media/{ids[0]}/color-profile", json={"color_profile": "slog3_sgamut3cine"})
    steps = [{"key": "e", "agent": "video_producer", "action": "auto_edit",
              "params": {"target_seconds": 8, "style": "smooth", "versions": ["reels_tiktok_shorts"]}}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "auto edit", "project_id": p["id"], "steps": steps}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t["runs"][0]["error"]
    tl_ids = t["runs"][0]["output"]["timeline_ids"]
    assert len(tl_ids) == 2
    main = auth.get(f"{API}/timelines/{tl_ids[0]}").json()["document"]
    vids = main["tracks"][0]["clips"]
    assert len(vids) >= 2 and main["tracks"][0]["transitions"]
    vertical = auth.get(f"{API}/timelines/{tl_ids[1]}").json()["document"]
    assert vertical["timeline"]["height"] > vertical["timeline"]["width"]
    # vertical crop of HD footage is honestly refused as native, suggested lower
    plan = auth.post(f"{API}/timelines/{tl_ids[1]}/render-plan", json={"export": {"resolution": "source"}}).json()
    assert not plan["ok"] and "enlarge" in plan["error"]
    job = auth.post(f"{API}/timelines/{tl_ids[0]}/render", json={"export": {"resolution": "1280x720", "codec": "hevc"}}).json()
    job = auth.get(f"{API}/renders/{job['id']}").json()
    assert job["status"] == "completed", job.get("error")
    assert {c["check"]: c["passed"] for c in job["quality_report"]["checks"]}["codec"]
    # an approval request can be opened directly from the render
    item = auth.post(f"{API}/renders/{job['id']}/to-content").json()
    assert item["status"] == "pending_approval"


def test_media_list_survives_nan_and_infinity(auth):
    """Silent audio gives a -inf noise floor and blank frames a NaN blur score. Stored analysis with those
    values must not break the media list (it used to return 500, leaving clips stuck on 'analysing')."""
    from app.db import SessionLocal
    from app.models import MediaFile, User
    db = SessionLocal()
    owner = db.query(User).filter_by(role="owner").first()
    db.add(MediaFile(owner_id=owner.id, filename="silent.mp4", kind="video", storage_key="x/silent.mp4", sha256="0" * 64,
                     size_bytes=10, status="ready", duration_s=float("nan"),
                     analysis={"audio": {"noise_floor_db": float("-inf"), "rms_db": float("inf")},
                               "stats": {"blur_mean": float("nan"), "ok": 1.5}}))
    db.commit()
    db.close()
    r = auth.get("/api/v1/media")
    assert r.status_code == 200
    m = r.json()[0]
    assert m["analysis"]["audio"]["noise_floor_db"] is None and m["analysis"]["stats"]["blur_mean"] is None
    assert m["analysis"]["stats"]["ok"] == 1.5 and m["duration_s"] is None


def test_windows_paths_are_escaped_for_ffmpeg_filters():
    from app.services.ffesc import filter_path
    assert filter_path("C:\\Users\\Me\\AppData\\meta.txt") == "C\\:/Users/Me/AppData/meta.txt"
    assert filter_path("/tmp/it's,here.cube") == "/tmp/it\\'s\\,here.cube"


def test_app_keys_saved_to_env_file_and_applied(tmp_path, monkeypatch, auth):
    import pytest as _pt
    from app.config import get_settings
    from app.services import appkeys
    # not the desktop app: the API refuses (keys belong in the server's environment there)
    assert auth.get("/api/v1/system/app-keys").json()["editable"] is False
    assert auth.put("/api/v1/system/app-keys", json={"google_client_id": "1-a.apps.googleusercontent.com"}).status_code == 403
    # desktop: written to <data>/.env, applied without restart, never echoed back in full
    monkeypatch.setenv("COREGROW_DATA_DIR", str(tmp_path))
    (tmp_path / ".env").write_text("SECRET_KEY=keep-me\nGOOGLE_CLIENT_ID=\n")
    with _pt.raises(ValueError):
        appkeys.validate("openai_api_key", "not-a-key")
    try:
        appkeys.save({"google_client_id": appkeys.validate("google_client_id", " 123-abc.apps.googleusercontent.com "),
                      "google_client_secret": "GOCSPX-abcdefghijkl"})
        text = (tmp_path / ".env").read_text()
        assert "SECRET_KEY=keep-me" in text and "GOOGLE_CLIENT_ID=123-abc.apps.googleusercontent.com" in text
        assert text.count("GOOGLE_CLIENT_ID=") == 1 and "GOOGLE_CLIENT_SECRET=GOCSPX-abcdefghijkl" in text
        assert get_settings().google_client_id == "123-abc.apps.googleusercontent.com"
        st = appkeys.status()
        assert st["google"]["client_secret_set"] and "GOCSPX" not in str(st)
    finally:
        appkeys.save({"google_client_id": "", "google_client_secret": ""})
    assert get_settings().google_client_id is None or get_settings().google_client_id == ""


def test_gamma_and_log_lut_replaces_builtin_transform():
    from app.services import color, render
    from app.services.cgproj import Grade
    assert "eq=gamma=1.400" in color.grade_filters({"gamma": 1.4})
    assert not any("gamma" in f for f in color.grade_filters({"gamma": 1.0}))
    g = Grade(lut_id="L", gamma=0.8)
    # camera LUT made for S-Log3: replaces CoreGrow's own log transform (never applied twice)
    chain = render.colour_chain(g, "slog3_sgamut3cine", "/tmp", {"L": "/luts/sony.cube"}, {"L": "slog3_sgamut3cine"})
    luts = [f for f in chain if f.startswith("lut3d")]
    assert len(luts) == 1 and "sony.cube" in luts[0] and any("gamma=0.800" in f for f in chain)
    # creative look made for Rec.709 on S-Log3 footage: built-in transform first, then the look
    chain = render.colour_chain(g, "slog3_sgamut3cine", "/tmp/cg-test-work", {"L": "/luts/look.cube"}, {"L": "rec709"})
    luts = [f for f in chain if f.startswith("lut3d")]
    assert len(luts) == 2 and "look.cube" in luts[1]


@needs_ffmpeg
def test_lut_upload_and_exact_graded_frame(auth, tmp_path):
    clip = upload(auth, make_clip(tmp_path / "shot.mp4", size="640x360", seconds=1))
    clip = auth.get(f"{API}/media/{clip['id']}").json()
    assert clip["status"] == "ready", clip.get("error")
    # an inverting creative LUT, as a user would upload it
    n = 3
    rows = [f"{1 - r / (n - 1):.6f} {1 - g / (n - 1):.6f} {1 - b / (n - 1):.6f}"
            for b in range(n) for g in range(n) for r in range(n)]
    (tmp_path / "Invert Look.cube").write_text(f'TITLE "invert"\nLUT_3D_SIZE {n}\n' + "\n".join(rows) + "\n")
    lut_media = upload(auth, tmp_path / "Invert Look.cube")
    assert lut_media["kind"] == "lut"
    lut = auth.post("/api/v1/brand", json={"kind": "lut", "name": "Invert Look", "media_file_id": lut_media["id"],
                                           "value": {"input_profile": "rec709"}}).json()
    plain = auth.post(f"/api/v1/media/{clip['id']}/graded-frame", json={"t": 0.5, "grade": {}, "height": 180})
    graded = auth.post(f"/api/v1/media/{clip['id']}/graded-frame",
                       json={"t": 0.5, "grade": {"lut_id": lut["id"], "gamma": 1.3}, "height": 180})
    for r in (plain, graded):
        assert r.status_code == 200, r.text
        assert r.headers["content-type"] == "image/jpeg" and r.content[:2] == b"\xff\xd8"
    assert plain.content != graded.content
    assert auth.post(f"/api/v1/media/{clip['id']}/graded-frame", json={"grade": {"lut_id": "nope"}}).status_code == 404


@needs_ffmpeg
def test_delete_project_keeps_shared_media_and_optionally_frees_its_own(auth, tmp_path):
    from app.services.storage import get_storage
    a = auth.post(f"{API}/projects", json={"name": "Old test"}).json()
    b = auth.post(f"{API}/projects", json={"name": "Keeper"}).json()
    own = upload(auth, make_clip(tmp_path / "own.mp4", seconds=1), a["id"])
    shared = upload(auth, make_clip(tmp_path / "shared.mp4", seconds=1, tone=660), a["id"])
    assert upload(auth, tmp_path / "shared.mp4", b["id"])["id"] == shared["id"]  # same file, also in project B

    pv = auth.get(f"{API}/projects/{a['id']}/delete-preview").json()
    assert (pv["timelines"], pv["media_files"], pv["busy"]) == (1, 1, 0) and pv["media_bytes"] == own["size_bytes"]

    # keep media: project goes, both videos stay in the library
    r = auth.delete(f"{API}/projects/{a['id']}")
    assert r.status_code == 200 and r.json()["media_deleted"] == 0
    assert auth.get(f"{API}/projects/{a['id']}").status_code == 404
    assert all(p["id"] != a["id"] for p in auth.get(f"{API}/projects").json())
    assert auth.get(f"{API}/media/{own['id']}").status_code == 200

    # delete media too: only what no other project uses
    c = auth.post(f"{API}/projects", json={"name": "Throwaway"}).json()
    gone = upload(auth, make_clip(tmp_path / "gone.mp4", seconds=1, tone=550), c["id"])
    upload(auth, tmp_path / "shared.mp4", c["id"])
    path = Path(get_storage().local_path(gone["storage_key"]))
    assert path.exists()
    r = auth.delete(f"{API}/projects/{c['id']}?delete_media=true").json()
    assert r["media_deleted"] == 1 and r["bytes_freed"] == gone["size_bytes"]
    assert auth.get(f"{API}/media/{gone['id']}").status_code == 404 and not path.exists()
    assert auth.get(f"{API}/media/{shared['id']}").status_code == 200
    assert auth.get(f"{API}/projects/{b['id']}").status_code == 200


def test_social_disconnect_then_remove(auth):
    with SessionLocal() as db:
        owner = db.query(User).filter_by(email=OWNER["email"]).first()
        a = SocialAccount(owner_id=owner.id, platform="youtube", external_id="chan-1", account_name="Test channel",
                          status="connected", scopes=[], encrypted_tokens=CredentialVault().encrypt({"access_token": "x"}))
        db.add(a)
        db.commit()
        aid = a.id
    assert auth.delete(f"{API}/social/accounts/{aid}?forget=true").status_code == 409  # must disconnect first
    r = auth.delete(f"{API}/social/accounts/{aid}").json()
    assert r["status"] == "disconnected" and not r.get("encrypted_tokens")
    assert auth.delete(f"{API}/social/accounts/{aid}?forget=true").json() == {"deleted": True}
    assert all(x["id"] != aid for x in auth.get(f"{API}/social/accounts").json())


def test_wheel_maths_matches_formula():
    from app.services import color
    assert color.wheel_channels({}) is None and color.wheels_filter({"gain": {"r": 0}}) is None
    ch = color.wheel_channels({"lift": {"y": 0.2}, "gain": {"r": 0.5}, "gamma": {"y": 1}, "offset": {"b": -0.1}})
    assert ch["r"] == (0.1, 1.5, 0.5, 0.0) and ch["g"] == (0.1, 1.0, 0.5, 0.0) and ch["b"] == (0.1, 1.0, 0.5, -0.05)


@needs_ffmpeg
def test_colour_wheels_change_the_exported_picture(auth, tmp_path):
    import io
    import os
    from PIL import Image
    grey = tmp_path / "grey.mp4"
    subprocess.run([os.environ["FFMPEG_PATH"], "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                    "color=c=0x808080:s=320x180:r=25", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(grey)], check=True)
    clip = upload(auth, grey)

    def mean(grade):
        r = auth.post(f"/api/v1/media/{clip['id']}/graded-frame", json={"t": 0.5, "grade": grade, "height": 144})
        assert r.status_code == 200, r.text
        return Image.open(io.BytesIO(r.content)).convert("RGB").resize((1, 1), Image.BOX).getpixel((0, 0))

    base = mean({})
    warm = mean({"wheels": {"gain": {"r": 0.5, "b": -0.5}}})
    assert warm[0] > base[0] + 25 and warm[2] < base[2] - 25 and abs(warm[1] - base[1]) < 6
    bright = mean({"wheels": {"gamma": {"y": 0.6}}})
    assert all(b > a + 15 for a, b in zip(base, bright))
    lifted = mean({"wheels": {"lift": {"y": -0.6}}})
    assert all(b < a - 15 for a, b in zip(base, lifted))
    assert auth.post(f"/api/v1/media/{clip['id']}/graded-frame", json={"grade": {"wheels": {"gain": {"r": 3}}}}).status_code == 400


def test_every_page_can_delete_its_own_items(auth):
    # content (research / ideas / posts...)
    c = auth.post(f"{API}/content", json={"kind": "idea", "title": "Delete me"}).json()
    assert auth.delete(f"{API}/content/{c['id']}").json() == {"deleted": True}
    assert auth.get(f"{API}/content/{c['id']}").status_code == 404
    # a design and its rendered picture
    d = auth.post(f"{API}/designs", json={"format": "youtube_thumbnail", "headline": "Gone soon"})
    assert d.status_code == 201, d.text
    did, mid = d.json()["id"], d.json()["media_file_id"]
    assert auth.delete(f"{API}/content/{did}").status_code == 200
    with SessionLocal() as db:
        assert db.get(MediaFile, mid) is None
    # approval: removed from the Approval Centre, the content stays as a draft
    p = auth.post(f"{API}/content", json={"kind": "post", "title": "Needs approval"}).json()
    auth.post(f"{API}/content/{p['id']}/submit")
    ap = auth.get(f"{API}/approvals").json()[0]
    assert auth.delete(f"{API}/approvals/{ap['id']}").status_code == 200
    assert auth.get(f"{API}/content/{p['id']}").json()["status"] == "draft"
    assert all(a["id"] != ap["id"] for a in auth.get(f"{API}/approvals?status=all").json())
    # calendar entry
    e = auth.post(f"{API}/calendar", json={"title": "Plan", "scheduled_at": "2030-01-01T10:00:00Z"}).json()
    assert auth.delete(f"{API}/calendar/{e['id']}").status_code == 200
    # AI task history (finished tasks only)
    with SessionLocal() as db:
        owner = db.query(User).filter_by(email=OWNER["email"]).first()
        t = AITask(owner_id=owner.id, instruction="old", status="running")
        db.add(t)
        db.commit()
        tid = t.id
    assert auth.delete(f"{API}/ai/tasks/{tid}").status_code == 409
    with SessionLocal() as db:
        db.get(AITask, tid).status = "failed"
        db.commit()
    assert auth.delete(f"{API}/ai/tasks/{tid}").status_code == 200
    # notifications: one, then all
    with SessionLocal() as db:
        db.add_all([Notification(user_id=owner.id, title="a"), Notification(user_id=owner.id, title="b")])
        db.commit()
    items = auth.get(f"{API}/notifications").json()["items"]
    assert auth.delete(f"{API}/notifications/{items[0]['id']}").status_code == 200
    auth.delete(f"{API}/notifications")
    assert auth.get(f"{API}/notifications").json()["items"] == []


def test_design_editor_preview_copy_and_effects(auth):
    """Design Studio editor: live preview (nothing saved), save-as-new, re-save frees the old render."""
    d = auth.post(f"{API}/designs", json={"format": "instagram_square", "headline": "Effects"}).json()
    spec = d["data"]["design"]
    spec["effects"] = {"vignette": 50, "grain": 20, "tint": "#F97316", "tint_strength": 10, "border_width": 12}
    spec["layers"] += [
        {"type": "ellipse", "x": 100, "y": 100, "w": 200, "h": 200, "fill": "#FACC15", "shadow": {"on": True}, "rotation": 15},
        {"type": "text", "text": "Glow", "x": 80, "y": 600, "size": 90, "font": "Georgia", "glow": {"on": True}, "box": {"on": True}, "align": "center", "max_width": 900},
        {"type": "line", "x": 50, "y": 900, "x2": 1000, "y2": 900, "width": 8, "color": "#FFFFFF", "opacity": 0.5},
        {"type": "gradient", "color": "#FF0000AA", "color2": "#0000FF", "direction": "right", "from": 0},
    ]
    with SessionLocal() as db:
        before = db.query(MediaFile).count()
    r = auth.post(f"{API}/designs/preview", json={"design": spec})
    assert r.status_code == 200 and r.headers["content-type"] == "image/png" and r.content[:4] == b"\x89PNG"
    with SessionLocal() as db:
        assert db.query(MediaFile).count() == before  # previews are never stored
    # bad specs are refused politely
    assert auth.post(f"{API}/designs/preview", json={"design": {"width": 99999, "height": 10, "layers": []}}).status_code == 400
    # save as a new design (duplicate / resize / blank canvas)
    c = auth.post(f"{API}/designs/from-spec", json={"design": spec, "title": "Copy"})
    assert c.status_code == 201 and c.json()["title"] == "Copy"
    # re-saving replaces the picture and frees the old one
    old = d["media_file_id"]
    u = auth.put(f"{API}/designs/{d['id']}", json={"design": spec})
    assert u.status_code == 200 and u.json()["media_file_id"] != old
    with SessionLocal() as db:
        assert db.get(MediaFile, old) is None


def test_thumbnails_accept_ratio_wording(auth, monkeypatch):
    """The planner may ask for "9:16" instead of a format name; that once crashed the designer with KeyError '9:16'."""
    from app.services import design
    assert design.format_key("9:16") == "story_vertical" and design.format_key("Vertical TikTok cover") == "story_vertical"
    assert design.format_key("1:1") == "instagram_square" and design.format_key("4:5") == "instagram_portrait"
    assert design.format_key("16:9") == "youtube_thumbnail" and design.format_key("tiktok_cover") == "tiktok_cover"
    assert design.format_key(None) == design.format_key("something odd") == "youtube_thumbnail"

    def fake(system, user, schema, **kw):
        return {"data": {"designs": [{"title": "Promo", "headline": "Look bigger", "subline": "London",
                                      "image_prompt": "office"}]}, "sources": [], "tokens": 1}
    monkeypatch.setattr(llm, "complete_json", fake)
    steps = [{"key": "s1", "agent": "designer", "action": "thumbnails", "params": {"count": 1, "format": "9:16", "titles": ["Promo"]}}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "direct", "steps": steps}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t
    items = [i for i in auth.get(f"{API}/content").json() if i["title"] == "Thumbnail: Promo"]
    spec = items[0]["data"]["design"]
    assert (spec["width"], spec["height"], spec["format"]) == (1080, 1920, "story_vertical")


def test_promo_document_layout():
    from app.services import promo
    scenes = [{"seconds": 3, "headline": "Your Business Deserves More.", "bg_id": "a", "bg_kind": "video", "bg_in": 2},
              {"seconds": 4, "headline": "Websites. Content. Video.", "bg_id": "b", "bg_kind": "image"},
              {"seconds": 3, "headline": "MAKE YOUR BUSINESS LOOK BIGGER.", "sub": "COREGROW – LONDON", "bg_id": "c",
               "bg_kind": "image", "brand_card": True}]
    doc, total = promo.build_document(scenes, "9:16", logo_id="logo")
    assert total == 10 and (doc.timeline.width, doc.timeline.height) == (1080, 1920) and doc.export.aspect == "9:16"
    v = next(t for t in doc.tracks if t.kind == "video")
    assert [c.media_id for c in v.clips] == ["a", "b", "c"] and len(v.transitions) == 2
    assert v.clips[0].in_point == 2 and v.clips[0].props.volume == 0  # footage picture only
    assert abs(doc.duration() - 10) < 0.01
    texts = next(t for t in doc.tracks if t.kind == "text").clips
    assert [c.props.text for c in texts] == ["Your Business Deserves More.", "Websites. Content. Video.", "MAKE YOUR BUSINESS LOOK BIGGER."]
    assert texts[2].props.style.sub == "COREGROW – LONDON" and texts[2].props.style.position == "center"
    assert next(t for t in doc.tracks if t.kind == "graphics").clips[0].media_id == "logo"
    assert promo.aspect_of("Vertical for Reels") == "9:16" and promo.aspect_of("16:9") == "16:9" and promo.aspect_of(None) == "9:16"
    assert promo.plan_seconds([{"seconds": 3}, {"seconds": 4}, {"seconds": 3}], 20) == [6.0, 8.0, 6.0]


def test_make_video_renders_a_finished_mp4(auth, monkeypatch):
    """A video request ends in a rendered MP4 waiting for approval, even with an empty library (brand backdrops)."""
    seen = {}

    def fake(system, user, schema, **kw):
        seen["prompt"] = user
        return {"data": {"title": "CoreGrow promo", "notes": "Scene 1 needs footage of a business owner.", "scenes": [
            {"seconds": 2, "headline": "Your Business Deserves More.", "sub": "", "visual": "owner at work", "media": -1, "brand_card": False},
            {"seconds": 2, "headline": "MAKE YOUR BUSINESS LOOK BIGGER.", "sub": "COREGROW – LONDON", "visual": "brand card",
             "media": -1, "brand_card": True}]}, "sources": [], "tokens": 3}
    monkeypatch.setattr(llm, "complete_json", fake)
    steps = [{"key": "s1", "agent": "video_producer", "action": "make_video",
              "params": {"brief": "10-second promo", "target_seconds": 4, "format": "9:16"}}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "Make a promo video", "steps": steps}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t
    assert "10-second promo" in seen["prompt"]
    jobs = auth.get(f"{API}/renders").json()
    assert jobs and jobs[0]["status"] == "completed", jobs
    assert (jobs[0]["plan"]["width"], jobs[0]["plan"]["height"]) == (1080, 1920) and abs(jobs[0]["plan"]["duration_s"] - 4) < 0.05
    item = next(i for i in auth.get(f"{API}/content").json() if i["title"] == "CoreGrow promo")
    assert item["kind"] == "video" and item["media_file_id"] == jobs[0]["output_media_id"]
    assert "brand-colour backdrop" in item["body"] and "business owner" in item["body"]
    assert any(a["content_item_id"] == item["id"] for a in auth.get(f"{API}/approvals").json())


def test_make_video_uses_attached_pictures(auth, monkeypatch, tmp_path):
    """Pictures attached to a task (the Add pictures button) are what the video is built from."""
    from PIL import Image
    from app.db import SessionLocal
    from app.models import MediaFile, Timeline
    from app.services.media import ingest_file
    me = auth.get(f"{API}/auth/me").json()
    uid = (me.get("user") or me)["id"]
    db = SessionLocal()
    ids = []
    for n, colour in enumerate(("#C0392B", "#27AE60")):
        path = tmp_path / f"shop{n}.jpg"
        Image.new("RGB", (1200, 1600), colour).save(path, "JPEG")
        m = ingest_file(db, uid, str(path), f"shop{n}.jpg", None, kind_hint="image")
        m.width, m.height, m.status = 1200, 1600, "ready"
        ids.append(m.id)
    db.commit()
    seen = {}

    def fake(system, user, schema, **kw):
        seen["prompt"], seen["images"] = user, len(kw.get("images") or [])
        return {"data": {"title": "Shop promo", "notes": "", "scenes": [
            {"seconds": 2, "headline": "Fresh every day", "sub": "", "visual": "shop", "media": 1, "brand_card": False},
            {"seconds": 2, "headline": "Visit us", "sub": "", "visual": "shop", "media": 0, "brand_card": False}]},
            "sources": [], "tokens": 1}
    monkeypatch.setattr(llm, "complete_json", fake)
    assert auth.post(f"{API}/ai/tasks", json={"instruction": "make a video", "media_ids": ["not-mine"]}).status_code == 400
    steps = [{"key": "s1", "agent": "video_producer", "action": "make_video", "params": {"target_seconds": 4}}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "Make a video from my pictures", "steps": steps, "media_ids": ids}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t
    assert t["plan"]["attached_media_ids"] == ids
    assert seen["images"] == 2 and "attached these pictures specifically" in seen["prompt"] and "shop0.jpg" in seen["prompt"]
    item = next(i for i in auth.get(f"{API}/content").json() if i["title"] == "Shop promo")
    db.expire_all()
    tl = db.get(Timeline, item["data"]["timeline_ids"][0])
    scenes = next(tr for tr in tl.tracks if tr.kind == "video")
    assert [c.media_file_id for c in sorted(scenes.clips, key=lambda c: c.start)] == [ids[1], ids[0]]
    db.close()


def test_promo_wide_picture_gets_blurred_backdrop():
    from app.services import promo
    scenes = [{"seconds": 3, "headline": "Wide", "bg_id": "wide", "bg_kind": "image", "bg_w": 1920, "bg_h": 1080},
              {"seconds": 3, "headline": "Tall", "bg_id": "tall", "bg_kind": "image", "bg_w": 1080, "bg_h": 1920}]
    doc, _ = promo.build_document(scenes, "9:16")
    back, front = [t for t in doc.tracks if t.kind == "video"]
    assert back.name == "Backdrops" and [c.media_id for c in back.clips] == ["wide"]
    assert back.clips[0].effects[0].type == "blur" and back.clips[0].props.transform.fit == "fill"
    assert [c.props.transform.fit for c in front.clips] == ["fit", "fill"]  # the wide one is shown whole


def test_make_video_trims_bars_drops_empty_scenes_and_ends_on_brand(auth, monkeypatch, tmp_path):
    from PIL import Image, ImageDraw
    from app.db import SessionLocal
    from app.models import MediaFile, Timeline
    from app.services.media import ingest_file
    me = auth.get(f"{API}/auth/me").json()
    uid = (me.get("user") or me)["id"]
    db = SessionLocal()
    im = Image.new("RGB", (1000, 1000), "black")  # a wide photo saved inside a square with black bars
    ImageDraw.Draw(im).rectangle((0, 220, 999, 779), fill="#3388CC")
    path = tmp_path / "barred.jpg"
    im.save(path, "JPEG")
    m = ingest_file(db, uid, str(path), "barred.jpg", None, kind_hint="image")
    m.width, m.height, m.status = 1000, 1000, "ready"
    db.commit()

    def fake(system, user, schema, **kw):
        return {"data": {"title": "Bars", "notes": "ok", "scenes": [
            {"seconds": 2, "headline": "Hello", "sub": "", "visual": "x", "media": 0, "brand_card": False},
            {"seconds": 2, "headline": "", "sub": "", "visual": "placeholder removed", "media": -1, "brand_card": False}]},
            "sources": [], "tokens": 1}
    monkeypatch.setattr(llm, "complete_json", fake)
    steps = [{"key": "s1", "agent": "video_producer", "action": "make_video", "params": {}}]
    t = auth.post(f"{API}/ai/tasks", json={"instruction": "Make a video from my picture", "steps": steps, "media_ids": [m.id]}).json()
    t = auth.get(f"{API}/ai/tasks/{t['id']}").json()
    assert t["status"] == "completed", t
    item = next(i for i in auth.get(f"{API}/content").json() if i["title"] == "Bars")
    assert [s["headline"] for s in item["data"]["scenes"]][0] == "Hello" and len(item["data"]["scenes"]) == 2  # empty one gone, brand card added
    db.expire_all()
    tl = db.get(Timeline, item["data"]["timeline_ids"][0])
    front = next(tr for tr in tl.tracks if tr.kind == "video" and tr.name == "Scenes")
    first = db.get(MediaFile, sorted(front.clips, key=lambda c: c.start)[0].media_file_id)
    assert first.filename == "barred-trimmed.jpg" and abs(first.height - 560) <= 8 and first.width == 1000
    db.close()
