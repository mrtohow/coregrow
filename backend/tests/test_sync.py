"""Synchronize (Premiere-style): offsets between recordings of the same moment, by sound and by timecode."""
import os
import subprocess

from tests.conftest import needs_ffmpeg, upload

API = "/api/v1"


def ff(*args):
    subprocess.run([os.environ["FFMPEG_PATH"], "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


@needs_ffmpeg
def test_sync_by_audio_finds_the_offset_between_two_recordings(auth, tmp_path):
    # the "camera" hears the whole scene; the "recorder" starts 2.5 s later, quieter, with its own hiss
    cam, rec = tmp_path / "camera.wav", tmp_path / "recorder.wav"
    ff("-f", "lavfi", "-i", "anoisesrc=d=12:c=pink:seed=7:a=0.5", "-ar", "48000", str(cam))
    ff("-i", str(cam), "-f", "lavfi", "-i", "anoisesrc=d=12:c=white:seed=99:a=0.05",
       "-filter_complex", "[0:a]atrim=start=2.5,asetpts=PTS-STARTPTS,volume=0.3[s];[s][1:a]amix=inputs=2:duration=first[o]",
       "-map", "[o]", "-ar", "44100", str(rec))
    silent = tmp_path / "silent.wav"
    ff("-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "3", str(silent))
    a, b, s = upload(auth, cam), upload(auth, rec), upload(auth, silent)
    r = auth.post(f"{API}/media/sync", json={"reference": a["id"], "others": [b["id"], s["id"]]})
    assert r.status_code == 200, r.text
    got = r.json()["offsets"]
    # the moment at second s of the recorder is at second s + 2.5 of the camera
    assert abs(got[b["id"]]["offset"] - 2.5) < 0.002, got
    assert got[b["id"]]["confidence"] > 0.5
    assert "silent" in got[s["id"]]["error"]
    # the other way round: negative
    back = auth.post(f"{API}/media/sync", json={"reference": b["id"], "others": [a["id"]]}).json()["offsets"]
    assert abs(back[a["id"]]["offset"] + 2.5) < 0.002


@needs_ffmpeg
def test_sync_by_timecode(auth, tmp_path):
    def clip(name, tc):
        p = tmp_path / name
        ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=25", "-t", "1", "-c:v", "libx264", "-preset", "ultrafast",
           "-pix_fmt", "yuv420p", "-timecode", tc, str(p))
        return upload(auth, p)
    a, b = clip("A001.mp4", "01:00:00:00"), clip("B001.mp4", "01:00:02:12")
    r = auth.post(f"{API}/media/sync", json={"reference": a["id"], "others": [b["id"]], "method": "timecode"})
    assert r.status_code == 200, r.text
    assert abs(r.json()["offsets"][b["id"]]["offset"] - 2.48) < 1e-6  # 2 s 12 frames at 25 fps
    # media list tells the app the timecode and whether the original can play without a proxy
    m = auth.get(f"{API}/media/{a['id']}").json()
    assert m["timecode"] == "01:00:00:00" and m["original_playable"] is True and m["original_url"]
