import logging
import os
from contextlib import asynccontextmanager
import time
import uuid

import structlog
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import ai, aiedit, auth, content, insights, media, projects, system
from app.config import get_settings

structlog.configure(processors=[structlog.processors.TimeStamper(fmt="iso"), structlog.processors.add_log_level,
                                structlog.processors.JSONRenderer()])
log = structlog.get_logger("coregrow")

s = get_settings()


@asynccontextmanager
async def lifespan(_app):
    """In single-machine mode the API is the processing agent: report this computer's hardware."""
    if s.celery_eager and s.environment != "test":
        from app.services.processing import start_heartbeat
        start_heartbeat()
    yield


app = FastAPI(
    lifespan=lifespan,
    title="CoreGrow API",
    version="1.0.0",
    description="Private AI workforce platform: research, content, design, video editing, approvals and publishing. "
                "We Listen. We Seek the Solution. We Share the Success.",
    docs_url="/docs" if not s.is_production else None,
    redoc_url="/redoc",
    openapi_url="/openapi.json",
)
app.add_middleware(CORSMiddleware, allow_origins=s.frontend_origins, allow_credentials=True,
                   allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"], allow_headers=["*"])


@app.middleware("http")
async def request_context(request: Request, call_next):
    rid = request.headers.get("x-request-id") or uuid.uuid4().hex[:16]
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        log.exception("unhandled_error", request_id=rid, path=request.url.path, method=request.method)
        return JSONResponse({"detail": "Something went wrong on the server. Reference: " + rid}, status_code=500,
                            headers={"x-request-id": rid})
    response.headers["x-request-id"] = rid
    response.headers["x-content-type-options"] = "nosniff"
    response.headers["referrer-policy"] = "same-origin"
    response.headers["x-frame-options"] = "DENY"
    if request.url.path != "/health":
        log.info("request", request_id=rid, method=request.method, path=request.url.path, status=response.status_code,
                 ms=round((time.perf_counter() - start) * 1000, 1))
    return response


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    errors = [{"field": ".".join(str(p) for p in e["loc"][1:]), "message": e["msg"]} for e in exc.errors()][:20]
    return JSONResponse({"detail": "Some fields are invalid", "errors": errors}, status_code=422)


for r in (auth.router, media.router, projects.router, ai.router, aiedit.router, content.router, insights.router, system.router):
    app.include_router(r, prefix=s.api_prefix)


@app.get("/health", tags=["system"])
def health():
    # the desktop app passes its version so the header can show it (none when run as a plain server)
    return {"status": "ok", "service": "coregrow-api", "version": os.environ.get("COREGROW_APP_VERSION") or None}
