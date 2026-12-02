"""Processing agents and render routing (local computer first, cloud only when needed or chosen).

Every process that does video work (the API in single-machine mode, or each Celery video worker)
registers itself as a ProcessingAgent and sends a heartbeat with its hardware and live load. The
owner's own computer runs as a *local* agent (PROCESSING_LOCATION=local) — that is the secure
local processing agent the browser cannot be: it reads the GPU, RAM and disks directly.

Routing (owner setting `processing`):
* local_first — render on an online local agent; use a cloud worker only if no local agent is online.
* local_only  — wait for a local agent (the job stays queued until the owner's computer is online).
* cloud       — render on cloud workers (explicitly selected by the owner).
"""
import logging
import threading
from datetime import timedelta
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import ProcessingAgent, utcnow

log = logging.getLogger("coregrow.processing")
_started = threading.Event()

QUEUE = {"local": "video_local", "cloud": "video"}


def heartbeat(db: Session, include_accel: bool = True) -> ProcessingAgent:
    from app.services import hardware
    info = hardware.static_info()
    loc = get_settings().processing_location
    a = db.query(ProcessingAgent).filter_by(hostname=info["hostname"], location=loc).first()
    if a is None:
        a = ProcessingAgent(hostname=info["hostname"], location=loc, name=info["agent_name"])
        db.add(a)
    a.name = info["agent_name"]
    a.platform = info["os"]
    a.hardware = {**info, "acceleration": hardware.acceleration() if include_accel else (a.hardware or {}).get("acceleration")}
    a.metrics = hardware.live_metrics()
    a.last_seen_at = utcnow()
    db.commit()
    return a


def _aware(dt):
    from datetime import timezone
    return dt.replace(tzinfo=timezone.utc) if dt is not None and dt.tzinfo is None else dt


def online_agents(db: Session) -> List[ProcessingAgent]:
    window = timedelta(seconds=max(get_settings().agent_heartbeat_seconds * 3, 30))
    now = utcnow()
    return [a for a in db.query(ProcessingAgent).all() if now - _aware(a.last_seen_at) <= window]


def choose_target(db: Session, preference: str) -> Tuple[str, Optional[str], str]:
    """Return (location, agent name, explanation) for a new render."""
    s = get_settings()
    if s.celery_eager:
        # single-machine mode: this process is the only agent
        loc = s.processing_location
        from app.services.hardware import static_info
        name = static_info()["agent_name"]
        if preference == "cloud" and loc == "local":
            return loc, name, "No cloud workers are configured; rendering on this computer."
        return loc, name, f"Rendering on {'this computer' if loc == 'local' else 'the cloud server'} ({name})."
    agents = online_agents(db)
    local = [a for a in agents if a.location == "local"]
    cloud = [a for a in agents if a.location == "cloud"]
    if preference == "cloud":
        return "cloud", cloud[0].name if cloud else None, (
            "Rendering on cloud workers (selected in Hardware settings)." if cloud else
            "Queued for cloud workers; none is online yet.")
    if local:
        return "local", local[0].name, f"Rendering on your computer ({local[0].name})."
    if preference == "local_only":
        return "local", None, "Waiting for your computer: no local processing agent is online."
    return "cloud", cloud[0].name if cloud else None, "No local agent is online, so this render uses cloud workers."


def _loop():
    from app.db import SessionLocal
    s = get_settings()
    first = True
    while True:
        db = SessionLocal()
        try:
            heartbeat(db, include_accel=first)
            first = False
        except Exception as exc:  # never let monitoring take the app down
            log.warning("agent heartbeat failed: %s", exc)
        finally:
            db.close()
        threading.Event().wait(s.agent_heartbeat_seconds)


def start_heartbeat() -> None:
    """Start the background heartbeat once per process."""
    if _started.is_set():
        return
    _started.set()
    threading.Thread(target=_loop, name="agent-heartbeat", daemon=True).start()


def agent_out(a: ProcessingAgent) -> Dict[str, Any]:
    window = timedelta(seconds=max(get_settings().agent_heartbeat_seconds * 3, 30))
    return {"id": a.id, "name": a.name, "hostname": a.hostname, "location": a.location, "platform": a.platform,
            "hardware": a.hardware, "metrics": a.metrics, "last_seen_at": a.last_seen_at,
            "online": utcnow() - _aware(a.last_seen_at) <= window}
