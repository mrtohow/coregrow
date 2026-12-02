"""Technical footage analysis and professional feedback.

Measured with FFmpeg (no guessing): luma/chroma statistics (signalstats), sharpness
(blurdetect), scene cuts and frame-to-frame motion (scdet), black and frozen frames,
and audio loudness / peaks / noise floor (ebur128 + astats).

Measurements are turned into feedback of the form *what is wrong / why it matters / how
to fix it*, with thresholds that depend on the clip's colour profile: S-Log3 places 18%
grey at ~41% (code 420/1023), so "dark" and "bright" mean different things in log and in
Rec.709. Aesthetic judgements (composition, framing, skin tones) need a vision model and
are added by the Video Producer agent when OpenAI is configured.
"""
import math
import re
import statistics
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.config import get_settings
from app.services.ffesc import filter_path

SAMPLE_FPS = 4


def _run(cmd: List[str], timeout: int = 3600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def measure_video(path: str, bit_depth: int = 8) -> Dict[str, Any]:
    s = get_settings()
    with tempfile.TemporaryDirectory() as td:
        meta = Path(td) / "meta.txt"
        vf = (f"fps={SAMPLE_FPS},scale=960:-2:flags=area,signalstats,"
              f"blurdetect=block_width=32:block_height=32:planes=1,scdet=threshold=14,"
              f"metadata=mode=print:file='{filter_path(meta)}'")
        cmd = [s.ffmpeg_path, "-hide_banner", "-nostats", "-i", path, "-map", "0:v:0", "-vf", vf,
               "-an", "-f", "null", "-"]
        res = _run(cmd)
        if res.returncode != 0:
            raise RuntimeError(f"Video analysis failed: {res.stderr.strip()[-400:]}")
        frames: List[Dict[str, float]] = []
        cur: Dict[str, float] = {}
        for line in meta.read_text().splitlines():
            if line.startswith("frame:"):
                if cur:
                    frames.append(cur)
                m = re.search(r"pts_time:([\d.]+)", line)
                cur = {"t": float(m.group(1)) if m else 0.0}
            elif "=" in line:
                k, v = line.split("=", 1)
                try:
                    cur[k.replace("lavfi.", "")] = float(v)
                except ValueError:
                    pass
        if cur:
            frames.append(cur)

    # signalstats reports 8-bit codes here (scale filter output). Camera files are limited
    # range, so convert to IRE: 16 -> 0%, 235 -> 100% (super-whites read above 1.0).
    def ire(v: float) -> float:
        return (v - 16.0) / 219.0

    out_frames = []
    for f in frames:
        out_frames.append({
            "t": round(f["t"], 3),
            "y": ire(f.get("signalstats.YAVG", 16)),
            "ymin": ire(f.get("signalstats.YMIN", 16)),
            "ymax": ire(f.get("signalstats.YMAX", 16)),
            "ylow": ire(f.get("signalstats.YLOW", 16)),
            "yhigh": ire(f.get("signalstats.YHIGH", 16)),
            "u": f.get("signalstats.UAVG", 128) - 128,
            "v": f.get("signalstats.VAVG", 128) - 128,
            "sat": f.get("signalstats.SATAVG", 0),
            "blur": f.get("blur", 0.0),
            "motion": f.get("scd.mafd", 0.0),
            "cut": 1.0 if f.get("scd.time") is not None else 0.0,
        })
    return {"frames": out_frames}


def measure_audio(path: str) -> Optional[Dict[str, Any]]:
    s = get_settings()
    cmd = [s.ffmpeg_path, "-hide_banner", "-nostats", "-i", path, "-map", "0:a:0?", "-vn",
           "-af", "astats=measure_perchannel=none,ebur128=peak=true", "-f", "null", "-"]
    res = _run(cmd)
    err = res.stderr
    if "Output file does not contain any stream" in err or "matches no streams" in err:
        return None

    def grab(pattern: str) -> Optional[float]:
        m = re.findall(pattern, err)
        if not m:
            return None
        try:
            return float(m[-1])
        except ValueError:
            return None

    data = {
        "integrated_lufs": grab(r"I:\s+(-?[\d.]+) LUFS"),
        "loudness_range_lu": grab(r"LRA:\s+(-?[\d.]+) LU"),
        "true_peak_dbfs": grab(r"Peak:\s+(-?[\d.inf]+) dBFS"),
        "noise_floor_db": grab(r"Noise floor dB:\s+(-?[\d.inf]+)"),
        "rms_db": grab(r"RMS level dB:\s+(-?[\d.inf]+)"),
        "clipped_samples": None,
    }
    if not any(v is not None for v in data.values()):
        return None
    return data


def _pct(values: List[float], q: float) -> float:
    if not values:
        return 0.0
    vs = sorted(values)
    idx = min(int(q * (len(vs) - 1)), len(vs) - 1)
    return vs[idx]


def summarise_frames(frames: List[Dict[str, float]]) -> Dict[str, float]:
    if not frames:
        return {}
    y = [f["y"] for f in frames]
    return {
        "luma_mean": statistics.fmean(y),
        "luma_p05": _pct([f["ylow"] for f in frames], 0.5),
        "luma_p95": _pct([f["yhigh"] for f in frames], 0.5),
        "highlight_clip_ratio": sum(1 for f in frames if f["ymax"] >= 1.0 and f["yhigh"] >= 0.92) / len(frames),
        "crushed_ratio": sum(1 for f in frames if f["ylow"] <= 0.0) / len(frames),
        "contrast": statistics.fmean([f["yhigh"] - f["ylow"] for f in frames]),
        "cast_u": statistics.fmean([f["u"] for f in frames]),
        "cast_v": statistics.fmean([f["v"] for f in frames]),
        "saturation": statistics.fmean([f["sat"] for f in frames]),
        "blur_mean": statistics.fmean([f["blur"] for f in frames]),
        "blur_p90": _pct([f["blur"] for f in frames], 0.9),
        "motion_mean": statistics.fmean([f["motion"] for f in frames]),
        "motion_jitter": statistics.pstdev([f["motion"] for f in frames]) if len(frames) > 1 else 0.0,
        "cuts": sum(f["cut"] for f in frames),
    }


def _issue(area: str, severity: str, what: str, why: str, fix: str, **extra) -> Dict[str, Any]:
    d = {"area": area, "severity": severity, "what": what, "why": why, "how_to_fix": fix}
    d.update(extra)
    return d


def feedback(stats: Dict[str, float], audio: Optional[Dict[str, Any]], profile: str,
             width: Optional[int], height: Optional[int], fps: Optional[float], bit_depth: Optional[int]) -> List[Dict[str, Any]]:
    """Professional feedback: what is wrong, why it matters, how to improve it."""
    out: List[Dict[str, Any]] = []
    if not stats:
        return out
    log = profile.startswith("slog3")
    mean = stats["luma_mean"]

    # ---- exposure
    if log:
        # S-Log3: well exposed scenes average roughly 0.38-0.55; below ~0.33 means
        # mid-tones are >1 stop under where Sony's base ISO noise performance is good.
        if mean < 0.33:
            stops = (0.42 - mean) / 0.0769
            out.append(_issue("exposure", "high", f"S-Log3 footage is about {stops:.1f} stops under-exposed (average {mean*100:.0f}% IRE).",
                              "S-Log3 shadows sit very close to the noise floor; grading them up to normal brightness amplifies noise and colour blotching.",
                              "Expose S-Log3 so a grey card / mid-tones read ~41% IRE (or +1 to +1.7 stops over for cleaner shadows). Use zebras at 94% for highlights and a waveform rather than the LCD.",
                              stops_under=round(stops, 2)))
        elif mean > 0.62:
            out.append(_issue("exposure", "medium", f"S-Log3 footage is bright (average {mean*100:.0f}% IRE).",
                              "Exposing to the right reduces noise, but beyond ~+2 stops highlights start to clip and skin loses detail.",
                              "Check zebras set to 94%: only speculars should trigger. Pull exposure back ~1/3–2/3 stop if faces are near the top of the waveform."))
    else:
        if mean < 0.25:
            out.append(_issue("exposure", "high", f"Image is under-exposed (average {mean*100:.0f}% luma).",
                              "Lifting dark Rec.709/8-bit footage in the edit causes noise and banding.",
                              "Open the aperture, lower shutter speed (keep 180° rule: 1/50 at 25 fps) or add light. Faces should sit around 60–70% IRE."))
        elif mean > 0.72:
            out.append(_issue("exposure", "medium", f"Image is very bright (average {mean*100:.0f}% luma).",
                              "Rec.709 has limited highlight latitude; bright skies and skin lose detail.",
                              "Stop down or add ND; set zebras at 95–100% to watch clipping."))
    if stats["highlight_clip_ratio"] > 0.2:
        out.append(_issue("highlights", "high", f"Highlights are clipped in {stats['highlight_clip_ratio']*100:.0f}% of sampled frames.",
                          "Clipped areas contain no detail and cannot be recovered in the grade.",
                          "Reduce exposure or add ND; reframe away from bright windows or sky; for S-Log3, keep the brightest important detail under ~94% IRE."))
    if not log and stats["crushed_ratio"] > 0.4:
        out.append(_issue("shadows", "medium", "Shadows are crushed to black in many frames.",
                          "Lost shadow detail cannot be recovered and looks heavy on mobile screens.",
                          "Add fill light or expose up; consider shooting S-Log3 for more dynamic range."))
    # Log signature: lifted blacks (S-Log3 black sits at ~3.5% IRE), no whites above ~75%
    # outside speculars, and low saturation.
    if not log and stats["luma_p05"] > 0.05 and stats["luma_p95"] < 0.75 and stats["saturation"] < 60:
        out.append(_issue("colour_profile", "medium", "Footage looks flat, like log or a low-contrast profile.",
                          "If this is S-Log3 that has not been identified, grading it as Rec.709 will look wrong.",
                          "Confirm the clip's colour profile in the Media Library (S-Log3 / S-Gamut3.Cine) so the correct input transform is used.",
                          suspected_log=True))

    # ---- white balance (chroma cast; 0 is neutral)
    cu, cv = stats["cast_u"], stats["cast_v"]
    cast = math.hypot(cu, cv)
    if cast > (4 if log else 8):
        tint = []
        if cv > 3:
            tint.append("red/magenta")
        if cv < -3:
            tint.append("green/cyan")
        if cu > 3:
            tint.append("blue")
        if cu < -3:
            tint.append("yellow/orange")
        out.append(_issue("white_balance", "medium", f"Overall colour cast toward {' & '.join(tint) or 'one hue'} (chroma offset {cast:.1f}).",
                          "Wrong white balance makes skin tones look unhealthy and is harder to correct after compression.",
                          "Set a custom white balance off a grey card or white paper on set instead of Auto WB; match all cameras to the same Kelvin value.",
                          cast_u=round(cu, 2), cast_v=round(cv, 2)))

    # ---- focus / sharpness (blurdetect: higher = blurrier; ~<4 crisp, >8 soft)
    if stats["blur_p90"] > 9:
        out.append(_issue("focus", "high", "Parts of the clip are noticeably soft or out of focus.",
                          "Viewers notice soft faces immediately, especially on large 4K screens; focus cannot be fixed in post.",
                          "Use face/eye AF tracking (Sony Real-time Tracking), focus peaking and magnification; stop down to f/2.8–f/4 for moving subjects.",
                          blur_p90=round(stats["blur_p90"], 2)))
    elif stats["blur_mean"] > 6.5:
        out.append(_issue("sharpness", "low", "Image is slightly soft overall.",
                          "Softness reduces perceived quality, particularly after social media compression.",
                          "Check lens cleanliness, avoid wide-open apertures on long lenses, and avoid shutter speeds slower than 1/(2×fps)."))

    # ---- camera movement
    if stats["motion_mean"] > 18 and stats["motion_jitter"] > 10 and stats["cuts"] < 2:
        out.append(_issue("camera_movement", "medium", "Camera movement is shaky / erratic.",
                          "Unmotivated shake distracts viewers and compresses badly on social platforms.",
                          "Use a gimbal or tripod, enable Active SteadyShot, or move slower; in the editor apply stabilisation (with a crop) to the best section."))

    # ---- noise (proxy: dark log footage at high ISO is noisy)
    if log and mean < 0.3:
        out.append(_issue("noise", "medium", "Expect visible noise once graded.",
                          "Under-exposed log images reveal sensor noise when brightened to Rec.709.",
                          "Use the camera's dual base ISO (e.g. ISO 640/12800 on A7S III, 800/3200+ on A7 IV) and expose correctly rather than raising exposure in post."))

    # ---- technical format
    if bit_depth and bit_depth < 10 and log:
        out.append(_issue("format", "high", "S-Log3 recorded in 8-bit.",
                          "8-bit log footage bands (visible steps in skies and skin) when graded.",
                          "Record 10-bit 4:2:2 (XAVC S-I or XAVC HS 10-bit) when shooting S-Log3."))
    if width and height and max(width, height) < 1920:
        out.append(_issue("resolution", "low", f"Source is {width}×{height}, below Full HD.",
                          "It will look soft next to HD/4K material and cannot be exported as native HD or 4K.",
                          "Record at least 1920×1080; for 4K deliverables record 3840×2160."))

    # ---- audio
    if audio is None:
        out.append(_issue("audio", "low", "No audio track.", "Social video without audio relies entirely on music and captions.",
                          "Record reference audio or plan music/voiceover in the edit."))
    else:
        lufs = audio.get("integrated_lufs")
        peak = audio.get("true_peak_dbfs")
        noise = audio.get("noise_floor_db")
        if peak is not None and peak > -0.5:
            out.append(_issue("audio", "high", f"Audio clips (true peak {peak:.1f} dBFS).",
                              "Clipped audio distorts and cannot be repaired cleanly.",
                              "Set record levels so speech peaks around -12 dBFS; use the mic's -10 dB pad or a limiter."))
        if lufs is not None and lufs < -35:
            out.append(_issue("audio", "medium", f"Audio is very quiet ({lufs:.0f} LUFS).",
                              "Boosting quiet recordings raises background noise.",
                              "Move the mic closer to the speaker (lavalier or shotgun within ~50 cm) and record at -12 dBFS peaks."))
        if noise is not None and noise > -50 and noise != float("inf"):
            out.append(_issue("audio", "medium", f"Audio never drops below {noise:.0f} dB (high noise floor).",
                              "For dialogue this means constant hiss or room noise, which is tiring to listen to and hurts caption accuracy. "
                              "(Ignore if the track is continuous music.)",
                              "Use a directional or lavalier mic, turn off fans/AC, and avoid the camera's built-in mic for dialogue."))
    return out


def score_segments(frames: List[Dict[str, float]], profile: str, duration: float, min_len: float = 1.5) -> List[Dict[str, Any]]:
    """Split a clip into shots (at detected cuts) and score each 0-100 for usability."""
    if not frames:
        return []
    log = profile.startswith("slog3")
    target = 0.45 if log else 0.5
    bounds = [0.0] + [f["t"] for f in frames if f["cut"]] + [duration]
    bounds = sorted(set(round(b, 3) for b in bounds))
    segments = []
    for a, b in zip(bounds, bounds[1:]):
        fs = [f for f in frames if a <= f["t"] < b]
        if b - a < 0.4 or not fs:
            continue
        mean = statistics.fmean([f["y"] for f in fs])
        blur = statistics.fmean([f["blur"] for f in fs])
        motion = statistics.fmean([f["motion"] for f in fs])
        black = sum(1 for f in fs if f["yhigh"] < 0.08) / len(fs)
        exposure_score = max(0.0, 1 - abs(mean - target) / 0.35)
        focus_score = max(0.0, min(1.0, (12 - blur) / 9))
        stability = max(0.0, 1 - max(0.0, motion - 8) / 30)
        score = 100 * (0.35 * exposure_score + 0.4 * focus_score + 0.25 * stability) * (1 - black)
        reasons = []
        if black > 0.5:
            reasons.append("mostly black frames")
        if focus_score < 0.35:
            reasons.append("out of focus")
        if exposure_score < 0.3:
            reasons.append("badly exposed")
        if stability < 0.3:
            reasons.append("very shaky")
        if b - a < min_len:
            reasons.append("too short to use")
        segments.append({"start": round(a, 3), "end": round(b, 3), "score": round(score, 1),
                         "usable": not reasons, "reasons": reasons})
    return segments


def analyse(path: str, profile: str, width: Optional[int], height: Optional[int], fps: Optional[float],
            bit_depth: Optional[int], duration: Optional[float]) -> Dict[str, Any]:
    v = measure_video(path, bit_depth or 8)
    a = measure_audio(path)
    stats = summarise_frames(v["frames"])
    issues = feedback(stats, a, profile, width, height, fps, bit_depth)
    segments = score_segments(v["frames"], profile, duration or (v["frames"][-1]["t"] if v["frames"] else 0))
    best = max((s["score"] for s in segments), default=0)
    severity_penalty = sum({"high": 15, "medium": 7, "low": 2}[i["severity"]] for i in issues)
    return {
        "version": 1,
        "stats": {k: round(val, 4) for k, val in stats.items()},
        "audio": a,
        "issues": issues,
        "segments": segments,
        "overall_score": max(0, round(best - severity_penalty * 0.5, 1)),
        "usable": any(s["usable"] for s in segments),
        "suspected_log": any(i.get("suspected_log") for i in issues),
        # downsampled luma curve for the UI waveform-over-time view
        "luma_curve": [[f["t"], round(f["y"], 3)] for f in v["frames"][:: max(1, len(v["frames"]) // 200)]],
        "notes": ["Composition, framing and skin-tone review require the AI Video Producer (vision model)."],
    }
