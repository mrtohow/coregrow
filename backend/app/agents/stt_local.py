"""Speech-to-text on this computer (Whisper via faster-whisper): captions and transcripts with no API key.

The model is downloaded once on first use (about 145 MB "base", 480 MB "small") into <data folder>/models, then works
offline. Used whenever no OpenAI key is saved; returns the same shapes as llm.transcribe / llm.transcribe_words.
"""
import os
import platform
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.config import get_settings

_model = None
_model_key = None
_lock = threading.Lock()


def models_dir() -> Path:
    data = os.environ.get("COREGROW_DATA_DIR")
    base = Path(data).expanduser() if data else Path(get_settings().work_dir)
    d = base / "models" / "whisper"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _arm() -> bool:
    return platform.machine().lower() in ("arm64", "aarch64")


def model_size() -> str:
    size = (get_settings().local_stt_model or "auto").strip().lower()
    if size in ("tiny", "base", "small", "medium"):
        return size
    return "small" if _arm() else "base"  # measured: small runs ~0.85× real time on a 4-core Intel laptop, base ~0.25×


def _threads() -> int:
    n = os.cpu_count() or 4
    if not _arm():
        n //= 2  # x86 counts hyper-threads; Whisper is fastest on physical cores
    return max(1, min(8, n))


def model():
    """The loaded Whisper model (downloaded on first use). One copy is shared by every job."""
    global _model, _model_key
    size = model_size()
    with _lock:
        if _model is None or _model_key != size:
            from faster_whisper import WhisperModel
            threads = _threads()
            try:
                _model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=threads,
                                      download_root=str(models_dir()))
            except Exception as exc:
                from app.agents.llm import AIError
                raise AIError("Couldn't load the speech-to-text model. The first time it is downloaded (150–500 MB), so "
                              f"check your internet connection and press Retry. ({str(exc)[:200]})") from exc
            _model_key = size
        return _model


def _run(audio_path: str, language: Optional[str], words: bool, prompt: Optional[str]):
    from app.agents.llm import AIError
    try:
        segs, info = model().transcribe(audio_path, language=language or None, word_timestamps=words, beam_size=5,
                                        initial_prompt=prompt, condition_on_previous_text=False)
        return list(segs), info  # the generator does the work: run it inside the try
    except AIError:
        raise
    except Exception as exc:
        raise AIError(f"Speech-to-text failed on this computer: {str(exc)[:300]}") from exc


def transcribe(audio_path: str, language: Optional[str] = None) -> List[Dict[str, Any]]:
    segs, _ = _run(audio_path, language, False, None)
    return [{"start": float(s.start), "end": float(s.end), "text": s.text.strip()} for s in segs]


def transcribe_words(audio_path: str, language: Optional[str] = None, prompt: Optional[str] = None) -> Dict[str, Any]:
    segs, info = _run(audio_path, language, True, prompt)
    words = [{"w": str(w.word).strip(), "s": float(w.start), "e": float(w.end)} for s in segs for w in (s.words or [])]
    out_segs = [{"s": float(s.start), "e": float(s.end), "text": s.text.strip()} for s in segs]
    return {"language": getattr(info, "language", None) or language, "words": [w for w in words if w["w"]],
            "segments": out_segs}
