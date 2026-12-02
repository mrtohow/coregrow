"""Premiere Pro / DaVinci Resolve / Final Cut timeline exchange."""
import xml.etree.ElementTree as ET

import pytest

from app.services import interchange as ix
from tests.conftest import make_clip, needs_ffmpeg, upload

API = "/api/v1"

# What Premiere Pro writes with File > Export > Final Cut Pro XML (trimmed): 25 fps, a cross dissolve
# between two shots (clip edges -1 under the transition), linked picture + sound, audio level, one offline file.
PREMIERE_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4"><sequence id="sequence-1"><name>Launch cut</name>
<rate><timebase>25</timebase><ntsc>FALSE</ntsc></rate>
<media><video><format><samplecharacteristics><width>1920</width><height>1080</height></samplecharacteristics></format>
<track>
 <clipitem id="clipitem-1"><name>A.mp4</name><enabled>TRUE</enabled><start>0</start><end>-1</end><in>0</in><out>60</out>
  <file id="file-1"><name>A.mp4</name><pathurl>file:///Volumes/SSD/Shoot/A.mp4</pathurl></file>
  <link><linkclipref>clipitem-1</linkclipref></link><link><linkclipref>clipitem-3</linkclipref></link></clipitem>
 <transitionitem><start>40</start><end>60</end><alignment>center</alignment><effect><name>Cross Dissolve</name></effect></transitionitem>
 <clipitem id="clipitem-2"><name>B.mp4</name><enabled>TRUE</enabled><start>-1</start><end>100</end><in>5</in><out>65</out>
  <file id="file-2"><name>B.mp4</name><pathurl>file:///Volumes/SSD/Shoot/B.mp4</pathurl></file></clipitem>
 <clipitem id="clipitem-9"><name>Offline.mov</name><enabled>TRUE</enabled><start>100</start><end>125</end><in>0</in><out>25</out>
  <file id="file-9"><name>Offline.mov</name></file></clipitem>
</track></video>
<audio><track>
 <clipitem id="clipitem-3"><name>A.mp4</name><enabled>TRUE</enabled><start>0</start><end>40</end><in>0</in><out>40</out>
  <file id="file-1"/>
  <filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><parameter><parameterid>level</parameterid><value>0.5</value></parameter></effect></filter>
  <link><linkclipref>clipitem-1</linkclipref></link><link><linkclipref>clipitem-3</linkclipref></link></clipitem>
</track></audio></media></sequence></xmeml>"""

# DaVinci Resolve FCPXML (trimmed): 24000/1001, two spine clips, a connected clip above.
RESOLVE_FCPXML = b"""<?xml version="1.0" encoding="UTF-8"?>
<fcpxml version="1.9"><resources>
 <format id="r0" frameDuration="1001/24000s" width="3840" height="2160"/>
 <asset id="r1" name="A" hasAudio="1" hasVideo="1"><media-rep kind="original-media" src="file:///Users/me/Footage/A.mp4"/></asset>
 <asset id="r2" name="B" hasAudio="0" hasVideo="1" src="file:///Users/me/Footage/B.mp4"/>
</resources><library><event><project name="Resolve edit"><sequence format="r0"><spine>
 <asset-clip ref="r1" offset="0s" start="0s" duration="48048/24000s" name="A">
  <asset-clip ref="r2" lane="1" offset="24024/24000s" start="0s" duration="24024/24000s" name="B overlay"/>
 </asset-clip>
 <asset-clip ref="r2" offset="48048/24000s" start="12012/24000s" duration="24024/24000s" name="B"/>
</spine></sequence></project></event></library></fcpxml>"""

EDL = """TITLE: Board cut
FCM: NON-DROP FRAME

001  A        AA/V  C        00:00:00:00 00:00:02:00 01:00:00:00 01:00:02:00
* FROM CLIP NAME: A.mp4

002  A        V     C        00:00:02:00 00:00:02:00 01:00:02:00 01:00:02:00
002  B        V     D    010 00:00:01:00 00:00:03:00 01:00:02:00 01:00:04:00
* FROM CLIP NAME: B.mp4
"""

MEDIA = {"a.mp4": {"id": "m-a", "duration_s": 10}, "a": {"id": "m-a", "duration_s": 10},
         "b.mp4": {"id": "m-b", "duration_s": 10}, "b": {"id": "m-b", "duration_s": 10}}


def _clips(doc, kind):
    return [c for t in doc.tracks if t.kind == kind for c in sorted(t.clips, key=lambda c: c.start)]


def test_premiere_xml_dissolve_link_levels_and_missing_media():
    tl = ix.parse("Launch cut.xml", PREMIERE_XML)
    doc, rep = ix.to_document(tl, MEDIA)
    assert rep["format"] == "xmeml" and doc.timeline.name == "Launch cut" and doc.timeline.fps == "25/1"
    assert rep["missing"] == [{"file": "Offline.mov", "clips": 1}]
    a, b = _clips(doc, "video")
    # A runs 0..60 frames (under the dissolve), B starts at the dissolve start (40), 20-frame crossfade
    assert (a.start, a.in_point, round(a.out_point, 3)) == (0, 0, 2.4)
    assert (b.start, b.in_point, b.end) == (1.6, 0.2, 4.0)
    tr = doc.tracks[0].transitions[0]
    assert (tr.from_clip, tr.to_clip, tr.type, tr.duration) == (a.id, b.id, "crossfade", 0.8)
    (snd,) = _clips(doc, "audio")
    assert snd.link == a.link and a.link and snd.props.volume == 0.5 and b.link is None


def test_resolve_fcpxml_ntsc_rate_connected_clip_and_embedded_audio():
    tl = ix.parse("edit.fcpxml", RESOLVE_FCPXML)
    doc, rep = ix.to_document(tl, MEDIA)
    assert doc.timeline.fps == "24000/1001" and (doc.timeline.width, doc.timeline.height) == (3840, 2160)
    v = [t for t in doc.tracks if t.kind == "video"]
    assert [len(t.clips) for t in v] == [2, 1]  # storyline + connected clip on V2
    base = sorted(v[0].clips, key=lambda c: c.start)
    assert round(base[1].start, 3) == 2.002 and round(base[1].in_point, 4) == 0.5005
    assert round(v[1].clips[0].start, 3) == 1.001
    (snd,) = _clips(doc, "audio")
    assert snd.link == base[0].link  # A has audio: linked sound comes along


def test_edl_with_dissolve_and_linked_audio():
    tl = ix.parse("board.edl", EDL.encode(), fps_hint="25/1", tc_offsets={})
    doc, rep = ix.to_document(tl, MEDIA)
    a, b = _clips(doc, "video")
    assert (a.start, a.in_point, a.out_point) == (0, 0, 2.4)  # runs on 10 frames under the dissolve
    assert (b.start, b.in_point, b.end) == (2.0, 1.0, 4.0)
    assert doc.tracks[0].transitions[0].duration == 0.4
    assert [c.link for c in _clips(doc, "audio")] == [a.link]


def test_closed_project_files_get_clear_instructions():
    with pytest.raises(ix.InterchangeError, match="Final Cut Pro XML"):
        ix.parse("My film.prproj", b"\x1f\x8b...")
    with pytest.raises(ix.InterchangeError, match="FCP 7 XML"):
        ix.parse("Grade.drp", b"PK...")
    with pytest.raises(ix.InterchangeError, match="entities"):
        ix.parse("x.xml", b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><xmeml>&a;</xmeml>')


def test_export_xml_and_edl_round_trip():
    doc, _ = ix.to_document(ix.parse("Launch cut.xml", PREMIERE_XML), MEDIA)
    media = {"m-a": {"filename": "A.mp4", "path": "/data/originals/A.mp4", "duration_s": 10, "width": 1920, "height": 1080},
             "m-b": {"filename": "B.mp4", "path": "C:\\Media\\B clip.mp4", "duration_s": 10, "width": 1920, "height": 1080}}
    xml = ix.to_xmeml(doc, media)
    root = ET.fromstring(xml)
    assert root.find(".//pathurl").text == "file:///data/originals/A.mp4"
    assert "file:///C:/Media/B%20clip.mp4" in [p.text for p in root.iter("pathurl")]
    back, rep = ix.to_document(ix.parse("again.xml", xml), {"a.mp4": {"id": "m-a"}, "b.mp4": {"id": "m-b"}})
    sig = lambda d: [(c.media_id, round(c.start, 3), round(c.in_point, 3), round(c.out_point, 3), t.kind) for t in d.tracks for c in sorted(t.clips, key=lambda c: c.start)]
    assert sig(back) == sig(doc) and not rep["missing"]
    assert back.tracks[0].transitions[0].duration == 0.8
    edl = ix.to_edl(doc, media)
    assert "002  B        V     D    020" in edl and "* FROM CLIP NAME: B.mp4" in edl
    again, _ = ix.to_document(ix.parse("x.edl", edl.encode(), "25/1", {}), MEDIA)
    assert [(round(c.start, 3), round(c.end, 3)) for c in _clips(again, "video")] == [(0, 2.4), (1.6, 4.0)]


@needs_ffmpeg
def test_import_and_export_api(auth, tmp_path):
    p = auth.post(f"{API}/projects", json={"name": "From Premiere"}).json()
    upload(auth, make_clip(tmp_path / "A.mp4", seconds=4), p["id"])
    upload(auth, make_clip(tmp_path / "B.mp4", seconds=4, tone=660), p["id"])
    r = auth.post(f"{API}/projects/{p['id']}/import-timeline", files={"file": ("Launch cut.xml", PREMIERE_XML, "application/xml")})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["clips"] == 3 and body["missing"] == [{"file": "Offline.mov", "clips": 1}]
    doc = auth.get(f"{API}/timelines/{body['id']}").json()["document"]
    assert doc["timeline"]["name"] == "Launch cut" and len(doc["tracks"][0]["transitions"]) == 1
    x = auth.get(f"{API}/timelines/{body['id']}/export?format=xml")
    assert x.status_code == 200 and x.headers["content-disposition"].endswith('.xml"') and b"<xmeml" in x.content
    e = auth.get(f"{API}/timelines/{body['id']}/export?format=edl")
    assert e.status_code == 200 and "FROM CLIP NAME: A.mp4" in e.text
    bad = auth.post(f"{API}/projects/{p['id']}/import-timeline", files={"file": ("Film.prproj", b"\x1f\x8b", "application/octet-stream")})
    assert bad.status_code == 400 and "Final Cut Pro XML" in bad.json()["detail"]
    none = auth.post(f"{API}/projects/{p['id']}/import-timeline",
                     files={"file": ("x.xml", PREMIERE_XML.replace(b"A.mp4", b"Q.mp4").replace(b"B.mp4", b"R.mp4"), "application/xml")})
    assert none.status_code == 400 and "Upload these files" in none.json()["detail"]
