"""AI editor building blocks: word transcripts, pauses, filler words, word-by-word captions, highlights.

Times in a transcript are in seconds of the *source file*. Mapping onto the timeline uses each clip's
in point and speed (clips that are reversed, frozen or speed-ramped are skipped).
"""
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from app.config import get_settings
from app.services.cgproj import Caption, CaptionWord, CgProj, ClipDoc

CHUNK_S = 600  # whisper takes files up to 25 MB: send long recordings in 10-minute pieces

FILLERS = {"um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "ahh", "hmm", "hm", "mm", "mhm", "eh"}


def norm(word: str) -> str:
    return re.sub(r"[^\w']", "", word.lower())


def is_filler(word: str) -> bool:
    return norm(word) in FILLERS


def _audio_chunks(src: str, duration: float, td: str) -> List[Tuple[str, float]]:
    s = get_settings()
    out = []
    n = max(1, int((duration or 1) // CHUNK_S) + (1 if (duration or 0) % CHUNK_S else 0))
    for i in range(n):
        path = str(Path(td) / f"a{i}.mp3")
        subprocess.run([s.ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", str(i * CHUNK_S), "-t", str(CHUNK_S),
                        "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", "-y", path], check=True, timeout=900)
        if Path(path).exists() and Path(path).stat().st_size > 1000:
            out.append((path, float(i * CHUNK_S)))
    return out


def punctuate(words: List[Dict[str, Any]], segments: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Whisper's word list has no punctuation; borrow it from the segment text when the words line up."""
    out = [dict(w) for w in words]
    for seg in segments:
        idx = [i for i, w in enumerate(out) if w["s"] >= seg["s"] - 0.05 and w["e"] <= seg["e"] + 0.05]
        toks = seg["text"].split()
        if len(idx) == len(toks) and all(norm(out[i]["w"]) == norm(t) for i, t in zip(idx, toks)):
            for i, t in zip(idx, toks):
                out[i]["w"] = t
    return out


def transcribe_file(src: str, duration: float, language: Optional[str] = None) -> Dict[str, Any]:
    from app.agents import llm
    words: List[Dict[str, Any]] = []
    segs: List[Dict[str, Any]] = []
    lang = language
    with tempfile.TemporaryDirectory() as td:
        for path, off in _audio_chunks(src, duration, td):
            r = llm.transcribe_words(path, language)
            lang = lang or r.get("language")
            words += [{**w, "s": round(w["s"] + off, 3), "e": round(w["e"] + off, 3)} for w in r["words"]]
            segs += [{**x, "s": round(x["s"] + off, 3), "e": round(x["e"] + off, 3)} for x in r["segments"]]
    return {"language": lang, "words": punctuate(words, segs), "segments": segs}


def detect_silences(src: str, threshold_db: float = -35, min_s: float = 0.5) -> List[List[float]]:
    """Quiet stretches [start, end] in source seconds (FFmpeg silencedetect)."""
    s = get_settings()
    r = subprocess.run([s.ffmpeg_path, "-hide_banner", "-nostats", "-i", src, "-vn",
                        "-af", f"silencedetect=noise={threshold_db}dB:d={min_s}", "-f", "null", "-"],
                       capture_output=True, text=True, timeout=1800)
    out, start = [], None
    for line in r.stderr.splitlines():
        m = re.search(r"silence_start: (-?[\d.]+)", line)
        if m:
            start = max(0.0, float(m.group(1)))
        m = re.search(r"silence_end: ([\d.]+)", line)
        if m and start is not None:
            out.append([round(start, 3), round(float(m.group(1)), 3)])
            start = None
    if start is not None:  # silent until the end of the file
        out.append([round(start, 3), None])
    return out


# --------------------------------------------------------------------------- timeline mapping
def plain(c: ClipDoc) -> bool:
    return not (c.props.reverse or c.props.freeze or c.ramped)


def dialogue_clips(doc: CgProj) -> List[ClipDoc]:
    """The clips whose speech counts: audio tracks that aren't music/sfx; if there are none, video clips."""
    aud = [c for t in doc.tracks if t.kind == "audio" and t.role not in ("music", "sfx") and not t.muted for c in t.clips]
    if aud:
        return sorted(aud, key=lambda c: c.start)
    return sorted([c for t in doc.tracks if t.kind == "video" for c in t.clips], key=lambda c: c.start)


def timeline_words(doc: CgProj, transcripts: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Every spoken word on the timeline, in timeline seconds."""
    out = []
    for c in dialogue_clips(doc):
        tr = transcripts.get(c.media_id or "")
        if not tr or not plain(c):
            continue
        sp = c.props.speed or 1.0
        for w in tr.get("words", []):
            if w["s"] >= c.in_point - 0.02 and w["e"] <= c.out_point + 0.02:
                out.append({"w": w["w"], "s": round(c.start + max(0.0, w["s"] - c.in_point) / sp, 3),
                            "e": round(c.start + min(c.source_duration, w["e"] - c.in_point) / sp, 3), "clip": c.id})
    out.sort(key=lambda w: w["s"])
    return out


def words_to_captions(words: List[Dict[str, Any]], max_words: int = 4, max_gap: float = 0.6, max_len: float = 3.0,
                      drop_fillers: bool = True) -> List[Caption]:
    """Group words into short caption lines (break at punctuation, pauses, or after `max_words`)."""
    caps: List[Caption] = []
    cur: List[Dict[str, Any]] = []

    def flush():
        if cur:
            caps.append(Caption(start=cur[0]["s"], end=max(cur[-1]["e"], cur[0]["s"] + 0.2),
                                text=" ".join(w["w"] for w in cur), words=[CaptionWord(**{k: w[k] for k in ("s", "e", "w")}) for w in cur]))
            cur.clear()

    for w in words:
        if drop_fillers and is_filler(w["w"]):
            continue
        if cur and (len(cur) >= max_words or w["s"] - cur[-1]["e"] > max_gap or w["e"] - cur[0]["s"] > max_len):
            flush()
        cur.append(w)
        if re.search(r"[.!?,;:]$", w["w"]):
            flush()
    flush()
    # never let a line run into the next one
    for a, b in zip(caps, caps[1:]):
        if a.end > b.start:
            a.end = max(a.start + 0.05, b.start)
    return caps


# --------------------------------------------------------------------------- highlights (best moments)
def cut_range(doc: CgProj, a: float, b: float) -> CgProj:
    """A new document holding only timeline seconds [a, b] of `doc`, moved to start at 0."""
    import uuid
    new = doc.model_copy(deep=True)
    for t in new.tracks:
        keep, remap = [], {}
        for c in t.clips:
            if c.end <= a + 1e-3 or c.start >= b - 1e-3 or not plain(c) and (c.start < a or c.end > b):
                continue
            sp = 1.0 if c.props.freeze else (c.props.speed or 1.0)
            if c.start < a:
                c.in_point += (a - c.start) * sp
                c.start = a
            if c.end > b:
                c.out_point = c.in_point + (b - c.start) * sp
            c.start = round(c.start - a, 6)
            old = c.id
            c.id = str(uuid.uuid4())
            remap[old] = c.id
            for k in list(c.props.keyframes):
                c.props.keyframes[k] = [kf for kf in c.props.keyframes[k] if kf.t <= c.duration]
            keep.append(c)
        links = {}
        for c in keep:  # fresh link ids so the copy is independent
            if c.link:
                c.link = links.setdefault(c.link, str(uuid.uuid4()))
        t.id = str(uuid.uuid4())
        t.clips = keep
        t.transitions = [x for x in t.transitions if x.from_clip in remap and x.to_clip in remap]
        for x in t.transitions:
            x.from_clip, x.to_clip = remap[x.from_clip], remap[x.to_clip]
    new.captions = [Caption(start=max(0.0, c.start - a), end=min(b, c.end) - a, text=c.text,
                            words=[CaptionWord(s=max(0.0, w.s - a), e=max(0.0, min(b, w.e) - a), w=w.w) for w in c.words if a <= w.s < b])
                    for c in doc.captions if c.end > a and c.start < b]
    new.markers = [m.model_copy(update={"t": m.t - a}) for m in doc.markers if a <= m.t <= b]
    return new


def transcript_lines(words: List[Dict[str, Any]], max_len: float = 12.0) -> List[Dict[str, Any]]:
    """Sentence-ish lines with timeline times, for the AI to choose moments from."""
    lines, cur = [], []
    for w in words:
        cur.append(w)
        if re.search(r"[.!?]$", w["w"]) or cur[-1]["e"] - cur[0]["s"] > max_len:
            lines.append({"s": cur[0]["s"], "e": cur[-1]["e"], "text": " ".join(x["w"] for x in cur)})
            cur = []
    if cur:
        lines.append({"s": cur[0]["s"], "e": cur[-1]["e"], "text": " ".join(x["w"] for x in cur)})
    return lines


def snap_moment(lines: List[Dict[str, Any]], s: float, e: float) -> Tuple[float, float]:
    """Widen a chosen moment to whole sentences, with a little air before and after."""
    starts = [l["s"] for l in lines if l["s"] <= s + 0.5]
    ends = [l["e"] for l in lines if l["e"] >= e - 0.5]
    s2 = max(starts) if starts else s
    e2 = min(ends) if ends else e
    return max(0.0, s2 - 0.15), e2 + 0.25
