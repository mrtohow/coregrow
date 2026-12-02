"""Long-running jobs executed by the worker: rendering, publishing, analytics sync."""
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import (AnalyticsRecord, Approval, BrandAsset, ContentCalendarEntry, ContentItem, MediaFile, Notification,
                        PublishedPost, RenderJob, SocialAccount, utcnow)
from app.publishing.providers import ProviderError, get_provider
from app.security import CredentialVault
from app.services import render
from app.services.cgproj import CgProj
from app.services.storage import ensure_local, get_storage


# --------------------------------------------------------------------------- rendering
def run_render_job(db: Session, job_id: str) -> RenderJob:
    job = db.get(RenderJob, job_id)
    if job is None or job.status in ("completed", "cancelled"):
        return job
    s = get_settings()
    work = Path(s.work_dir) / "render" / job.id
    work.mkdir(parents=True, exist_ok=True)
    job.status, job.progress, job.error, job.started_at = "rendering", 0.0, None, utcnow()
    job.attempts += 1
    db.commit()
    try:
        doc = CgProj(**job.cgproj_snapshot)
        plan = render.plan_export(doc)  # re-validate at render time
        media_paths = {}
        for mid in doc.media_ids():
            m = db.get(MediaFile, mid)
            if m is None:
                raise RuntimeError(f"Media {mid} is missing (deleted?)")
            media_paths[mid] = ensure_local(m.storage_key, f"src/{m.id}")
        lut_paths, lut_inputs = {}, {}
        for t in doc.tracks:
            for c in t.clips:
                ids = [c.props.grade.lut_id] + [e.params.get("lut_id") for e in c.effects if e.type == "lut"]
                for lid in filter(None, ids):
                    ba = db.get(BrandAsset, lid)
                    if ba and ba.media_file_id:
                        lm = db.get(MediaFile, ba.media_file_id)
                        lut_paths[lid] = ensure_local(lm.storage_key, f"lut/{lm.id}")
                        lut_inputs[lid] = (ba.value or {}).get("input_profile")
        name = f"{(doc.project.get('name') or 'render')[:60]}-{plan['width']}x{plan['height']}"
        if plan["upscaled"]:
            name += "-UPSCALED"
        safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in name)
        out = work / (safe + render.output_extension(doc))

        # ---- local hardware: verified GPU encode/decode, RAM budget, threads
        from app.services import hardware
        from app.services.performance import get_performance
        perf = get_performance(db, job_render_owner(db, job))
        want_gpu = (perf.gpu == "auto") if doc.export.gpu is None else bool(doc.export.gpu)
        encoder = None if plan.get("passthrough") else render.pick_encoder(doc.export.codec, want_gpu)
        hwaccel = hardware.hw_decoder(want_gpu and perf.hw_decode) if not plan.get("passthrough") else None
        n_inputs = sum(len(t.clips) for t in doc.tracks if t.kind in ("video", "graphics", "audio"))
        budget = hardware.render_memory_budget(plan["width"], plan["height"], n_inputs, perf.memory_limit_percent)
        if not budget["ok"]:
            raise RuntimeError(budget["reason"])
        threads = perf.max_threads or budget["threads"]
        info = hardware.static_info()
        job.processing = {
            **{k: v for k, v in (job.processing or {}).items() if k in ("target", "note")},  # keep the routing decision
            "agent": info["agent_name"], "location": info["location"], "platform": info["os"],
            "encoder": encoder or "stream copy", "hardware_encoding": bool(encoder and not encoder.startswith(("lib", "prores_ks"))),
            "decoder": hwaccel or "software", "threads": threads or "auto",
            "memory_limit_bytes": budget["limit_bytes"], "estimated_memory_bytes": budget["need_bytes"],
            "gpu": ", ".join(g["name"] for g in info["gpus"]) or None,
        }
        db.commit()

        def progress(f: float, stats: dict = None):
            job.progress = round(f * 0.95, 3)
            if stats:
                job.processing = {**job.processing, "speed_x": stats.get("speed_x"), "fps": stats.get("fps"),
                                  "eta_s": stats.get("eta_s"), "peak_memory_bytes": stats.get("peak_rss_bytes")}
            db.commit()

        def cancelled() -> bool:
            db.refresh(job)
            return job.status == "cancelled"

        def run(enc, hw):
            args = render.build_command(doc, media_paths, plan, str(out), str(work), lut_paths, encoder=enc,
                                        hwaccel=hw, threads=threads, lut_inputs=lut_inputs)
            return render.run_ffmpeg(args, plan["duration_s"], progress, cancelled, budget["limit_bytes"])

        try:
            stats = run(encoder, hwaccel)
        except render.MemoryLimitExceeded:
            raise
        except RuntimeError as exc:
            if "cancelled" in str(exc) or not (job.processing["hardware_encoding"] or hwaccel):
                raise
            # hardware path failed on this footage: fall back to software, and say so
            sw = "libx264" if doc.export.codec == "h264" else "libx265" if doc.export.codec == "hevc" else encoder
            job.processing = {**job.processing, "fallback": f"Hardware {job.processing['encoder']}/{hwaccel or 'sw'} failed "
                              f"({str(exc)[:200]}); re-rendered in software", "encoder": sw, "decoder": "software",
                              "hardware_encoding": False}
            db.commit()
            stats = run(sw, None)
        job.processing = {**job.processing, "speed_x": stats.get("speed_x"), "eta_s": 0,
                          "peak_memory_bytes": stats.get("peak_rss_bytes"), "elapsed_s": stats.get("elapsed_s")}
        job.status, job.progress = "quality_check", 0.96
        db.commit()
        has_audio = bool(render.audio_tracks(doc)) and any(t.clips for t in render.audio_tracks(doc))
        report = render.quality_check(str(out), plan, expect_audio=True)
        report["expected_audio_content"] = has_audio
        report["processing"] = job.processing
        from app.services.media import ingest_file
        m = ingest_file(db, job_render_owner(db, job), str(out), out.name, job.project_id, kind_hint="render")
        m.width, m.height, m.fps, m.duration_s = plan["width"], plan["height"], plan["fps"], plan["duration_s"]
        m.video_codec, m.status = plan["codec"], "ready"
        m.color_profile, m.color_profile_source = "rec709", "metadata"
        m.analysis = {"render_job_id": job.id, "label": plan["label"], "upscaled": plan["upscaled"]}
        srt = out.with_suffix(".srt")
        if srt.exists():
            key = f"renders/{m.owner_id}/{m.id}/{srt.name}"
            get_storage().put_file(str(srt), key, "application/x-subrip")
            m.analysis = {**m.analysis, "subtitles_key": key}
        job.output_media_id = m.id
        job.quality_report = report
        job.status = "completed" if report["passed"] else "failed"
        job.error = None if report["passed"] else "Quality check failed: " + "; ".join(
            f"{c['check']}: {c['detail']}" for c in report["checks"] if not c["passed"])
        job.progress = 1.0
        job.finished_at = utcnow()
        db.add(Notification(user_id=m.owner_id, kind="success" if report["passed"] else "error",
                            title=f"Render {'finished' if report['passed'] else 'failed quality check'}: {plan['label']}",
                            link=f"/video/{job.project_id}"))
        db.commit()
    except Exception as exc:
        db.rollback()
        job = db.get(RenderJob, job_id)
        if job.status != "cancelled":
            job.status, job.error = "failed", str(exc)[:3000]
            job.finished_at = utcnow()
            db.add(Notification(user_id=job_render_owner(db, job), kind="error", title="Render failed", body=job.error[:500],
                                link=f"/video/{job.project_id}"))
        db.commit()
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return job


def job_render_owner(db: Session, job: RenderJob) -> str:
    from app.models import Project

    return db.get(Project, job.project_id).owner_id


# --------------------------------------------------------------------------- publishing
class PublishBlocked(ValueError):
    pass


def assert_publishable(db: Session, item: ContentItem) -> Approval:
    """The approval gate. Every publishing path goes through here."""
    from app.agents.workforce import fingerprint

    ap = (db.query(Approval).filter(Approval.content_item_id == item.id, Approval.status == "approved")
          .order_by(Approval.decided_at.desc()).first())
    if not ap or not ap.decided_by:
        raise PublishBlocked("This content has not been approved by the owner")
    if ap.content_fingerprint != fingerprint(item):
        raise PublishBlocked("The content changed after it was approved; it needs approval again")
    return ap


def publish_post(db: Session, post_id: str) -> PublishedPost:
    post = db.get(PublishedPost, post_id)
    if post is None or post.status in ("published", "cancelled"):
        return post
    item = db.get(ContentItem, post.content_item_id)
    post.attempts += 1
    try:
        assert_publishable(db, item)
        acct = db.get(SocialAccount, post.social_account_id)
        if not acct or acct.status != "connected" or not acct.encrypted_tokens:
            raise ProviderError("The social account is not connected")
        provider = get_provider(post.platform)
        if not provider.available:
            raise ProviderError(f"{provider.display} publishing is not available yet: {provider.requirements}")
        media_id = item.media_file_id
        if not media_id and item.render_job_id:
            media_id = db.get(RenderJob, item.render_job_id).output_media_id
        m = db.get(MediaFile, media_id) if media_id else None
        if not m or m.kind not in ("render", "video"):
            raise ProviderError("No rendered video is attached to this content")
        vault = CredentialVault()
        tokens = provider.refresh(vault.decrypt(acct.encrypted_tokens))
        acct.encrypted_tokens = vault.encrypt(tokens)
        post.status = "uploading"
        db.commit()
        data = item.data or {}
        res = provider.publish(tokens, ensure_local(m.storage_key, f"pub/{post.id}"), {
            "title": data.get("title") or item.title, "description": item.body or data.get("description", ""),
            "tags": [h.lstrip("#") for h in data.get("hashtags", [])], "privacy": data.get("privacy", "private")})
        # Only a platform-confirmed id counts as published.
        post.platform_post_id, post.url = res["platform_post_id"], res.get("url")
        post.status, post.published_at, post.error = "published", utcnow(), None
        item.status = "published"
        db.query(ContentCalendarEntry).filter_by(content_item_id=item.id).update({"status": "published"})
        db.add(Notification(user_id=item.owner_id, kind="success", title=f"Published on {provider.display}", body=item.title,
                            link=post.url))
    except Exception as exc:
        db.rollback()
        post = db.get(PublishedPost, post_id)
        post.status, post.error = "failed", str(exc)[:2000]
        db.add(Notification(user_id=db.get(ContentItem, post.content_item_id).owner_id, kind="error",
                            title=f"Publishing failed ({post.platform})", body=post.error[:500], link="/publishing"))
    db.commit()
    return post


def due_posts(db: Session):
    return db.query(PublishedPost).filter(PublishedPost.status == "scheduled", PublishedPost.scheduled_at <= utcnow()).all()


def sync_analytics(db: Session) -> int:
    n = 0
    today = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    for acct in db.query(SocialAccount).filter_by(status="connected", platform="youtube").all():
        posts = db.query(PublishedPost).filter_by(social_account_id=acct.id, status="published").all()
        ids = [p.platform_post_id for p in posts if p.platform_post_id]
        if not ids:
            continue
        provider = get_provider("youtube")
        vault = CredentialVault()
        tokens = provider.refresh(vault.decrypt(acct.encrypted_tokens))
        acct.encrypted_tokens = vault.encrypt(tokens)
        stats = provider.statistics(tokens, ids)
        for p in posts:
            st = stats.get(p.platform_post_id or "")
            if not st:
                continue
            rec = db.query(AnalyticsRecord).filter_by(published_post_id=p.id, metric_date=today).first()
            if rec is None:
                rec = AnalyticsRecord(owner_id=acct.owner_id, social_account_id=acct.id, published_post_id=p.id,
                                      platform="youtube", metric_date=today)
                db.add(rec)
            rec.views, rec.likes, rec.comments, rec.raw = st["views"], st["likes"], st["comments"], st
            n += 1
    db.commit()
    return n
