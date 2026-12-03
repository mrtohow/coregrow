import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

TMP = Path(tempfile.mkdtemp(prefix="coregrow-test-"))
os.environ.update({
    "ENVIRONMENT": "test",
    "DATABASE_URL": f"sqlite:///{TMP}/test.db",
    "STORAGE_LOCAL_ROOT": str(TMP / "storage"),
    "WORK_DIR": str(TMP / "work"),
    "CELERY_EAGER": "true",
    "JOBS_SYNCHRONOUS": "true",
    "SECRET_KEY": "test-secret-key-for-coregrow-tests-only-0123456789",
    "CREDENTIALS_ENCRYPTION_KEY": "x5Hq3mXPZ0JfQzI6s2iZbQwYB0e3m3bJ3fWgM2sZx1E=",
    "OPENAI_API_KEY": "",
    "UPLOAD_CHUNK_BYTES": str(256 * 1024),
})
os.environ.setdefault("FFMPEG_PATH", shutil.which("ffmpeg") or "ffmpeg")
os.environ.setdefault("FFPROBE_PATH", shutil.which("ffprobe") or "ffprobe")

from fastapi.testclient import TestClient  # noqa: E402

from app.db import Base, SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Profile, User  # noqa: E402
from app.security import hash_password, rate_limiter  # noqa: E402

OWNER = {"email": "info@coregrow.co.uk", "password": "correct-horse-battery-staple"}


def ffmpeg_available() -> bool:
    try:
        subprocess.run([os.environ["FFMPEG_PATH"], "-version"], capture_output=True, check=True)
        return True
    except Exception:
        return False


needs_ffmpeg = pytest.mark.skipif(not ffmpeg_available(), reason="FFmpeg not installed")


@pytest.fixture(autouse=True)
def fresh_db():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    rate_limiter.reset()
    db = SessionLocal()
    u = User(email=OWNER["email"], password_hash=hash_password(OWNER["password"]), role="owner")
    db.add(u)
    db.flush()
    db.add(Profile(user_id=u.id, company="CoreGrow"))
    db.commit()
    db.close()
    yield


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def auth(client):
    r = client.post("/api/v1/auth/login", json=OWNER)
    assert r.status_code == 200, r.text
    return client


def make_clip(path: Path, size="1920x1080", rate="25", seconds=2, pix="yuv420p", tone=440, lavfi_extra=""):
    src = f"testsrc2=s={size}:r={rate}{lavfi_extra}"
    subprocess.run([os.environ["FFMPEG_PATH"], "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", src,
                    "-f", "lavfi", "-i", f"sine=f={tone}:r=48000", "-t", str(seconds), "-c:v", "libx264", "-preset",
                    "ultrafast", "-pix_fmt", pix, "-c:a", "aac", "-shortest", str(path)], check=True)
    return path


def upload(client, path: Path, project_id=None):
    data = path.read_bytes()
    r = client.post("/api/v1/uploads", json={"filename": path.name, "size_bytes": len(data), "project_id": project_id})
    assert r.status_code == 200, r.text
    info = r.json()
    cb = info["chunk_bytes"]
    for i in range(info["total_chunks"]):
        rr = client.put(f"/api/v1/uploads/{info['upload_id']}/chunks/{i}", content=data[i * cb:(i + 1) * cb])
        assert rr.status_code == 200, rr.text
    r = client.post(f"/api/v1/uploads/{info['upload_id']}/complete")
    assert r.status_code == 200, r.text
    return r.json()
