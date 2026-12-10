from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agents import llm, workforce
from app.api.common import get_owned, ser
from app.db import get_db
from app.deps import audit, current_user, require_role
from app.models import AITask, MediaFile, Project, User
from app.worker import enqueue

router = APIRouter(prefix="/ai", tags=["ai"])


class StepIn(BaseModel):
    key: str = Field(min_length=1, max_length=40)
    agent: str
    action: str
    params: Dict[str, Any] = {}
    depends_on: List[str] = []
    description: str = ""


class TaskIn(BaseModel):
    instruction: str = Field(min_length=3, max_length=8000)
    project_id: Optional[str] = None
    steps: Optional[List[StepIn]] = None  # explicit plan (module pages) — skips LLM planning
    media_ids: Optional[List[str]] = Field(None, max_length=30)  # pictures/clips the owner attached for this task


def task_out(t: AITask) -> dict:
    d = ser(t)
    d["runs"] = [ser(r) for r in t.runs]
    total = len(t.runs) or 1
    d["progress"] = round(sum(1 for r in t.runs if r.status in ("completed", "failed", "skipped")) / total, 3) if t.runs else 0
    return d


@router.get("/agents")
def agents():
    return {"configured": llm.is_configured(),
            "agents": [{"id": a, "name": workforce.AGENT_NAMES[a], "actions": list(acts)} for a, acts in workforce.AGENTS.items()]}


@router.post("/tasks", status_code=202)
def create_task(body: TaskIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    if body.project_id:
        get_owned(db, Project, body.project_id, user.id)
    attached = []
    for mid in dict.fromkeys(body.media_ids or []):
        m = db.get(MediaFile, mid)
        if not m or m.owner_id != user.id or m.kind not in ("image", "video"):
            raise HTTPException(400, "An attached file isn't one of your pictures or videos")
        attached.append(m.id)
    t = AITask(owner_id=user.id, project_id=body.project_id, instruction=body.instruction, status="planning",
               plan={"attached_media_ids": attached} if attached else {})
    db.add(t)
    db.flush()
    if body.steps:
        try:
            plan = workforce.validate_plan({"summary": "Direct request", "steps": [s.model_dump() for s in body.steps]})
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        if not plan["steps"]:
            raise HTTPException(400, "; ".join(plan["warnings"]) or "No valid steps")
        t.plan = {**plan, **({"attached_media_ids": attached} if attached else {})}
        workforce.create_runs(db, t, plan)
        t.status = "running"
    audit(db, request, user.id, "ai.task_create", "ai_task", t.id)
    db.commit()
    enqueue("ai", t.id)
    return task_out(t)


@router.get("/tasks")
def list_tasks(limit: int = 30, db: Session = Depends(get_db), user: User = Depends(current_user)):
    ts = db.query(AITask).filter_by(owner_id=user.id).order_by(AITask.created_at.desc()).limit(min(limit, 100)).all()
    return [task_out(t) for t in ts]


@router.get("/tasks/{tid}")
def get_task(tid: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    return task_out(get_owned(db, AITask, tid, user.id))


@router.post("/tasks/{tid}/retry", status_code=202)
def retry_task(tid: str, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    t = get_owned(db, AITask, tid, user.id)
    if t.status not in ("failed", "partial"):
        raise HTTPException(409, "Only failed or partially completed tasks can be retried")
    if not workforce.reset_failed(db, t):
        raise HTTPException(409, "Nothing to retry")
    enqueue("ai", t.id)
    return task_out(t)


@router.delete("/tasks/{tid}")
def delete_task(tid: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Remove a task from the history. What it created (research, scripts, designs...) stays in its own page."""
    t = get_owned(db, AITask, tid, user.id)
    if t.status in ("planning", "running"):
        raise HTTPException(409, "This task is still running. Wait for it to finish, then delete it.")
    audit(db, request, user.id, "ai.task_delete", "ai_task", t.id)
    db.delete(t)
    db.commit()
    return {"deleted": True}
