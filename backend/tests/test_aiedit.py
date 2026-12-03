"""AI editor: pauses, transcripts, word captions, beats, subject tracking, highlights (OpenAI calls are stubbed)."""
import os
import subprocess

from app.agents import llm
from app.services import speech
from app.services.cgproj import CgProj, ClipDoc, ClipProps, TimelineDoc, TrackDoc
from tests.conftest import needs_ffmpeg, upload

API = "/api/v1"


def talk_clip(path, seconds=12.0):
    """Video whose sound has a tone, then 1.5 s of silence (1.0-2.5 s), then tone again."""
    subprocess.run([os.environ["FFMPEG_PATH"], "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", f"testsrc2=s=320x180:r=25:d={seconds}",
                    "-f", "lavfi", "-i", f"aevalsrc='if(between(t,1,2.5),0,0.5*sin(2*PI*440*t))':s=48000:d={seconds}",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path)], check=True)
    return path


FAKE_WORDS = [{"w": w, "s": 0.1 + i * 0.3, "e": 0.1 + i * 0.3 + 0.25} for i, w in enumerate(
    "Hello um everyone. This is the best tip you will hear today. Uh you should always start with the hook. "
    "Then you keep it short. Finally you end with a question so people comment. That is it really.".split())]


def fake_transcribe(path, language=None):
    return {"language": "en", "words": [dict(w) for w in FAKE_WORDS], "segments": []}


def test_filler_and_caption_grouping():
    assert speech.is_filler("Um,") and speech.is_filler("uh") and not speech.is_filler("umbrella")
    caps = speech.words_to_captions(FAKE_WORDS[:12], max_words=3)
    assert all("um" not in c.text.lower().split() for c in caps)
    assert caps[0].text == "Hello everyone."  # breaks at the full stop
    assert all(len(c.words) <= 3 for c in caps)
    assert all(a.end <= b.start + 1e-9 for a, b in zip(caps, caps[1:]))
    # words map onto the timeline through each clip's in point and speed
    doc = CgProj(timeline=TimelineDoc(), media={"m": {"kind": "video"}}, tracks=[
        TrackDoc(kind="video", clips=[ClipDoc(media_id="m", start=10, in_point=1.0, out_point=3.0, props=ClipProps(speed=2))])])
    ws = speech.timeline_words(doc, {"m": {"words": FAKE_WORDS}})
    assert ws and abs(ws[0]["s"] - (10 + (FAKE_WORDS[3]["s"] - 1.0) / 2)) < 1e-6
    assert all(10 <= w["s"] <= 11 for w in ws)


def test_cut_range_moves_the_moment_to_zero():
    doc = CgProj(timeline=TimelineDoc(), media={"m": {"kind": "video"}}, tracks=[
        TrackDoc(kind="video", clips=[ClipDoc(media_id="m", start=0, out_point=5), ClipDoc(media_id="m", start=5, in_point=5, out_point=10)])])
    new = speech.cut_range(doc, 3, 7)
    clips = sorted(new.tracks[0].clips, key=lambda c: c.start)
    assert [(c.start, c.in_point, c.out_point) for c in clips] == [(0, 3, 5), (2, 5, 7)]
    assert {c.id for c in clips}.isdisjoint({c.id for c in doc.tracks[0].clips})


@needs_ffmpeg
def test_pauses_transcripts_beats_tracking_and_highlights(auth, tmp_path, monkeypatch):
    p = auth.post(f"{API}/projects", json={"name": "Talk"}).json()
    clip = upload(auth, talk_clip(tmp_path / "talk.mp4"), p["id"])
    mid = clip["id"]

    # pauses: found locally, cached
    r = auth.get(f"{API}/media/{mid}/silences?threshold_db=-35&min_s=0.5")
    assert r.status_code == 200, r.text
    sil = r.json()["silences"]
    assert len(sil) == 1 and abs(sil[0][0] - 1.0) < 0.15 and abs(sil[0][1] - 2.5) < 0.15

    # transcript needs a key; with whisper stubbed it is made and cached
    assert auth.get(f"{API}/media/{mid}/transcript").status_code == 404
    assert auth.post(f"{API}/media/{mid}/transcript", json={}).status_code == 400  # no OpenAI key in tests
    calls = []
    monkeypatch.setattr(llm, "transcribe_words", lambda path, language=None: calls.append(path) or fake_transcribe(path))
    r = auth.post(f"{API}/media/{mid}/transcript", json={})
    assert r.status_code == 200, r.text
    assert r.json()["words"][1]["w"] == "um"
    auth.post(f"{API}/media/{mid}/transcript", json={})
    assert len(calls) == 1  # cached the second time
    assert auth.get(f"{API}/media/{mid}/transcript").json()["language"] == "en"

    # beats run locally (a steady tone has no beat, but the call works and is cached)
    b = auth.get(f"{API}/media/{mid}/beats")
    assert b.status_code == 200 and "beats" in b.json()

    # subject tracking: the vision call is stubbed to say "face slightly right of centre"
    def fake_vision(system, user, schema, name="result", web_search=False, images=None):
        if name == "subject_track":
            return {"data": {"frames": [{"i": i, "found": True, "x": 0.6, "y": 0.4} for i in range(len(images))]}, "tokens": 0, "sources": []}
        assert name == "highlights"
        return {"data": {"moments": [
            {"title": "Start with the hook", "start": 4.0, "end": 8.5, "hook": "This is the best tip", "why": "clear", "score": 9},
            {"title": "Overlapping", "start": 5.0, "end": 9.0, "hook": "x", "why": "x", "score": 3}]}, "tokens": 0, "sources": []}
    monkeypatch.setattr(llm, "complete_json", fake_vision)
    tr = auth.post(f"{API}/media/{mid}/subject-track")
    assert tr.status_code == 200, tr.text
    pts = tr.json()["points"]
    assert len(pts) >= 10 and all(pt["x"] == 0.6 for pt in pts)

    # highlights: one non-overlapping moment becomes its own vertical timeline with word captions
    tl = auth.post(f"{API}/projects/{p['id']}/timelines", json={"name": "Edit"}).json()
    doc = auth.get(f"{API}/timelines/{tl['id']}").json()["document"]
    doc["tracks"] = [{"kind": "video", "clips": [{"media_id": mid, "start": 0, "in_point": 0, "out_point": 12, "link": "L"}]},
                     {"kind": "audio", "clips": [{"media_id": mid, "start": 0, "in_point": 0, "out_point": 12, "link": "L"}]}]
    assert auth.put(f"{API}/timelines/{tl['id']}", json={"document": doc, "base_version": doc["timeline"]["version"]}).status_code == 200
    r = auth.post(f"{API}/timelines/{tl['id']}/highlights", json={"count": 2, "min_s": 5, "max_s": 30})
    assert r.status_code == 200, r.text
    hs = r.json()["highlights"]
    assert len(hs) == 1 and hs[0]["title"] == "Start with the hook"
    new = auth.get(f"{API}/timelines/{hs[0]['timeline_id']}").json()["document"]
    assert new["timeline"]["height"] > new["timeline"]["width"]  # vertical
    v = new["tracks"][0]["clips"][0] if new["tracks"][0]["kind"] == "video" else new["tracks"][1]["clips"][0]
    assert v["start"] == 0 and abs(v["in_point"] - hs[0]["start"]) < 1e-6
    assert new["captions"] and new["captions"][0]["words"] and new["caption_style"]["preset"] == "highlight"
    assert new["export"]["burn_captions"] is True
