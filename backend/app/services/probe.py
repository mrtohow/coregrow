"""ffprobe wrapper plus Sony camera metadata extraction.

Sony A7-series XAVC S / XAVC HS files embed a `NonRealTimeMeta` XML document inside the
MP4 container (the same document is written as the `C0001M01.XML` sidecar). It records
the camera model and the picture profile actually used (CaptureGammaEquation and
CaptureColorPrimaries), which is how S-Log3 is identified without guessing.
"""
import json
import re
import subprocess
from fractions import Fraction
from typing import Any, Dict, Optional, Tuple
from xml.etree import ElementTree

from app.config import get_settings


class ProbeError(RuntimeError):
    pass


def run_ffprobe(path: str) -> Dict[str, Any]:
    cmd = [get_settings().ffprobe_path, "-v", "error", "-print_format", "json",
           "-show_format", "-show_streams", path]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=True)
    except FileNotFoundError as exc:
        raise ProbeError("ffprobe is not installed or FFPROBE_PATH is wrong") from exc
    except subprocess.CalledProcessError as exc:
        raise ProbeError(f"File could not be read as media: {exc.stderr.strip()[:300]}") from exc
    return json.loads(out.stdout)


def _bit_depth_and_chroma(pix_fmt: str) -> Tuple[Optional[int], Optional[str]]:
    if not pix_fmt:
        return None, None
    depth = 8
    m = re.search(r"p(\d{2})(le|be)?$", pix_fmt)
    if m:
        depth = int(m.group(1))
    chroma = None
    for c in ("444", "422", "420", "411"):
        if c in pix_fmt:
            chroma = c
    return depth, chroma


def _rational(s: Optional[str]) -> Optional[str]:
    if not s or s in ("0/0", "0/1"):
        return None
    return s


def fps_float(fps: Optional[str]) -> Optional[float]:
    if not fps:
        return None
    return float(Fraction(fps))


def extract_sony_xml(path: str, scan_bytes: int = 8 * 1024 * 1024) -> Optional[str]:
    """Find the embedded NonRealTimeMeta XML in the head or tail of the file."""
    with open(path, "rb") as fh:
        fh.seek(0, 2)
        size = fh.tell()
        chunks = []
        fh.seek(0)
        chunks.append(fh.read(min(scan_bytes, size)))
        if size > scan_bytes:
            fh.seek(max(size - scan_bytes, 0))
            chunks.append(fh.read())
    for data in chunks:
        start = data.find(b"<NonRealTimeMeta")
        if start == -1:
            continue
        end = data.find(b"</NonRealTimeMeta>", start)
        if end == -1:
            continue
        head = data.rfind(b"<?xml", max(0, start - 200), start)
        return data[head if head != -1 else start:end + len("</NonRealTimeMeta>")].decode("utf-8", "replace")
    return None


def parse_sony_xml(xml_text: str) -> Dict[str, Any]:
    """Parse a Sony NonRealTimeMeta document (embedded or sidecar)."""
    xml_text = re.sub(r'\sxmlns(:\w+)?="[^"]+"', "", xml_text, count=0)  # drop namespaces
    root = ElementTree.fromstring(xml_text)
    info: Dict[str, Any] = {}
    dev = root.find(".//Device")
    if dev is not None:
        info["manufacturer"] = dev.get("manufacturer")
        info["model"] = dev.get("modelName")
        info["serial"] = dev.get("serialNo")
    for item in root.iter("Item"):
        name, value = item.get("name"), item.get("value")
        if name in ("CaptureGammaEquation", "CaptureColorPrimaries", "CodingEquations", "CaptureFps",
                    "LensZoomActualFocalLength", "ISOSensitivity", "ExposureIndexOfPhotoMeter", "WhiteBalance"):
            info[name] = value
    vf = root.find(".//VideoFrame")
    if vf is not None:
        info["capture_fps"] = vf.get("captureFps")
        info["format_fps"] = vf.get("formatFps")
    lens = root.find(".//Lens")
    if lens is not None:
        info["lens"] = lens.get("modelName")
    return info


def profile_from_sony(meta: Dict[str, Any]) -> Optional[str]:
    gamma = (meta.get("CaptureGammaEquation") or "").lower()
    prim = (meta.get("CaptureColorPrimaries") or "").lower().replace("-", "").replace(".", "")
    if "slog3" in gamma.replace("-", ""):
        if "cine" in prim or "cine" in gamma:
            return "slog3_sgamut3cine"
        if "sgamut3" in prim:
            return "slog3_sgamut3"
        return None  # S-Log3 but gamut not recorded: ask the owner
    if gamma.startswith("rec709") or gamma in ("709", "bt709"):
        return "rec709"
    if "hlg" in gamma or "arib" in gamma:
        return "hlg"
    return None


def summarise(path: str, sidecar_xml: Optional[str] = None) -> Dict[str, Any]:
    raw = run_ffprobe(path)
    streams = raw.get("streams", [])
    fmt = raw.get("format", {})
    v = next((s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)

    out: Dict[str, Any] = {"probe": {"format": {k: fmt.get(k) for k in ("format_name", "duration", "bit_rate", "size")},
                                     "streams": [{k: s.get(k) for k in ("index", "codec_type", "codec_name", "profile", "width", "height",
                                                                         "pix_fmt", "r_frame_rate", "avg_frame_rate", "color_transfer",
                                                                         "color_primaries", "color_space", "color_range", "bit_rate",
                                                                         "sample_rate", "channels", "channel_layout", "bits_per_raw_sample")} for s in streams]}}
    tc = (fmt.get("tags") or {}).get("timecode") or next(((s.get("tags") or {}).get("timecode") for s in streams
                                                          if (s.get("tags") or {}).get("timecode")), None)
    if tc:
        out["probe"]["timecode"] = tc  # camera start timecode: EDL source times are relative to it
    duration = float(fmt.get("duration") or (v or a or {}).get("duration") or 0) or None
    out["duration_s"] = duration

    if v:
        w, h = int(v.get("width") or 0), int(v.get("height") or 0)
        rot = 0
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rot = abs(int(sd["rotation"]))
        if rot in (90, 270):
            w, h = h, w
        depth, chroma = _bit_depth_and_chroma(v.get("pix_fmt", ""))
        if v.get("bits_per_raw_sample"):
            depth = int(v["bits_per_raw_sample"])
        out.update(width=w, height=h, video_codec=v.get("codec_name"), bit_depth=depth, chroma=chroma,
                   fps=_rational(v.get("r_frame_rate")) or _rational(v.get("avg_frame_rate")))
        out["kind"] = "video" if duration and duration > 0.2 and v.get("codec_name") not in ("png", "mjpeg", "webp") else "image"
    else:
        out["kind"] = "audio" if a else "other"

    if a:
        out["audio"] = {"codec": a.get("codec_name"), "sample_rate": int(a.get("sample_rate") or 0),
                        "channels": a.get("channels"), "channel_layout": a.get("channel_layout"),
                        "bit_rate": a.get("bit_rate"),
                        "streams": sum(1 for s in streams if s.get("codec_type") == "audio")}

    # ---- colour profile identification (never guessed)
    camera: Dict[str, Any] = {}
    profile, source = "unknown", "none"
    xml = sidecar_xml or (extract_sony_xml(path) if out["kind"] == "video" else None)
    if xml:
        try:
            camera = parse_sony_xml(xml)
            p = profile_from_sony(camera)
            if p:
                profile, source = p, ("sidecar" if sidecar_xml else "metadata")
        except ElementTree.ParseError:
            camera = {"warning": "Sony metadata present but unreadable"}
    if profile == "unknown" and v:
        trc = (v.get("color_transfer") or "").lower()
        if trc == "bt709" and (v.get("color_primaries") or "").lower() == "bt709":
            # Container/VUI tags are weak evidence: log footage is often still tagged bt709.
            # Recorded as "container" so the UI shows lower confidence, and footage analysis
            # can raise a "looks like log" warning that asks the owner to confirm.
            if not camera:
                profile, source = "rec709", "container"
        elif trc in ("arib-std-b67",):
            profile, source = "hlg", "metadata"
    out["camera"] = camera
    out["color_profile"] = profile
    out["color_profile_source"] = source
    return out
