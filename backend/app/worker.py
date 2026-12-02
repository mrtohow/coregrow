"""Celery worker. Queues: `video` (analysis/render, CPU/GPU heavy), `ai`, `default`.

Run:  celery -A app.worker worker -Q video,ai,default -c 2            (cloud / server)
      PROCESSING_LOCATION=local celery -A app.worker worker -Q video_local -c 1   (owner's computer)
      celery -A app.worker beat
When CELERY_EAGER=true (local dev/tests without Redis) jobs run inline via `enqueue`.
"""
import threading
from typing import Any

from celery import Celery
from celery.signals import worker_ready

from app.config import get_settings
from app.db import SessionLocal

s = get_settings()
celery_app = Celery("coregrow", broker=s.redis_url or "memory://", backend=None)
celery_app.conf.update(
    task_acks_late=True,  # a crashed worker's job is redelivered (failed-job recovery)
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    task_routes={"app.worker.render_task": {"queue": "video"}, "app.worker.analyse_task": {"queue": "video"},
                 "app.worker.ai_task": {"queue": "ai"}},
    beat_schedule={
        "dispatch-due-posts": {"task": "app.worker.dispatch_due_posts", "schedule": 60.0},
        "sync-analytics": {"task": "app.worker.sync_analytics_task", "schedule": 6 * 3600.0},
        "recover-stuck-jobs": {"task": "app.worker.recover_stuck_jobs", "schedule": 600.0},
    },
    timezone="Europe/London",
)


def _with_db(fn, *args):
    db = SessionLocal()
    try:
        return fn(db, *args)
    finally:
        db.close()


@celery_app.task(name="app.worker.analyse_task")
def analyse_task(media_id: str):
    from app.services.media import analyse_media
    _with_db(analyse_media, media_id)


@celery_app.task(name="app.worker.render_task")
def render_task(job_id: str):
    from app.services.jobs import run_render_job
    _with_db(run_render_job, job_id)


@celery_app.task(name="app.worker.ai_task")
def ai_task(task_id: str):
    from app.agents.workforce import execute_task
    _with_db(execute_task, task_id)


@celery_app.task(name="app.worker.publish_task")
def publish_task(post_id: str):
    from app.services.jobs import publish_post
    _with_db(publish_post, post_id)


@celery_app.task(name="app.worker.dispatch_due_posts")
def dispatch_due_posts():
    from app.services.jobs import due_posts

    def run(db):
        for p in due_posts(db):
            p.status = "queued"
            db.commit()
            publish_task.delay(p.id)
    _with_db(run)


@celery_app.task(name="app.worker.sync_analytics_task")
def sync_analytics_task():
    from app.services.jobs import sync_analytics
    _with_db(sync_analytics)


@celery_app.task(name="app.worker.recover_stuck_jobs")
def recover_stuck_jobs():
    """Re-queue renders whose worker died (no progress for 2h) — up to 3 attempts."""
    from datetime import timedelta
    from app.models import RenderJob, utcnow

    def run(db):
        cutoff = utcnow() - timedelta(hours=2)
        for j in db.query(RenderJob).filter(RenderJob.status == "rendering", RenderJob.updated_at < cutoff).all():
            if j.attempts < 3:
                j.status = "queued"
                db.commit()
                render_task.delay(j.id)
            else:
                j.status, j.error = "failed", "Render stalled 3 times; check worker logs"
                db.commit()
    _with_db(run)


TASKS = {"analyse": analyse_task, "render": render_task, "ai": ai_task, "publish": publish_task}


def enqueue(kind: str, ident: str, background: bool = True, queue: str = None) -> None:
    """Send to Celery, or run inline (in a thread unless background=False) in eager mode.

    `queue` routes renders: `video_local` is consumed only by workers on the owner's computer,
    `video` by cloud workers."""
    task = TASKS[kind]
    if get_settings().celery_eager:
        if background and not get_settings().jobs_synchronous:
            threading.Thread(target=task.run, args=(ident,), daemon=True).start()
        else:
            task.run(ident)
        return
    if queue:
        task.apply_async(args=[ident], queue=queue)
    else:
        task.delay(ident)


@worker_ready.connect
def _register_agent(**_):
    """Each video worker is a processing agent: report hardware + load to the dashboard."""
    from app.services.processing import start_heartbeat
    start_heartbeat()
