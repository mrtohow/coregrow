"""The CoreGrow workforce: specialised agents and the orchestrator that plans and runs them.

Hard rule: no agent can publish. The Publishing Manager can only *prepare* posts and open
approval requests; publishing happens through the Publishing service after the owner approves.
"""
import hashlib
import json
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from sqlalchemy.orm import Session

from app.agents import llm
from app.config import get_settings
from app.models import (AgentRun, AITask, AnalyticsRecord, Approval, BrandAsset, ContentCalendarEntry, ContentItem,
                        MediaFile, Notification, Profile, Project, PublishedPost, Timeline, utcnow)
from app.services import autoedit, cgproj, design
from app.services.media import in_project
from app.services.storage import ensure_local, get_storage

PHILOSOPHY = "We Listen. We Seek the Solution. We Share the Success."
PLATFORMS = ["youtube", "tiktok", "instagram", "facebook", "linkedin", "x"]


# --------------------------------------------------------------------------- context
class Ctx:
    def __init__(self, db: Session, task: AITask, run: AgentRun, deps: Dict[str, Dict[str, Any]]):
        self.db, self.task, self.run, self.deps = db, task, run, deps
        self.owner_id = task.owner_id
        self.project_id = task.project_id
        self.tokens = 0

    def attached(self) -> List[str]:
        """Pictures/clips the owner attached to this task."""
        return list((self.task.plan or {}).get("attached_media_ids") or [])

    def brand(self) -> Dict[str, Any]:
        prof = self.db.query(Profile).filter_by(user_id=self.owner_id).first()
        assets = self.db.query(BrandAsset).filter_by(owner_id=self.owner_id).all()
        colours = {a.name: a.value.get("hex") for a in assets if a.kind == "colour"}
        voice = [a.value.get("text") for a in assets if a.kind in ("voice", "guideline") and a.value.get("text")]
        return {"company": prof.company if prof else "CoreGrow", "industry": prof.industry if prof else "",
                "philosophy": PHILOSOPHY, "colours": colours, "voice": voice,
                "primary": colours.get("Primary") or "#1688FF"}

    def system(self, role: str) -> str:
        b = self.brand()
        return (f"You are the {role} in CoreGrow, the private digital workforce of {b['company']}"
                f"{' (' + b['industry'] + ')' if b['industry'] else ''}. Company philosophy: {PHILOSOPHY} "
                f"Brand voice: {'; '.join(b['voice']) or 'confident, warm, plain-spoken UK English'}. "
                "Be specific and practical. Never invent statistics, quotes or sources; if something is an "
                "assumption, label it as such.")

    def ask(self, role: str, prompt: str, schema: Dict[str, Any], web: bool = False, images=None) -> Dict[str, Any]:
        r = llm.complete_json(self.system(role), prompt, schema, name=role.lower().replace(" ", "_"), web_search=web,
                              images=images)
        self.tokens += r["tokens"]
        return r

    def upstream(self) -> str:
        """Compact text of dependency outputs, to pass work between agents."""
        if not self.deps:
            return ""
        return "\n\nInputs from earlier steps:\n" + json.dumps(
            {k: v.get("summary_for_next") or v for k, v in self.deps.items()}, default=str)[:12000]

    def content(self, kind: str, title: str, body: str = "", data: Optional[Dict[str, Any]] = None,
                platform: Optional[str] = None, needs_approval: bool = False, media_file_id: Optional[str] = None) -> ContentItem:
        item = ContentItem(owner_id=self.owner_id, project_id=self.project_id, ai_task_id=self.task.id, agent_run_id=self.run.id,
                           kind=kind, title=title[:300], body=body, data=data or {}, platform=platform,
                           status="draft", media_file_id=media_file_id)
        self.db.add(item)
        self.db.flush()
        if needs_approval:
            request_approval(self.db, item, self)
        return item


def fingerprint(item: ContentItem) -> str:
    raw = json.dumps({"t": item.title, "b": item.body, "d": item.data, "m": item.media_file_id, "r": item.render_job_id,
                      "p": item.platform}, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode()).hexdigest()


REVIEW_SCHEMA = {"type": "object", "properties": {
    "score": {"type": "integer", "minimum": 0, "maximum": 10},
    "strengths": {"type": "array", "items": {"type": "string"}},
    "risks": {"type": "array", "items": {"type": "string"}},
    "fact_check_needed": {"type": "array", "items": {"type": "string"}},
    "platform_compliance": {"type": "string"}}, "required": ["score", "strengths", "risks"]}


def request_approval(db: Session, item: ContentItem, ctx: Optional[Ctx] = None) -> Approval:
    """AI CREATES → AI REVIEWS → OWNER REVIEWS. Opens the approval request with an AI self-review."""
    review: Dict[str, Any] = {}
    if ctx is not None and llm.is_configured():
        try:
            r = ctx.ask("Quality Reviewer",
                        f"Review this {item.kind} for {item.platform or 'social media'} before the owner sees it. "
                        f"Check brand voice, clarity, claims that need verification, and platform rules.\n\n"
                        f"TITLE: {item.title}\n\n{item.body}\n\nDATA: {json.dumps(item.data)[:4000]}", REVIEW_SCHEMA)
            review = r["data"]
        except Exception as exc:  # the review is advisory; the owner still decides
            review = {"error": f"AI review unavailable: {exc}"}
    item.status = "pending_approval"
    ap = Approval(content_item_id=item.id, status="pending", ai_review=review, content_fingerprint=fingerprint(item))
    db.add(ap)
    db.add(Notification(user_id=item.owner_id, kind="info", title=f"Approval needed: {item.title[:120]}",
                        body="New content is waiting in the Approval Centre.", link="/approvals"))
    db.flush()
    return ap


# --------------------------------------------------------------------------- agents
S = lambda props, req=None: {"type": "object", "properties": props, "required": req or list(props)}  # noqa: E731
STR = {"type": "string"}
STRS = {"type": "array", "items": STR}


def research_topics(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    n = int(p.get("count", 5))
    schema = S({"summary": STR, "topics": {"type": "array", "items": S({
        "title": STR, "why_now": STR, "audience": STR,
        "evidence": {"type": "array", "items": S({"claim": STR, "source_url": STR, "verified": {"type": "boolean"}})},
        "content_angles": STRS})}, "assumptions": STRS})
    r = ctx.ask("Research Agent",
                f"Research {n} currently trending topics for: {p.get('subject') or ctx.brand()['industry'] or 'the business'}. "
                f"Audience: {p.get('audience', 'small and medium business owners in the UK')}. Use web search. "
                "For each topic give evidence; mark a claim verified=true ONLY if it is supported by a source URL you "
                "actually found. Put anything unsupported in 'assumptions'." + ctx.upstream(), schema, web=True)
    d = r["data"]
    d["sources"] = r["sources"]
    body = d.get("summary", "") + "\n\n" + "\n".join(f"• {t['title']} — {t.get('why_now', '')}" for t in d.get("topics", []))
    item = ctx.content("research", f"Trend research: {p.get('subject') or 'industry'}", body, d)
    return {"content_item_ids": [item.id], "summary_for_next": {"topics": [t["title"] for t in d.get("topics", [])],
                                                                 "details": d.get("topics", [])[:n]}}


def analyse_competitors(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    schema = S({"summary": STR, "competitors": {"type": "array", "items": S({
        "name": STR, "channels": STRS, "content_patterns": STRS, "strengths": STRS, "gaps": STRS, "source_urls": STRS})},
        "opportunities": STRS, "assumptions": STRS})
    r = ctx.ask("Research Agent", f"Analyse these competitors' social content: {p.get('competitors') or 'main competitors in our industry'}. "
                "Cite source URLs; label unverifiable points as assumptions." + ctx.upstream(), schema, web=True)
    d = r["data"]
    d["sources"] = r["sources"]
    item = ctx.content("research", "Competitor analysis", d.get("summary", ""), d)
    return {"content_item_ids": [item.id], "summary_for_next": {"opportunities": d.get("opportunities", [])}}


def video_ideas(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    n = int(p.get("count", 3))
    schema = S({"ideas": {"type": "array", "items": S({
        "title": STR, "hook": STR, "concept": STR, "format": STR, "platforms": STRS, "length_seconds": {"type": "integer"},
        "shot_list": STRS, "why_it_works": STR})}})
    r = ctx.ask("Content Strategist", f"Create {n} video concepts. {p.get('brief', '')}" + ctx.upstream(), schema)
    ids, ideas = [], r["data"].get("ideas", [])[:n]
    for idea in ideas:
        ids.append(ctx.content("idea", idea["title"], idea.get("concept", ""), idea).id)
    return {"content_item_ids": ids, "summary_for_next": {"ideas": ideas}}


def write_scripts(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    schema = S({"scripts": {"type": "array", "items": S({
        "title": STR, "hook": STR, "scenes": {"type": "array", "items": S({"visual": STR, "voiceover": STR, "on_screen_text": STR,
                                                                             "seconds": {"type": "number"}})},
        "call_to_action": STR, "estimated_seconds": {"type": "number"}})}})
    r = ctx.ask("Content Strategist", "Write production-ready scripts (hook in the first 2 seconds, scene by scene, "
                f"with on-screen text and CTA). {p.get('brief', '')}" + ctx.upstream(), schema)
    ids = []
    for s in r["data"].get("scripts", []):
        body = f"HOOK: {s['hook']}\n\n" + "\n\n".join(
            f"[{i + 1}] ({sc.get('seconds', 0)}s) VISUAL: {sc['visual']}\nVO: {sc['voiceover']}\nTEXT: {sc.get('on_screen_text', '')}"
            for i, sc in enumerate(s.get("scenes", []))) + f"\n\nCTA: {s.get('call_to_action', '')}"
        ids.append(ctx.content("script", s["title"], body, s, needs_approval=True).id)
    return {"content_item_ids": ids, "summary_for_next": {"scripts": [s["title"] for s in r["data"].get("scripts", [])]}}


def platform_captions(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    platforms = [x for x in (p.get("platforms") or ["youtube", "instagram", "tiktok", "linkedin"]) if x in PLATFORMS]
    schema = S({"posts": {"type": "array", "items": S({"platform": STR, "title": STR, "caption": STR, "hashtags": STRS,
                                                         "description": STR, "notes": STR})}})
    r = ctx.ask("Content Strategist", f"Write platform-native titles, captions/descriptions and hashtags for: {', '.join(platforms)}. "
                "Respect each platform's length limits and tone (YouTube title ≤100 chars, Instagram caption ≤2200, "
                "TikTok ≤2200, LinkedIn professional). " + p.get("brief", "") + ctx.upstream(), schema)
    ids = []
    for post in r["data"].get("posts", []):
        if post["platform"] not in PLATFORMS:
            continue
        body = post.get("caption") or post.get("description", "")
        ids.append(ctx.content("post", post.get("title") or f"{post['platform']} post", body, post, platform=post["platform"]).id)
    return {"content_item_ids": ids, "summary_for_next": {"posts": len(ids)}}


def content_calendar(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    days = int(p.get("days", 14))
    schema = S({"entries": {"type": "array", "items": S({"day_offset": {"type": "integer"}, "time": STR, "platform": STR,
                                                           "title": STR, "notes": STR})}, "strategy": STR})
    r = ctx.ask("Content Strategist", f"Plan a {days}-day content calendar ({p.get('frequency', '3 posts per week')}), times in "
                f"Europe/London HH:MM. {p.get('brief', '')}" + ctx.upstream(), schema)
    start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
    n = 0
    for e in r["data"].get("entries", []):
        try:
            hh, mm = [int(x) for x in e.get("time", "12:00").split(":")[:2]]
        except ValueError:
            hh, mm = 12, 0
        when = start + timedelta(days=max(0, min(int(e["day_offset"]), days)), hours=hh, minutes=mm)
        ctx.db.add(ContentCalendarEntry(owner_id=ctx.owner_id, title=e["title"][:300], platform=e.get("platform"),
                                        scheduled_at=when, status="planned", notes=e.get("notes", "")))
        n += 1
    item = ctx.content("strategy", f"{days}-day content plan", r["data"].get("strategy", ""), r["data"])
    return {"content_item_ids": [item.id], "summary_for_next": {"calendar_entries": n}}


def _frame_candidates(ctx: Ctx, p: Dict[str, Any], limit: int = 8) -> List[bytes]:
    """Stills from the owner's own footage (this project's videos, else their latest ones) to use as thumbnail
    backgrounds when there's no image generator. JPEGs, 1280 px wide."""
    pid = p.get("project_id") or ctx.project_id
    q = ctx.db.query(MediaFile).filter(MediaFile.owner_id == ctx.owner_id, MediaFile.kind == "video",
                                       MediaFile.status == "ready")
    if pid:
        q = q.filter(in_project(pid))
    videos = q.order_by(MediaFile.created_at.desc()).limit(4).all()
    if not videos:
        return []
    per = max(2, limit // len(videos))
    out: List[bytes] = []
    with tempfile.TemporaryDirectory() as td:
        for m in videos:
            try:
                src = ensure_local(m.storage_key, f"src/{m.id}")
            except Exception:
                continue
            dur = float(m.duration_s or 0) or 10.0
            for k in range(per):
                t = dur * (0.12 + 0.76 * k / max(1, per - 1))
                path = str(Path(td) / f"f{len(out)}.jpg")
                try:
                    subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", f"{t:.2f}",
                                    "-i", src, "-frames:v", "1", "-vf", "scale=1280:-2", "-q:v", "3", "-y", path],
                                   check=True, timeout=60)
                    data = Path(path).read_bytes()
                except Exception:
                    continue
                if len(data) > 8000:  # skip black/blank frames (they compress to almost nothing)
                    out.append(data)
                if len(out) >= limit:
                    return out
    return out


def _brand_background(fmt: str, brand: Dict[str, Any], seed: int) -> bytes:
    """A clean abstract background in the brand colour, for when there's no footage and no image generator."""
    import io
    import random

    from PIL import Image, ImageDraw, ImageFilter
    W, H = design.FORMATS.get(fmt, design.FORMATS["youtube_thumbnail"])
    rng = random.Random(seed)
    hexc = (brand.get("primary") or "#1688FF").lstrip("#")[:6]
    pr = tuple(int(hexc[i:i + 2], 16) for i in (0, 2, 4))
    img = Image.new("RGB", (W, H), (11, 15, 23))
    grad = Image.linear_gradient("L").rotate(rng.choice((0, 45, 90, 135)), expand=True).resize((W, H))
    img = Image.composite(Image.new("RGB", (W, H), tuple(int(c * 0.45) for c in pr)), img, grad)
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    d = ImageDraw.Draw(glow)
    for _ in range(3):
        r = rng.randint(min(W, H) // 4, min(W, H) // 2)
        x, y = rng.randint(W // 3, W), rng.randint(0, H)
        d.ellipse((x - r, y - r, x + r, y + r), fill=pr)
    img = Image.blend(img, glow.filter(ImageFilter.GaussianBlur(min(W, H) // 6)), 0.55)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def design_thumbnails(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    fmt = design.format_key(p.get("format"))
    titles = p.get("titles") or [i.get("title") for d in ctx.deps.values() for i in (d.get("summary_for_next", {}).get("ideas") or [])]
    titles = [t for t in titles if t][: int(p.get("count", 3))] or ["New video"]
    # backgrounds: OpenAI image generation when its key is saved, else the best still from the owner's own footage
    # (chosen by the AI looking at the frames), else an abstract background in the brand colour
    generate = bool(get_settings().openai_api_key)
    frames = [] if generate else _frame_candidates(ctx, p)
    item = {"title": STR, "headline": STR, "subline": STR, "image_prompt": STR}
    ask = ("For each video title write a 2–5 word thumbnail headline, a short subline, and a "
           "photographic background image prompt (no text in the image, high contrast, room on the left for text). ")
    if frames:
        item["frame"] = {"type": "integer"}
        ask += (f"The {len(frames)} attached images are stills from the owner's own videos, numbered 0 to {len(frames) - 1} "
                "in order. For each design set frame to the number of the still that makes the best background: sharp, "
                "well lit, a face or clear subject, matching the title. Use different stills for different designs when "
                "they fit. ")
    schema = S({"designs": {"type": "array", "items": S(item)}})
    r = ctx.ask("Graphic Designer", ask + f"Titles: {json.dumps(titles)}", schema, images=frames or None)
    brand = ctx.brand()
    logo = ctx.db.query(BrandAsset).filter(BrandAsset.owner_id == ctx.owner_id, BrandAsset.kind == "logo",
                                           BrandAsset.media_file_id.isnot(None)).first()
    logo_bytes = None
    if logo:
        lm = ctx.db.get(MediaFile, logo.media_file_id)
        if lm and lm.kind == "image":
            logo_bytes = Path(ensure_local(lm.storage_key, f"brand/{lm.id}")).read_bytes()
    ids = []
    size = "1536x1024" if design.FORMATS[fmt][0] >= design.FORMATS[fmt][1] else "1024x1536"
    for n, d in enumerate(r["data"].get("designs", [])):
        if generate:
            bg = llm.generate_image(d["image_prompt"] + ". Photographic, no text, no logos.", size=size)
        elif frames:
            try:
                i = int(d.get("frame", n))
            except (TypeError, ValueError):
                i = n
            bg = frames[i if 0 <= i < len(frames) else n % len(frames)]
        else:
            bg = _brand_background(fmt, brand, n)
        bg_media = _store_bytes(ctx, bg, f"thumb-bg-{d['headline'][:20]}.{'png' if generate or not frames else 'jpg'}")
        spec = design.thumbnail_template(fmt, d["headline"], d.get("subline", ""), brand, True, bool(logo_bytes))
        spec["refs"] = {"background": bg_media.id, **({"logo": logo.media_file_id} if logo_bytes else {})}
        png = design.render(spec, {"background": bg, **({"logo": logo_bytes} if logo_bytes else {})})
        out = _store_bytes(ctx, png, f"thumbnail-{d['headline'][:30]}.png")
        ids.append(ctx.content("design", f"Thumbnail: {d['title']}", d["headline"], {"design": spec, "prompt": d["image_prompt"]},
                               media_file_id=out.id, needs_approval=True).id)
    return {"content_item_ids": ids, "summary_for_next": {"thumbnails": len(ids)}}


def _store_bytes(ctx: Ctx, data: bytes, filename: str) -> MediaFile:
    from app.services.media import ingest_file

    with tempfile.NamedTemporaryFile(suffix=Path(filename).suffix, delete=False) as fh:
        fh.write(data)
        tmp = fh.name
    try:
        m = ingest_file(ctx.db, ctx.owner_id, tmp, filename, ctx.project_id, kind_hint="image")
        from app.services.probe import summarise
        try:
            info = summarise(tmp)
            m.width, m.height = info.get("width"), info.get("height")
        except Exception:
            pass
        m.status = "ready"
        return m
    finally:
        Path(tmp).unlink(missing_ok=True)


def _project_id(ctx: Ctx, p: Dict[str, Any]) -> Optional[str]:
    """The project a footage step works on: the one given (if it's the owner's), else a project named in the
    instruction, else the owner's most recently opened project that has footage ("my latest project")."""
    from app.models import Project
    owned = ctx.db.query(Project).filter(Project.owner_id == ctx.owner_id, Project.status != "deleted")
    for pid in (p.get("project_id"), ctx.project_id):
        if pid and owned.filter(Project.id == pid).first():
            ctx.project_id = pid
            return pid
    candidates = [pr for pr in owned.all()
                  if ctx.db.query(MediaFile.id).filter(in_project(pr.id), MediaFile.owner_id == ctx.owner_id,
                                                       MediaFile.kind == "video").first()]
    if not candidates:
        return None
    text = (ctx.task.instruction or "").lower()
    named = [pr for pr in candidates if pr.name and pr.name.lower() in text]
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)

    def utc(t):
        return (t if t.tzinfo else t.replace(tzinfo=timezone.utc)) if t else epoch

    def recent(pr):  # last opened first; projects never opened fall back to when they last changed
        return (utc(pr.last_opened_at), utc(pr.updated_at or pr.created_at))
    pick = max(named or candidates, key=recent)
    ctx.project_id = pick.id  # later steps (edit, captions) use the same project
    return pick.id


def _project_media(ctx: Ctx, p: Dict[str, Any]) -> List[MediaFile]:
    pid = _project_id(ctx, p)
    if not pid:
        raise ValueError("This step needs footage: create a project and upload your videos first")
    ms = ctx.db.query(MediaFile).filter(in_project(pid), MediaFile.owner_id == ctx.owner_id,
                                        MediaFile.kind == "video").order_by(MediaFile.filename).all()
    if not ms:
        raise ValueError("No video footage has been uploaded to this project yet")
    not_ready = [m.filename for m in ms if m.status != "ready"]
    if not_ready:
        raise ValueError(f"Footage still analysing or failed: {', '.join(not_ready[:5])}")
    return ms


_REVIEW_PARTS = (("composition", "Composition"), ("framing", "Framing"), ("lighting", "Lighting"),
                 ("skin_tones", "Skin tones"), ("shot_value", "Shot value"))


def _feedback_text(e: Dict[str, Any]) -> str:
    """One clip's section of the report the owner reads: the AI's creative review first, then measured issues."""
    score = e.get("score")
    lines = [f"{e['filename']}" + (f" — technical score {round(score)}/100" if isinstance(score, (int, float)) else "")]
    review = e.get("creative_review") or {}
    for key, label in _REVIEW_PARTS:
        if str(review.get(key) or "").strip():
            lines.append(f"{label}: {str(review[key]).strip()}")
    tips = [i for i in review.get("improvements") or [] if isinstance(i, dict) and i.get("what")]
    if tips:
        lines.append("What to improve:")
        lines += [f"• {i['what']}" + (f" → {i['how']}" if i.get("how") else "") + (f" ({i['why']})" if i.get("why") else "")
                  for i in tips]
    tech = e.get("technical_issues") or []
    if tech:
        lines.append("Technical checks:")
        lines += [f"• {i['what']} → {i['how_to_fix']}" for i in tech if i.get("what")]
    return "\n".join(lines)


def footage_feedback(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    """Professional feedback: measured technical issues + vision critique of keyframes."""
    ms = _project_media(ctx, p)
    report = []
    for m in ms:
        entry = {"media_id": m.id, "filename": m.filename, "resolution": f"{m.width}x{m.height}", "fps": m.fps,
                 "colour_profile": m.color_profile, "technical_issues": (m.analysis or {}).get("issues", []),
                 "score": (m.analysis or {}).get("overall_score")}
        frames = _keyframes(m, 3)
        if frames:
            schema = S({"composition": STR, "framing": STR, "skin_tones": STR, "lighting": STR, "shot_value": STR,
                        "improvements": {"type": "array", "items": S({"what": STR, "why": STR, "how": STR})}})
            r = ctx.ask("Video Producer and filmmaking coach",
                        f"Critique these frames from '{m.filename}' ({m.color_profile}; proxy already converted to Rec.709 "
                        "if log). Assess composition, framing, lighting, skin tones and shot value. Be concrete.", schema,
                        images=frames)
            entry["creative_review"] = r["data"]
        report.append(entry)
    body = "\n\n".join(_feedback_text(e) for e in report)
    item = ctx.content("feedback", "Footage feedback report", body, {"clips": report})
    return {"content_item_ids": [item.id], "summary_for_next": {"clips": [{"file": e["filename"], "score": e["score"]} for e in report]}}


def _keyframes(m: MediaFile, n: int) -> List[bytes]:
    if not m.proxy_key or not m.duration_s:
        return []
    src = ensure_local(m.proxy_key, f"proxy/{m.id}")
    out = []
    for i in range(n):
        t = m.duration_s * (i + 1) / (n + 1)
        r = subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", f"{t:.2f}", "-i", src,
                            "-frames:v", "1", "-vf", "scale=768:-2", "-f", "image2", "-c:v", "mjpeg", "-q:v", "5", "-"],
                           capture_output=True, timeout=60)
        if r.returncode == 0 and r.stdout:
            out.append(r.stdout)
    return out


def _version_key(v: Any) -> Optional[str]:
    """Map the AI's or owner's wording ("9:16 Reels", "vertical", "TikTok", "16:9", "square") to a social version."""
    t = str(v or "").lower()
    if t in autoedit.SOCIAL_VERSIONS:
        return t
    if any(k in t for k in ("9:16", "reel", "tiktok", "short", "vertical", "portrait", "story", "stories")):
        return "reels_tiktok_shorts"
    if any(k in t for k in ("1:1", "square", "feed")):
        return "square_feed"
    if any(k in t for k in ("16:9", "youtube", "horizontal", "landscape", "wide")):
        return "youtube"
    return None


def auto_edit(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    ms = _project_media(ctx, p)
    music = None
    beats = None
    if p.get("music_media_id"):
        mm = ctx.db.get(MediaFile, p["music_media_id"])
        if mm and mm.owner_id == ctx.owner_id:
            music = {"id": mm.id, "duration_s": mm.duration_s}
            beats = autoedit.detect_beats(ensure_local(mm.storage_key, f"src/{mm.id}"))
    media = [{"id": m.id, "filename": m.filename, "analysis": m.analysis, "audio": m.audio, "order": i}
             for i, m in enumerate(ms)]
    wanted = [k for k in dict.fromkeys(_version_key(v) for v in (p.get("versions") or [])) if k]
    wide = [m for m in ms if m.width and m.height and m.width >= m.height]
    tall = [m for m in ms if m.width and m.height and m.width < m.height]
    # the main edit follows the footage (16:9 when most clips are horizontal, or when asked for); the versions asked
    # for ("a vertical version for Reels") are made as extra timelines next to it
    landscape = "youtube" in wanted or len(wide) >= len(tall)
    w, h, fps = cgproj.default_timeline_settings((wide if landscape else tall) + ms)
    res = autoedit.build_timeline(media, float(p.get("target_seconds", 30)), p.get("style", "smooth"), music, beats, w, h, fps)
    pid = _project_id(ctx, p)
    tl = Timeline(project_id=pid, name="AI Edit", width=w, height=h, fps=fps)
    ctx.db.add(tl)
    ctx.db.flush()
    cgproj.apply_document(ctx.db, tl, res["document"], ctx.owner_id)
    created = [tl.id]
    for v in wanted:
        if v == "youtube" or (v == "reels_tiktok_shorts" and h > w):  # the main edit already is this shape
            continue
        if v in autoedit.SOCIAL_VERSIONS:
            doc = autoedit.social_version(cgproj.to_document(ctx.db, tl), v)
            t2 = Timeline(project_id=pid, name=doc.timeline.name, width=doc.timeline.width, height=doc.timeline.height, fps=fps)
            ctx.db.add(t2)
            ctx.db.flush()
            cgproj.apply_document(ctx.db, t2, doc, ctx.owner_id)
            created.append(t2.id)
    body = (f"{len(res['decisions'])} shots, {res['duration_s']}s" + (f", cut to music at {res['bpm']} BPM" if res["bpm"] else "")
            + "\nRejected: " + ("; ".join(f"{r['filename']} ({r['reason']})" for r in res["rejected"]) or "none"))
    item = ctx.content("video", "AI edit ready for review", body, {"timeline_ids": created, **res, "document": None})
    return {"content_item_ids": [item.id], "timeline_ids": created, "summary_for_next": {"timelines": created}}


# --------------------------------------------------------------------------- finished videos
_ASPECT_FORMAT = {"9:16": "story_vertical", "1:1": "instagram_square", "4:5": "instagram_portrait", "16:9": "presentation_16_9"}


def _library_stills(ctx: Ctx, limit: int = 12) -> List[tuple]:
    """(media, jpeg bytes, seconds into the clip) for the owner's latest videos and photos, so the AI can see
    what footage it could use. Videos get a still from their middle."""
    from PIL import Image
    import io
    attached = _ready_attachments(ctx)
    if attached:  # the owner chose the pictures for this task: use exactly those, in their order
        vids = [m for m in attached if m.kind == "video"]
        imgs = [m for m in attached if m.kind == "image"]
        limit = max(limit, len(attached))
    else:
        q = ctx.db.query(MediaFile).filter(MediaFile.owner_id == ctx.owner_id, MediaFile.status == "ready")
        vids = q.filter(MediaFile.kind == "video").order_by(MediaFile.created_at.desc()).limit(limit // 2 + 2).all()
        imgs = [m for m in q.filter(MediaFile.kind == "image").order_by(MediaFile.created_at.desc()).limit(40).all()
                if not m.filename.lower().startswith(("sticker-", "thumb-bg-", "thumbnail-", "video-backdrop-"))
                and (m.width or 0) >= 600 and (m.height or 0) >= 600]
    out: List[tuple] = []
    with tempfile.TemporaryDirectory() as td:
        for m in vids:
            dur = float(m.duration_s or 0)
            if dur < 2:
                continue
            at = round(dur * 0.4, 2)
            path = str(Path(td) / f"{m.id}.jpg")
            try:
                subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", f"{at}",
                                "-i", ensure_local(m.storage_key, f"src/{m.id}"), "-frames:v", "1", "-vf", "scale=640:-2",
                                "-q:v", "4", "-y", path], check=True, timeout=60)
                out.append((m, Path(path).read_bytes(), max(0.0, at - 1.0)))
            except Exception:
                continue
    for m in imgs[: max(0, limit - len(out))]:
        try:
            im = Image.open(ensure_local(m.storage_key, f"src/{m.id}")).convert("RGB")
            im.thumbnail((640, 640))
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=80)
            out.append((m, buf.getvalue(), 0.0))
        except Exception:
            continue
    if attached:
        order = {m.id: i for i, m in enumerate(attached)}
        out.sort(key=lambda x: order.get(x[0].id, 0))
    return out[:limit]


def _ready_attachments(ctx: Ctx, wait_s: float = 180) -> List[MediaFile]:
    """The owner's attached files, waiting (up to wait_s) for ones that are still being analysed after upload."""
    import time
    ids = ctx.attached()
    if not ids:
        return []
    deadline = time.monotonic() + wait_s
    while True:
        ms = [ctx.db.get(MediaFile, i) for i in ids]
        for m in ms:
            if m is not None:
                ctx.db.refresh(m)
        ms = [m for m in ms if m is not None and m.owner_id == ctx.owner_id]
        if all(m.status in ("ready", "failed") for m in ms) or time.monotonic() > deadline:
            return [m for m in ms if m.status == "ready"]
        time.sleep(2)


def _without_black_bars(ctx: Ctx, m: MediaFile) -> MediaFile:
    """Pictures that come with black bars baked in (a wide photo saved inside a square) get a trimmed copy for the
    video; the original stays as it is."""
    from PIL import Image
    import io
    if m.kind != "image":
        return m
    try:
        im = Image.open(ensure_local(m.storage_key, f"src/{m.id}")).convert("RGB")
    except Exception:
        return m
    w, h = im.size
    small = im.convert("L").resize((max(1, w // 4), max(1, h // 4)))
    sw, sh = small.size
    px = small.load()
    rows = [y for y in range(sh) if sum(px[x, y] for x in range(sw)) / sw > 14]
    cols = [x for x in range(sw) if sum(px[x, y] for y in range(sh)) / sh > 14]
    if not rows or not cols:
        return m
    box = (cols[0] * 4, rows[0] * 4, min(w, (cols[-1] + 1) * 4), min(h, (rows[-1] + 1) * 4))
    if (box[2] - box[0]) * (box[3] - box[1]) > 0.93 * w * h:
        return m
    buf = io.BytesIO()
    im.crop(box).save(buf, "JPEG", quality=92)
    out = _store_bytes(ctx, buf.getvalue(), f"{Path(m.filename).stem[:80]}-trimmed.jpg")
    out.width, out.height = box[2] - box[0], box[3] - box[1]
    return out


def _videos_project(ctx: Ctx) -> str:
    from app.models import Project
    pr = ctx.db.query(Project).filter(Project.owner_id == ctx.owner_id, Project.name == "AI videos",
                                      Project.status != "deleted").first()
    if not pr:
        pr = Project(owner_id=ctx.owner_id, name="AI videos", kind="video",
                     description="Finished videos made by the AI workforce. Open any of them in the editor to change it.")
        ctx.db.add(pr)
        ctx.db.flush()
    return pr.id


def make_video(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    """A finished, rendered MP4 from a brief: scenes with on-screen text over the best-matching clips or photos from
    the owner's library (a brand-colour backdrop where nothing fits), a closing brand card with the logo, then a
    normal render. The timeline stays editable in the video editor."""
    from app.models import RenderJob
    from app.services import jobs, promo
    aspect = promo.aspect_of(p.get("format") or p.get("aspect"), "9:16")
    target = p.get("target_seconds") or p.get("seconds")
    brief = p.get("brief") or ctx.task.instruction
    stills = _library_stills(ctx)
    item = {"seconds": {"type": "number"}, "headline": STR, "sub": STR, "visual": STR, "media": {"type": "integer"},
            "brand_card": {"type": "boolean"}}
    schema = S({"title": STR, "scenes": {"type": "array", "items": S(item)}, "notes": STR})
    chosen = bool(ctx.attached())
    lib = "; ".join(f"{i}: {m.filename} ({m.kind}{f', {round(m.duration_s)}s' if m.kind == 'video' and m.duration_s else ''})"
                    for i, (m, _, _) in enumerate(stills)) or "none"
    ask = ("Plan a short finished promo video as scenes. Use the owner's exact on-screen words when the brief gives them "
           "(keep their wording and punctuation), otherwise write short punchy text: headline up to 8 words, sub optional. "
           f"{f'Total length about {target} seconds. ' if target else 'Keep it 10-20 seconds unless the brief says otherwise (with attached pictures, about 2-3 seconds each). '}"
           "visual = what the scene should show. For each scene set media to the number of the attached still (from the "
           "owner's own library) that genuinely shows what the scene needs; set media to -1 when none really fits (a branded "
           "backdrop is used instead; never pick unrelated footage just to fill the scene). Set brand_card true only for a "
           "closing brand/logo scene and always end with one. Never set media for a picture you judge unsuitable, and never "
           "use personal or family photos of private people in a business advert unless the brief asks for them. "
           "notes: at most three short plain sentences to the owner about what footage would make it better; no plans, "
           "no scene numbers, no instructions to yourself.\n"
           + ("The owner attached these pictures specifically for this video: build the scenes around them, use every one "
              "that reasonably fits (a picture may appear in more than one scene), in an order that tells the story. "
              if chosen else "")
           + f"{'Attached' if chosen else 'Library'} stills: {lib}\nBrief: {brief}")
    r = ctx.ask("Video Producer", ask, schema, images=[b for _, b, _ in stills] or None)
    plan = r["data"]
    def has_picture(s):
        try:
            return 0 <= int(s.get("media", -1)) < len(stills)
        except (TypeError, ValueError):
            return False
    # a scene with no words and no picture would be an empty coloured screen
    scenes_in = [s for s in plan.get("scenes") or [] if (s.get("headline") or s.get("sub") or (has_picture(s) and not s.get("brand_card")))
                 and float(s.get("seconds") or 1) > 0][:12 if chosen else 8]
    if scenes_in and not any(s.get("brand_card") for s in scenes_in[-1:]):
        company = ctx.brand().get("company") or "CoreGrow"
        scenes_in.append({"seconds": 3, "headline": company, "sub": "", "visual": "closing brand card", "media": -1, "brand_card": True})
    if not scenes_in:
        raise ValueError("The AI didn't return any scenes for this video")
    secs = promo.plan_seconds(scenes_in, float(target) if target else None)
    brand = ctx.brand()
    fmt = _ASPECT_FORMAT[aspect]
    logo = ctx.db.query(BrandAsset).filter(BrandAsset.owner_id == ctx.owner_id, BrandAsset.kind == "logo",
                                           BrandAsset.media_file_id.isnot(None)).first()
    logo_id = None
    if logo:
        lm = ctx.db.get(MediaFile, logo.media_file_id)
        logo_id = lm.id if lm and lm.kind == "image" else None
    scenes, used, backdrops, trimmed = [], [], 0, {}
    for n, (s, sec) in enumerate(zip(scenes_in, secs)):
        try:
            idx = int(s.get("media", -1))
        except (TypeError, ValueError):
            idx = -1
        if 0 <= idx < len(stills) and not s.get("brand_card"):
            m, _, at = stills[idx]
            if m.id not in trimmed:
                trimmed[m.id] = _without_black_bars(ctx, m)
            bgm = trimmed[m.id]
            bg_in = min(at, max(0.0, float(m.duration_s or 0) - sec - 0.5)) if m.kind == "video" else 0.0
            scenes.append({**s, "seconds": sec, "bg_id": bgm.id, "bg_kind": bgm.kind, "bg_in": bg_in,
                           "bg_w": bgm.width, "bg_h": bgm.height})
            used.append(m.filename)
        else:
            bg = _store_bytes(ctx, _brand_background(fmt, brand, n + 7), f"video-backdrop-{n + 1}.png")
            scenes.append({**s, "seconds": sec, "bg_id": bg.id, "bg_kind": "image"})
            backdrops += 1
    music = None
    if p.get("music_media_id"):
        mm = ctx.db.get(MediaFile, p["music_media_id"])
        if mm and mm.owner_id == ctx.owner_id and mm.kind == "audio":
            music = {"id": mm.id, "duration_s": mm.duration_s}
    title = (plan.get("title") or "AI video")[:100]
    doc, total = promo.build_document(scenes, aspect, primary=brand["primary"], logo_id=logo_id, music=music, name=title)
    pid = _videos_project(ctx)
    W, H = promo.SIZES[aspect]
    tl = Timeline(project_id=pid, name=title, width=W, height=H, fps=doc.timeline.fps)
    ctx.db.add(tl)
    ctx.db.flush()
    cgproj.apply_document(ctx.db, tl, doc, ctx.owner_id)
    ctx.db.flush()
    full = cgproj.to_document(ctx.db, tl)
    full.export = doc.export
    from app.services import render
    job = RenderJob(project_id=pid, timeline_id=tl.id, settings=full.export.model_dump(), plan=render.plan_export(full),
                    cgproj_snapshot=full.model_dump(), processing={"target": "local", "note": "Rendered by the AI workforce"})
    ctx.db.add(job)
    ctx.db.commit()
    job = jobs.run_render_job(ctx.db, job.id)
    if job.status != "completed" or not job.output_media_id:
        raise RuntimeError(f"The video was built but its render failed: {job.error or job.status}")
    body = (f"{len(scenes)} scenes, {total:.0f}s, {W}x{H}. "
            + (f"Footage from your library: {', '.join(dict.fromkeys(used))}. " if used else "")
            + (f"{backdrops} scene(s) use a brand-colour backdrop because nothing in your library fits. " if backdrops else "")
            + (plan.get("notes") or "")[:400] + " Open it in the video editor to change any text, clip or timing.")
    out = ctx.content("video", title, body.strip(), {"timeline_ids": [tl.id], "project_id": pid, "render_job_id": job.id,
                                                     "scenes": [{k: s.get(k) for k in ("seconds", "headline", "sub", "visual")}
                                                                for s in scenes], "aspect": aspect},
                      media_file_id=job.output_media_id, needs_approval=True)
    return {"content_item_ids": [out.id], "timeline_ids": [tl.id],
            "summary_for_next": {"video": title, "seconds": total, "backdrop_scenes": backdrops}}


def generate_captions(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    tl_id = p.get("timeline_id") or next((t for d in ctx.deps.values() for t in d.get("timeline_ids", [])), None)
    if not tl_id:
        raise ValueError("No timeline to caption")
    tl = ctx.db.get(Timeline, tl_id)
    doc = cgproj.to_document(ctx.db, tl)
    captions = []
    for track in doc.tracks:
        if track.kind != "audio":
            continue
        for c in track.clips:
            m = ctx.db.get(MediaFile, c.media_id)
            src = ensure_local(m.storage_key, f"src/{m.id}")
            with tempfile.TemporaryDirectory() as td:
                wav = str(Path(td) / "a.mp3")
                subprocess.run([get_settings().ffmpeg_path, "-hide_banner", "-loglevel", "error", "-ss", str(c.in_point), "-t",
                                str(c.duration), "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", wav], check=True)
                for seg in llm.transcribe(wav, p.get("language")):
                    if seg["text"]:
                        captions.append(cgproj.Caption(start=round(c.start + seg["start"], 3),
                                                       end=round(c.start + min(seg["end"], c.duration), 3), text=seg["text"]))
        break  # first audio track = dialogue
    doc.captions = sorted(captions, key=lambda x: x.start)
    cgproj.apply_document(ctx.db, tl, doc, ctx.owner_id)
    return {"timeline_ids": [tl.id], "summary_for_next": {"captions": len(captions)}}


def prepare_posts(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    """Opens approval requests for prepared posts. Never publishes."""
    ids = p.get("content_item_ids") or [i for d in ctx.deps.values() for i in d.get("content_item_ids", [])]
    items = ctx.db.query(ContentItem).filter(ContentItem.id.in_(ids), ContentItem.owner_id == ctx.owner_id).all() if ids else []
    opened = []
    for item in items:
        if item.kind not in ("post", "video", "design", "script"):
            continue
        if not ctx.db.query(Approval).filter_by(content_item_id=item.id, status="pending").first():
            request_approval(ctx.db, item, ctx)
            opened.append(item.id)
    return {"content_item_ids": opened, "summary_for_next": {"awaiting_owner_approval": len(opened)},
            "note": "Nothing has been published. Approve items in the Approval Centre, then schedule them."}


def performance_report(ctx: Ctx, p: Dict[str, Any]) -> Dict[str, Any]:
    from app.api.insights import latest_metrics

    agg = latest_metrics(ctx.db, ctx.owner_id, int(p.get("days", 30)))
    if not agg:
        item = ctx.content("report", "Performance report", "No analytics data yet. Connect a social account in Settings and "
                           "publish approved content; metrics are imported from the platforms' official APIs.", {"rows": 0})
        return {"content_item_ids": [item.id], "summary_for_next": {"rows": 0}}
    posts = ctx.db.query(PublishedPost).filter(PublishedPost.status == "published").all()
    schema = S({"headline": STR, "what_worked": STRS, "what_to_improve": STRS, "next_actions": STRS})
    r = ctx.ask("Performance Analyst", f"Analyse these measured metrics (do not invent numbers): {json.dumps(agg)}. "
                f"Published posts: {len(posts)}.", schema)
    item = ctx.content("report", "Performance report", r["data"]["headline"], {"metrics": agg, **r["data"]})
    return {"content_item_ids": [item.id], "summary_for_next": {"metrics": agg}}


AGENTS: Dict[str, Dict[str, Callable[[Ctx, Dict[str, Any]], Dict[str, Any]]]] = {
    "research": {"trending_topics": research_topics, "competitor_analysis": analyse_competitors},
    "strategist": {"video_ideas": video_ideas, "scripts": write_scripts, "captions": platform_captions,
                   "content_calendar": content_calendar},
    "designer": {"thumbnails": design_thumbnails},
    "video_producer": {"footage_feedback": footage_feedback, "auto_edit": auto_edit, "make_video": make_video,
                       "captions": generate_captions},
    "publisher": {"prepare_posts": prepare_posts},
    "analyst": {"performance_report": performance_report},
}
AGENT_NAMES = {"research": "Research Agent", "strategist": "Content Strategist", "designer": "Graphic Designer",
               "video_producer": "Video Producer", "publisher": "Publishing Manager", "analyst": "Performance Analyst"}


# --------------------------------------------------------------------------- orchestrator
PLAN_SCHEMA = S({"summary": STR, "steps": {"type": "array", "items": S({
    "key": STR, "agent": {"type": "string", "enum": list(AGENTS)}, "action": STR, "description": STR,
    "params": {"type": "object"}, "depends_on": STRS})}})


def plan_instruction(db: Session, task: AITask) -> Dict[str, Any]:
    catalogue = {a: list(acts) for a, acts in AGENTS.items()}
    dummy = AgentRun(ai_task_id=task.id, step_key="plan", agent="orchestrator", action="plan")
    ctx = Ctx(db, task, dummy, {})
    r = ctx.ask("AI Orchestrator", (
        "Break the owner's instruction into steps for the available agents. Use only these agent/action pairs: "
        f"{json.dumps(catalogue)}. Use short keys like s1, s2; depends_on lists keys whose output a step needs. "
        "Typical params: research.trending_topics{subject,count,audience}; strategist.video_ideas{count,brief}; "
        "strategist.scripts{brief}; strategist.captions{platforms}; strategist.content_calendar{days,frequency}; "
        "designer.thumbnails{count,format: 'youtube_thumbnail' (16:9), 'story_vertical' (9:16), 'instagram_square' (1:1) or 'instagram_portrait' (4:5)}; video_producer.auto_edit{target_seconds,style,versions: any of 'youtube' (16:9), 'reels_tiktok_shorts' (9:16), 'square_feed' (1:1)}; "
        "video_producer.make_video{brief,target_seconds,format: '9:16', '1:1', '4:5' or '16:9'} makes a FINISHED, rendered "
        "MP4 from a brief: scenes with the owner's on-screen text, cinematic motion and transitions over matching clips or "
        "photos from their library (brand-colour backdrops where nothing fits) and a closing logo card. Use it whenever the "
        "owner asks to create, make or produce a video, promo or advert (pass their full wording, including scene text, as "
        "brief); use auto_edit only to cut their own footage into an edit. Never answer a video request with ideas or "
        "scripts alone. The tools cannot film or generate new realistic footage, so say in the summary when scenes "
        "will use a branded backdrop until the owner adds matching footage. "
        "publisher.prepare_posts{} (this only requests owner approval: publishing is never automatic). "
        + (f"Project context id: {task.project_id}. " if task.project_id else
           "No project is open: footage steps automatically use the project the owner names, else their most recently "
           "opened project with footage, so don't mention linking a project. ")
        + (f"The owner attached {len(ctx.attached())} picture(s)/clip(s) to this task: when they want a video, use "
           "video_producer.make_video, which builds it from exactly those files. " if ctx.attached() else "")
        + "Write the summary to the owner in plain words.\n\nINSTRUCTION: " + task.instruction), PLAN_SCHEMA)
    return {"plan": validate_plan(r["data"]), "tokens": ctx.tokens}


def validate_plan(plan: Dict[str, Any]) -> Dict[str, Any]:
    steps, seen, errors = [], set(), []
    for s in plan.get("steps", []):
        if s.get("agent") not in AGENTS or s.get("action") not in AGENTS[s["agent"]]:
            errors.append(f"dropped unknown step {s.get('agent')}.{s.get('action')}")
            continue
        if s["key"] in seen:
            errors.append(f"duplicate key {s['key']}")
            continue
        seen.add(s["key"])
        steps.append(s)
    keys = {s["key"] for s in steps}
    for s in steps:
        s["depends_on"] = [d for d in s.get("depends_on", []) if d in keys and d != s["key"]]
    # cycle check (Kahn)
    indeg = {s["key"]: len(s["depends_on"]) for s in steps}
    order, ready = [], [k for k, v in indeg.items() if v == 0]
    while ready:
        k = ready.pop(0)
        order.append(k)
        for s in steps:
            if k in s["depends_on"]:
                indeg[s["key"]] -= 1
                if indeg[s["key"]] == 0:
                    ready.append(s["key"])
    if len(order) != len(steps):
        raise ValueError("The plan has circular dependencies")
    by_key = {s["key"]: s for s in steps}
    return {"summary": plan.get("summary", ""), "steps": [by_key[k] for k in order], "warnings": errors}


def create_runs(db: Session, task: AITask, plan: Dict[str, Any]) -> None:
    for s in plan["steps"]:
        db.add(AgentRun(ai_task_id=task.id, step_key=s["key"], agent=s["agent"], action=s["action"],
                        depends_on=s.get("depends_on", []), input={"params": s.get("params") or {}, "description": s.get("description", "")}))
    db.flush()


def execute_task(db: Session, task_id: str) -> AITask:
    task = db.get(AITask, task_id)
    if task.status == "planning":
        try:
            attached = (task.plan or {}).get("attached_media_ids")
            res = plan_instruction(db, task)
            task.plan = {**res["plan"], **({"attached_media_ids": attached} if attached else {})}
            if not res["plan"]["steps"]:
                raise ValueError("The instruction could not be mapped to any agent action")
            create_runs(db, task, res["plan"])
            task.status = "running"
            db.commit()
        except Exception as exc:
            task.status, task.error = "failed", str(exc)
            db.add(Notification(user_id=task.owner_id, kind="error", title="AI task could not be planned", body=str(exc)[:500],
                                link=f"/command?task={task.id}"))
            db.commit()
            return task
    task.status = "running"
    db.commit()
    runs = {r.step_key: r for r in task.runs}
    for key in [s["key"] for s in task.plan.get("steps", [])]:
        run = runs.get(key)
        if not run or run.status == "completed":
            continue
        blocked = [d for d in run.depends_on if runs[d].status != "completed"]
        if blocked:
            run.status, run.error = "skipped", f"Waiting on failed step(s): {', '.join(blocked)}"
            db.commit()
            continue
        run.status, run.started_at, run.error = "running", utcnow(), None
        run.attempts += 1
        db.commit()
        ctx = Ctx(db, task, run, {d: runs[d].output for d in run.depends_on})
        try:
            out = AGENTS[run.agent][run.action](ctx, run.input.get("params", {}))
            run.output, run.status = out, "completed"
        except Exception as exc:
            db.rollback()
            run = db.get(AgentRun, run.id)
            run.status, run.error = "failed", str(exc)[:2000]
        run.tokens_used += ctx.tokens
        run.finished_at = utcnow()
        db.commit()
    statuses = [r.status for r in task.runs]
    task.status = "completed" if all(s == "completed" for s in statuses) else ("failed" if not any(s == "completed" for s in statuses) else "partial")
    done = sum(1 for s in statuses if s == "completed")
    task.summary = f"{done}/{len(statuses)} steps completed." + (" Items needing your approval are in the Approval Centre." if done else "")
    task.error = next((r.error for r in task.runs if r.status == "failed"), None)
    db.add(Notification(user_id=task.owner_id, kind="success" if task.status == "completed" else "warning",
                        title=f"AI task {task.status}: {task.instruction[:80]}", body=task.summary, link=f"/command?task={task.id}"))
    db.commit()
    return task


def reset_failed(db: Session, task: AITask) -> int:
    n = 0
    for r in task.runs:
        if r.status in ("failed", "skipped"):
            r.status, r.error = "pending", None
            n += 1
    if task.status == "failed" and not task.runs:
        task.status = "planning"
        n = 1
    elif n:
        task.status = "running"
    db.commit()
    return n
