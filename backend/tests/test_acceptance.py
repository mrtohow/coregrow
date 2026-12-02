"""Acceptance tests for local hardware, the multi-track timeline, project recovery and the account system.

Each test maps to an acceptance criterion. Hardware tests use the machine running the tests; when a
criterion depends on hardware that is absent (no GPU / no working hardware encoder) the test is
skipped with that reason rather than faked.
"""
import re
import socketserver
import subprocess
import threading
import uuid
from datetime import timedelta
from email import message_from_bytes, policy
from fractions import Fraction
from pathlib import Path

import pytest

from app.config import get_settings
from app.db import SessionLocal
from app.models import AuthToken, User, utcnow
from app.services import hardware, render
from tests.conftest import OWNER, make_clip, needs_ffmpeg, upload

API = "/api/v1"


# --------------------------------------------------------------------------- helpers
class _SMTPHandler(socketserver.StreamRequestHandler):
    def handle(self):
        w = lambda s: self.wfile.write((s + "\r\n").encode())  # noqa: E731
        w("220 test-smtp ready")
        data_mode, buf = False, []
        while True:
            line = self.rfile.readline()
            if not line:
                return
            if data_mode:
                if line in (b".\r\n", b".\n"):
                    self.server.messages.append(b"".join(buf))
                    buf, data_mode = [], False
                    w("250 2.0.0 queued")
                else:
                    buf.append(line[1:] if line.startswith(b"..") else line)
                continue
            cmd = line.decode(errors="replace").strip().upper()
            if cmd.startswith(("EHLO", "HELO")):
                w("250 test-smtp")
            elif cmd.startswith(("MAIL", "RCPT", "RSET", "NOOP")):
                w("250 ok")
            elif cmd == "DATA":
                data_mode = True
                w("354 end with .")
            elif cmd == "QUIT":
                w("221 bye")
                return
            else:
                w("502 unsupported")


@pytest.fixture
def smtp(monkeypatch):
    """A real SMTP server on localhost; the app is configured to deliver through it."""
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _SMTPHandler)
    srv.daemon_threads = True
    srv.messages = []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    s = get_settings()
    for k, v in {"email_backend": "smtp", "smtp_host": "127.0.0.1", "smtp_port": srv.server_address[1],
                 "smtp_security": "none", "smtp_username": None, "frontend_url": "https://app.coregrow.test"}.items():
        monkeypatch.setattr(s, k, v)
    yield srv
    srv.shutdown()


def _reset_link(raw: bytes) -> str:
    msg = message_from_bytes(raw, policy=policy.default)
    body = msg.get_body(preferencelist=("plain",)).get_content()
    m = re.search(r"(https://\S+/reset-password#token=([\w-]+))", body)
    assert m, body
    return m.group(2)


def _wait_ready(client, mid, timeout=120):
    import time
    t0 = time.time()
    while time.time() - t0 < timeout:
        m = client.get(f"{API}/media/{mid}").json()
        if m["status"] in ("ready", "failed"):
            return m
        time.sleep(0.5)
    raise AssertionError("media not ready")


def _audio_only(path: Path, seconds=3, tone=220):
    subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                    f"sine=f={tone}:r=48000", "-t", str(seconds), "-c:a", "pcm_s16le", str(path)], check=True)
    return path


# --------------------------------------------------------------------------- 1. hardware
def test_detects_local_gpu_and_reports_hardware(auth):
    info = hardware.static_info(refresh=True)
    if not info["gpus"]:
        pytest.skip("No GPU visible to the OS on this machine")
    g = info["gpus"][0]
    assert g["name"] and g["vendor"] in ("NVIDIA", "AMD", "Intel", "Apple", "Unknown")
    r = auth.get(f"{API}/system/hardware").json()
    tm = r["this_machine"]
    assert tm["gpus"][0]["name"] == g["name"]
    assert tm["cpu_threads"] >= 1 and tm["ram_total_bytes"] > 0
    assert tm["acceleration"]["method"] in ("nvenc", "amf", "qsv", "vaapi", "videotoolbox", "software")


def test_ram_usage_can_be_monitored(auth):
    m = auth.get(f"{API}/system/hardware").json()["this_machine"]["metrics"]
    assert m["available"] is True
    assert 0 < m["ram_used_bytes"] < m["ram_total_bytes"]
    assert 0 <= m["ram_percent"] <= 100 and m["cpu_percent"] >= 0
    assert m["disks"] and m["disks"][0]["free_bytes"] > 0


def test_memory_limit_stops_a_runaway_render(tmp_path):
    """The render watchdog kills FFmpeg before it exceeds the configured memory limit."""
    ff = get_settings().ffmpeg_path
    args = [ff, "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=25:d=20",
            "-c:v", "libx264", "-preset", "ultrafast", "-progress", "pipe:1", "-nostats", str(tmp_path / "x.mp4")]
    with pytest.raises(render.MemoryLimitExceeded) as e:
        render.run_ffmpeg(args, 20, memory_limit_bytes=60 * 1024**2)
    assert "memory limit" in str(e.value)


def test_performance_settings_round_trip(auth):
    r = auth.put(f"{API}/system/performance", json={"gpu": "off", "hw_decode": False, "memory_limit_percent": 50,
                                                     "max_threads": 4, "processing": "local_only", "proxy_height": 540,
                                                     "proxy_threshold_height": 1440, "autosave_seconds": 20})
    assert r.status_code == 200, r.text
    assert auth.get(f"{API}/system/performance").json()["memory_limit_percent"] == 50
    assert auth.put(f"{API}/system/performance", json={"memory_limit_percent": 99}).status_code == 422


@needs_ffmpeg
def test_final_render_uses_local_hardware_acceleration(auth, tmp_path):
    accel = hardware.acceleration(refresh=True)
    if accel["method"] == "software":
        pytest.skip("No working hardware encoder on this machine (software fallback is used)")
    clip = make_clip(tmp_path / "hd.mp4", seconds=2)
    pid = auth.post(f"{API}/projects", json={"name": "HW"}).json()["id"]
    m = _wait_ready(auth, upload(auth, clip, pid)["id"])
    tl = auth.post(f"{API}/projects/{pid}/timelines", json={"name": "Main"}).json()
    doc = tl["document"] if "document" in tl else tl
    doc["tracks"] = [{"kind": "video", "name": "V1", "clips": [{"media_id": m["id"], "start": 0, "in_point": 0,
                                                                "out_point": 2, "props": {"opacity": 0.95}}]}]
    r = auth.put(f"{API}/timelines/{tl['id']}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert r.status_code == 200, r.text
    job = auth.post(f"{API}/timelines/{tl['id']}/render", json={}).json()
    job = auth.get(f"{API}/renders/{job['id']}").json()
    assert job["status"] == "completed", job.get("error")
    p = job["processing"]
    assert p["hardware_encoding"] is True and p["encoder"].endswith(accel["method"]), p
    assert p["peak_memory_bytes"] > 0 and p["memory_limit_bytes"] > 0
    assert job["quality_report"]["passed"]


# --------------------------------------------------------------------------- 2. timeline
def _timeline(auth, pid):
    tl = auth.post(f"{API}/projects/{pid}/timelines", json={"name": "Main"}).json()
    return tl["id"], tl


@needs_ffmpeg
def test_multitrack_timeline_saves_reopens_and_renders(auth, tmp_path):
    """Drag-in behaviour as the editor builds it: video -> V1 + linked A1, audio file -> new A2,
    PiP on V2 with mask, adjustment layer, slow motion, ducking, solo/hidden tracks."""
    pid = auth.post(f"{API}/projects", json={"name": "Multitrack"}).json()["id"]
    a = _wait_ready(auth, upload(auth, make_clip(tmp_path / "a.mp4", seconds=4, tone=440), pid)["id"])
    b = _wait_ready(auth, upload(auth, make_clip(tmp_path / "b.mp4", size="1280x720", seconds=3, tone=660), pid)["id"])
    music = _wait_ready(auth, upload(auth, _audio_only(tmp_path / "music.wav", 5), pid)["id"])
    assert a["detected"]["audio_channels"] == 1 and a["detected"]["audio_codec"] == "aac"
    assert a["detected"]["resolution"] == "1920x1080" and a["detected"]["frame_rate"] == "25/1"
    assert music["kind"] == "audio" and music["has_waveform"]
    wf = auth.get(f"{API}/media/{music['id']}/waveform").json()
    assert wf["rate"] == 50 and 240 <= len(wf["peaks"]) <= 260 and 25 <= max(wf["peaks"]) <= 40  # lavfi sine is generated at 1/8 full scale

    tid, tl = _timeline(auth, pid)
    link = str(uuid.uuid4())
    doc = tl
    doc["tracks"] = [
        {"kind": "video", "name": "V1", "clips": [
            {"media_id": a["id"], "start": 0, "in_point": 0, "out_point": 4, "link": link},
        ]},
        {"kind": "video", "name": "V2", "clips": [  # picture-in-picture, slow motion, ellipse mask
            {"media_id": b["id"], "start": 1, "in_point": 0, "out_point": 1.5,
             "props": {"speed": 0.5, "transform": {"scale": 0.4, "x": 500, "y": -250, "fit": "fit"},
                       "mask": {"shape": "ellipse", "w": 0.9, "h": 0.9, "feather": 0.05}}},
        ]},
        {"kind": "adjustment", "name": "Look", "clips": [
            {"start": 0.5, "in_point": 0, "out_point": 2, "props": {"grade": {"saturation": -60, "contrast": 20}}},
        ]},
        {"kind": "text", "name": "T1", "clips": [
            {"start": 0, "in_point": 0, "out_point": 2, "props": {"text": "Coregrow"}},
        ]},
        {"kind": "video", "name": "V3 (hidden)", "hidden": True, "clips": [
            {"media_id": b["id"], "start": 0, "in_point": 0, "out_point": 2},
        ]},
        {"kind": "audio", "name": "A1", "role": "dialogue", "clips": [
            {"media_id": a["id"], "start": 0, "in_point": 0, "out_point": 4, "link": link,
             "props": {"gain_db": 3, "eq": {"low": -3, "mid": 2, "high": 1}, "noise_reduction": 30}},
        ]},
        {"kind": "audio", "name": "A2 Music", "role": "music", "duck": True, "duck_amount_db": 12, "group": "Music",
         "clips": [{"media_id": music["id"], "start": 0, "in_point": 0, "out_point": 5,
                    "props": {"fade_in": 0.5, "fade_out": 1}}]},
    ]
    r = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert r.status_code == 200, r.text

    # reopen: everything comes back exactly
    back = auth.get(f"{API}/timelines/{tid}").json()["document"]
    assert back["format_version"] == 2
    kinds = [t["kind"] for t in back["tracks"]]
    assert kinds == ["video", "video", "adjustment", "text", "video", "audio", "audio"]
    v2 = back["tracks"][1]["clips"][0]
    assert v2["props"]["speed"] == 0.5 and v2["props"]["mask"]["shape"] == "ellipse"
    assert back["tracks"][0]["clips"][0]["link"] == back["tracks"][5]["clips"][0]["link"]
    assert back["tracks"][4]["hidden"] is True and back["tracks"][6]["duck"] is True
    assert back["tracks"][6]["group"] == "Music"

    plan = auth.post(f"{API}/timelines/{tid}/render-plan", json={}).json()
    assert plan["ok"], plan
    assert plan["plan"]["duration_s"] == 5.0  # music runs to 5s; slow-mo clip ends at 1 + 1.5/0.5 = 4s
    assert any(c.get("speed") == 0.5 for c in plan["plan"]["clips"])
    job = auth.post(f"{API}/timelines/{tid}/render", json={}).json()
    job = auth.get(f"{API}/renders/{job['id']}").json()
    assert job["status"] == "completed", job.get("error")
    assert job["quality_report"]["passed"], job["quality_report"]


@needs_ffmpeg
def test_embedded_audio_can_be_separated_and_audio_file_gets_its_own_track(auth, tmp_path):
    """Separated audio = an independent clip (no link): it can be moved without the video."""
    pid = auth.post(f"{API}/projects", json={"name": "Separate"}).json()["id"]
    a = _wait_ready(auth, upload(auth, make_clip(tmp_path / "a.mp4", seconds=3), pid)["id"])
    tid, doc = _timeline(auth, pid)
    doc["tracks"] = [
        {"kind": "video", "name": "V1", "clips": [{"media_id": a["id"], "start": 0, "in_point": 0, "out_point": 3}]},
        {"kind": "audio", "name": "A1", "clips": [{"media_id": a["id"], "start": 1.0, "in_point": 0, "out_point": 2}]},
    ]
    r = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert r.status_code == 200, r.text
    back = r.json()["document"]
    assert back["tracks"][1]["clips"][0]["link"] is None and back["tracks"][1]["clips"][0]["start"] == 1.0


def test_media_without_audio_cannot_go_on_an_audio_track(auth, tmp_path):
    pid = auth.post(f"{API}/projects", json={"name": "NoAudio"}).json()["id"]
    p = tmp_path / "silent.mp4"
    subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                    "testsrc2=s=640x360:r=25:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(p)],
                   check=True)
    m = _wait_ready(auth, upload(auth, p, pid)["id"])
    assert m["detected"]["audio_codec"] is None
    tid, doc = _timeline(auth, pid)
    doc["tracks"] = [{"kind": "audio", "clips": [{"media_id": m["id"], "start": 0, "in_point": 0, "out_point": 2}]}]
    r = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert r.status_code == 400 and "no audio" in r.text


# --------------------------------------------------------------------------- 3. save & recovery
def test_autosave_versions_and_restore(auth):
    pid = auth.post(f"{API}/projects", json={"name": "Versions"}).json()["id"]
    tid, doc = _timeline(auth, pid)
    v = doc["timeline"]["version"]
    for i in range(3):
        doc["tracks"] = [{"kind": "text", "name": "T1", "clips": [
            {"start": 0, "in_point": 0, "out_point": 2 + i, "props": {"text": f"Take {i}"}}]}]
        r = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": v,
                                                     "reason": "autosave" if i < 2 else "manual"})
        assert r.status_code == 200, r.text
        doc = r.json()["document"]
        v = doc["timeline"]["version"]
    versions = auth.get(f"{API}/timelines/{tid}/versions").json()
    assert [x["reason"] for x in versions][:4] == ["manual", "autosave", "autosave", "create"]
    take0 = versions[2]
    r = auth.post(f"{API}/timelines/{tid}/versions/{take0['id']}/restore")
    assert r.status_code == 200
    assert r.json()["document"]["tracks"][0]["clips"][0]["props"]["text"] == "Take 0"
    assert auth.get(f"{API}/timelines/{tid}/versions").json()[0]["reason"] == "restore"
    # a stale autosave (old base version) is refused instead of overwriting newer work
    stale = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": v, "reason": "autosave"})
    assert stale.status_code == 409


def test_recent_projects_reopen_first(auth):
    a = auth.post(f"{API}/projects", json={"name": "Old"}).json()["id"]
    auth.post(f"{API}/projects", json={"name": "New"})
    auth.get(f"{API}/projects/{a}")  # reopen the older project
    assert auth.get(f"{API}/projects").json()[0]["id"] == a


@needs_ffmpeg
def test_4k_project_edits_with_proxies_and_renders_from_originals(auth, tmp_path):
    pid = auth.post(f"{API}/projects", json={"name": "4K proxy"}).json()["id"]
    m = _wait_ready(auth, upload(auth, make_clip(tmp_path / "uhd.mp4", size="3840x2160", seconds=1), pid)["id"])
    assert m["proxy_url"] and m["analysis"]["proxy"]["height"] == 720
    assert m["analysis"]["proxy"]["original"] == "3840x2160"
    proxy = Path(get_settings().storage_local_root) / m["proxy_key"]
    out = subprocess.run([get_settings().ffprobe_path, "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height", "-of", "csv=p=0", str(proxy)], capture_output=True, text=True).stdout
    assert out.strip() == "1280,720"
    tid, doc = _timeline(auth, pid)
    assert (doc["timeline"]["width"], doc["timeline"]["height"]) == (3840, 2160)  # sequence follows first video
    doc["tracks"] = [{"kind": "video", "clips": [{"media_id": m["id"], "start": 0, "in_point": 0, "out_point": 1,
                                                  "props": {"grade": {"contrast": 10}}}]}]
    doc["export"]["resolution"] = "3840x2160"
    r = auth.put(f"{API}/timelines/{tid}", json={"document": doc, "base_version": doc["timeline"]["version"]})
    assert r.status_code == 200
    job = auth.post(f"{API}/timelines/{tid}/render", json={}).json()
    job = auth.get(f"{API}/renders/{job['id']}").json()
    assert job["status"] == "completed", job.get("error")
    assert job["plan"]["native_4k"] and job["quality_report"]["passed"]


# --------------------------------------------------------------------------- 4. accounts
def test_owner_logs_in_with_registered_account(client):
    assert OWNER["email"] == "info@coregrow.co.uk"
    r = client.post(f"{API}/auth/login", json=OWNER)
    assert r.status_code == 200 and r.json()["user"]["role"] == "owner"
    assert "password_hash" not in r.json()["user"]
    sessions = client.get(f"{API}/auth/sessions").json()
    assert len(sessions) == 1 and sessions[0]["current"]


def test_logout_really_ends_the_session(client):
    client.post(f"{API}/auth/login", json=OWNER)
    token = client.cookies.get("cg_session")
    client.post(f"{API}/auth/logout")
    r = client.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401  # the old token is dead server-side, not just deleted from the browser


def test_forgot_password_sends_a_valid_reset_email(client, smtp):
    r = client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    assert r.status_code == 200
    assert len(smtp.messages) == 1
    msg = message_from_bytes(smtp.messages[0], policy=policy.default)
    assert msg["To"] == OWNER["email"] and "Reset" in msg["Subject"]
    token = _reset_link(smtp.messages[0])
    new_pw = "a-brand-new-long-passphrase"
    r = client.post(f"{API}/auth/reset-password", json={"token": token, "new_password": new_pw})
    assert r.status_code == 200, r.text
    assert client.post(f"{API}/auth/login", json=OWNER).status_code == 401
    assert client.post(f"{API}/auth/login", json={**OWNER, "password": new_pw}).status_code == 200
    # confirmation email
    assert any("password was changed" in message_from_bytes(m, policy=policy.default)["Subject"] for m in smtp.messages)
    db = SessionLocal()
    stored = db.query(AuthToken).all()
    assert all(token not in (t.token_hash or "") for t in stored)  # only the hash is stored
    db.close()


def test_reset_link_cannot_be_reused(client, smtp):
    client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    token = _reset_link(smtp.messages[0])
    assert client.post(f"{API}/auth/reset-password", json={"token": token, "new_password": "first-new-passphrase"}).status_code == 200
    r = client.post(f"{API}/auth/reset-password", json={"token": token, "new_password": "second-new-passphrase"})
    assert r.status_code == 400 and "already been used" in r.json()["detail"]


def test_reset_link_expires(client, smtp):
    client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    token = _reset_link(smtp.messages[0])
    db = SessionLocal()
    for t in db.query(AuthToken).all():
        t.expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    db.close()
    r = client.post(f"{API}/auth/reset-password", json={"token": token, "new_password": "too-late-passphrase"})
    assert r.status_code == 400 and "expired" in r.json()["detail"]


def test_new_reset_request_invalidates_older_links(client, smtp):
    client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    first, second = _reset_link(smtp.messages[0]), _reset_link(smtp.messages[1])
    assert client.post(f"{API}/auth/reset-password", json={"token": first, "new_password": "old-link-passphrase"}).status_code == 400
    assert client.post(f"{API}/auth/reset-password", json={"token": second, "new_password": "new-link-passphrase"}).status_code == 200


def test_forgot_password_does_not_reveal_accounts(client, smtp, monkeypatch):
    monkeypatch.setattr(get_settings(), "password_reset_per_hour", 50)  # isolate the per-account behaviour
    known = client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    unknown = client.post(f"{API}/auth/forgot-password", json={"email": "nobody@example.com"})
    assert known.status_code == unknown.status_code == 200
    assert known.json() == unknown.json()
    assert len(smtp.messages) == 1  # only the real account gets mail
    # repeated requests are silently capped per account (same reply, no extra mail)
    for _ in range(4):
        assert client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]}).json() == known.json()
    assert len(smtp.messages) == 3


def test_forgot_password_is_rate_limited_per_ip(client, smtp):
    codes = [client.post(f"{API}/auth/forgot-password", json={"email": f"x{i}@example.com"}).status_code for i in range(8)]
    assert 429 in codes


def test_reset_signs_out_every_session(client, smtp):
    client.post(f"{API}/auth/login", json=OWNER)
    old = client.cookies.get("cg_session")
    client.post(f"{API}/auth/forgot-password", json={"email": OWNER["email"]})
    token = _reset_link(smtp.messages[0])
    client.post(f"{API}/auth/reset-password", json={"token": token, "new_password": "after-reset-passphrase"})
    assert client.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {old}"}).status_code == 401


def test_password_change_keeps_this_session_and_ends_others(client):
    from fastapi.testclient import TestClient
    from app.main import app
    other = TestClient(app)
    other.post(f"{API}/auth/login", json=OWNER)
    client.post(f"{API}/auth/login", json=OWNER)
    r = client.post(f"{API}/auth/password", json={"current_password": OWNER["password"], "new_password": "changed-in-settings-pw"})
    assert r.status_code == 200 and r.json()["other_sessions_revoked"] == 1
    assert client.get(f"{API}/auth/me").status_code == 200
    assert other.get(f"{API}/auth/me").status_code == 401


def test_email_verification(client, smtp):
    client.post(f"{API}/auth/login", json=OWNER)
    assert client.get(f"{API}/auth/me").json()["email_verified"] is False
    assert client.post(f"{API}/auth/verify-email/send").status_code == 200
    msg = message_from_bytes(smtp.messages[-1], policy=policy.default)
    token = re.search(r"verify-email#token=([\w-]+)", msg.get_body(preferencelist=("plain",)).get_content()).group(1)
    assert client.post(f"{API}/auth/verify-email", json={"token": token}).status_code == 200
    assert client.get(f"{API}/auth/me").json()["email_verified"] is True
    assert client.post(f"{API}/auth/verify-email", json={"token": token}).status_code == 400


def test_email_status_reports_real_delivery(client, smtp):
    client.post(f"{API}/auth/login", json=OWNER)
    assert client.get(f"{API}/system/email").json()["verified_working"] is False
    assert client.post(f"{API}/system/email/test").status_code == 200
    st = client.get(f"{API}/system/email").json()
    assert st["verified_working"] is True and st["last_delivery"]["purpose"] == "test"


def test_email_failure_is_reported_not_assumed(client, monkeypatch):
    s = get_settings()
    monkeypatch.setattr(s, "email_backend", "smtp")
    monkeypatch.setattr(s, "smtp_host", "127.0.0.1")
    monkeypatch.setattr(s, "smtp_port", 9)  # nothing listens here
    monkeypatch.setattr(s, "smtp_security", "none")
    monkeypatch.setattr(s, "smtp_timeout", 3)
    client.post(f"{API}/auth/login", json=OWNER)
    r = client.post(f"{API}/system/email/test")
    assert r.status_code == 502
    assert client.get(f"{API}/system/email").json()["verified_working"] is False


@needs_ffmpeg
def test_ducking_lowers_music_under_dialogue(tmp_path):
    """Music on a ducked track drops while the dialogue track has signal, then recovers."""
    from app.services.cgproj import CgProj
    ff = get_settings().ffmpeg_path
    run = lambda *a: subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
    run("-f", "lavfi", "-i", "sine=f=1000:r=48000", "-t", "2", str(tmp_path / "voice.wav"))
    run("-f", "lavfi", "-i", "sine=f=200:r=48000", "-t", "4", str(tmp_path / "music.wav"))
    doc = CgProj(**{"timeline": {"width": 640, "height": 360, "fps": "25/1"},
                    "media": {"v": {"kind": "audio", "duration_s": 2}, "m": {"kind": "audio", "duration_s": 4}},
                    "tracks": [{"kind": "audio", "role": "dialogue", "clips": [{"media_id": "v", "start": 0, "in_point": 0, "out_point": 2}]},
                               {"kind": "audio", "duck": True, "duck_amount_db": 12,
                                "clips": [{"media_id": "m", "start": 0, "in_point": 0, "out_point": 4}]}]})
    plan = render.plan_export(doc)
    out = tmp_path / "duck.mp4"
    args = render.build_command(doc, {"v": str(tmp_path / "voice.wav"), "m": str(tmp_path / "music.wav")}, plan,
                                str(out), str(tmp_path / "w"), encoder="libx264")
    render.run_ffmpeg(args, plan["duration_s"])

    def music_level(start):
        r = subprocess.run([ff, "-hide_banner", "-ss", str(start), "-t", "0.8", "-i", str(out), "-af",
                            "bandpass=f=200:width_type=q:w=8,astats", "-f", "null", "-"], capture_output=True, text=True)
        return float(re.findall(r"RMS level dB: (-?[\d.]+)", r.stderr)[-1])
    under, after = music_level(0.8), music_level(3.0)
    assert after - under >= 6, (under, after)


# --------------------------------------------------------------------------- desktop app first run
def test_desktop_first_run_setup_is_locked_down(client, monkeypatch):
    """Owner setup only works in the desktop app, from this computer, while no account exists — once."""
    from app.api import auth as auth_api
    from app.config import get_settings
    from app.db import SessionLocal
    from app.models import AuditLog, AuthSession, Profile, User
    s = get_settings()
    body = {"email": "info@coregrow.co.uk", "password": "a-long-enough-password"}

    monkeypatch.setattr(s, "desktop_mode", True)
    monkeypatch.setattr(auth_api, "_ip", lambda request: "127.0.0.1")
    # an account already exists (fixture owner): no setup
    assert client.get("/api/v1/auth/setup-status").json() == {"needs_setup": False}
    assert client.post("/api/v1/auth/setup-owner", json=body).status_code == 403

    db = SessionLocal()
    for model in (AuditLog, AuthSession, Profile, User):
        db.query(model).delete()
    db.commit()
    db.close()

    monkeypatch.setattr(s, "desktop_mode", False)      # the server / web deployment never allows it
    assert client.get("/api/v1/auth/setup-status").json() == {"needs_setup": False}
    assert client.post("/api/v1/auth/setup-owner", json=body).status_code == 403

    monkeypatch.setattr(s, "desktop_mode", True)
    monkeypatch.setattr(auth_api, "_ip", lambda request: "203.0.113.9")   # not this computer
    assert client.post("/api/v1/auth/setup-owner", json=body).status_code == 403

    monkeypatch.setattr(auth_api, "_ip", lambda request: "127.0.0.1")
    assert client.post("/api/v1/auth/setup-owner", json={**body, "password": "short"}).status_code == 422
    r = client.post("/api/v1/auth/setup-owner", json=body)
    assert r.status_code == 201 and r.json()["user"]["role"] == "owner"
    assert client.get("/api/v1/auth/me").json()["user"]["email"] == "info@coregrow.co.uk"   # signed in
    assert client.post("/api/v1/auth/setup-owner", json={**body, "email": "x@example.com"}).status_code == 403
    assert client.get("/api/v1/auth/setup-status").json() == {"needs_setup": False}
