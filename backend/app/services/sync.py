"""Synchronize clips like Premiere Pro: find how far apart two recordings of the same moment are.

Audio: GCC-PHAT cross-correlation of the two soundtracks (camera mic vs. external recorder, two cameras...).
PHAT weighting keeps only the timing, so different microphones, levels and room sound still line up; the
answer is accurate to a quarter of a millisecond. Timecode: the cameras' start timecodes.

An offset is "reference source time − other source time" for the same moment: the moment heard at second
`s` of the other file is at second `s + offset` of the reference.
"""
import subprocess
from typing import Optional, Tuple

import numpy as np

from app.config import get_settings

RATE = 4000          # samples per second analysed (speech and music transients survive; fast to correlate)
MAX_SECONDS = 1800   # up to 30 minutes of each file


class SyncError(ValueError):
    pass


def load_audio(path: str, seconds: int = MAX_SECONDS) -> np.ndarray:
    """First `seconds` of the file's audio, mono, RATE Hz, float32."""
    r = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-nostdin", "-v", "error", "-i", path, "-t", str(seconds),
                        "-map", "0:a:0", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"],
                       capture_output=True, timeout=600)
    if r.returncode != 0 or not r.stdout:
        raise SyncError("has no sound to synchronize by")
    return np.frombuffer(r.stdout, dtype=np.float32)


def audio_offset(ref: np.ndarray, other: np.ndarray) -> Tuple[float, float]:
    """(offset in seconds, confidence 0..1). Confidence compares the best match with the next best one."""
    if len(ref) < RATE // 2 or len(other) < RATE // 2:
        raise SyncError("is too short to synchronize by sound (needs at least half a second)")
    if float(np.std(ref)) < 1e-5 or float(np.std(other)) < 1e-5:
        raise SyncError("is silent")
    n = len(ref) + len(other)
    nfft = 1 << (n - 1).bit_length()
    a = np.fft.rfft(ref - ref.mean(), nfft)
    b = np.fft.rfft(other - other.mean(), nfft)
    cross = a * np.conj(b)
    cross /= np.abs(cross) + 1e-12  # PHAT: timing only
    cc = np.fft.irfft(cross, nfft)
    # lags from -(len(other)-1) .. len(ref)-1
    lags = np.concatenate([cc[-(len(other) - 1):], cc[:len(ref)]]) if len(other) > 1 else cc[:len(ref)]
    i = int(np.argmax(lags))
    best = float(lags[i])
    # next best match more than 50 ms away
    guard = int(0.05 * RATE)
    rest = lags.copy()
    rest[max(0, i - guard): i + guard + 1] = -np.inf
    second = float(np.max(rest)) if np.isfinite(rest).any() else 0.0
    confidence = 0.0 if best <= 0 else max(0.0, min(1.0, 1 - max(second, 0.0) / best))
    lag = i - (len(other) - 1)
    return lag / RATE, confidence


def timecode_offset(ref_tc: Optional[str], ref_fps: Optional[str], other_tc: Optional[str], other_fps: Optional[str]) -> float:
    from app.services.interchange import tc_offset_seconds
    a, b = tc_offset_seconds(ref_tc, ref_fps), tc_offset_seconds(other_tc, other_fps)
    if a is None or b is None:
        raise SyncError("has no camera timecode")
    return b - a
