"""Entry point used by the Coregrow AI desktop app (also the PyInstaller target).

The desktop app starts this process and passes:
  COREGROW_DATA_DIR   folder for the database, original media, proxies, renders and settings
  COREGROW_API_PORT   port to listen on (127.0.0.1 only)
  COREGROW_WEB_ORIGIN origin of the desktop UI (for CORS and email links)
  FFMPEG_PATH / FFPROBE_PATH  bundled FFmpeg

On first run it creates `<data>/.env` with freshly generated secrets. The owner can edit that file
(SMTP for password-reset email, OPENAI_API_KEY, ...) and restart the app. Nothing secret is stored in code.
"""
import os
import secrets
import sys
from pathlib import Path


def _bundle_dir() -> Path:
    # PyInstaller unpacks data files under sys._MEIPASS; from source it is the backend folder
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))


def _first_run_env(data: Path) -> None:
    env = data / ".env"
    if env.exists():
        return
    from cryptography.fernet import Fernet
    env.write_text(
        "# Coregrow AI desktop settings. Edit, then quit and reopen the app.\n"
        "# Generated on first run. Keep this file private; back it up with the rest of this folder.\n"
        f"SECRET_KEY={secrets.token_urlsafe(64)}\n"
        f"CREDENTIALS_ENCRYPTION_KEY={Fernet.generate_key().decode()}\n"
        "\n# ---- AI (optional)\nOPENAI_API_KEY=\n"
        "\n# ---- Email: needed for Forgot password. Until set and tested, reset emails go to the outbox folder only.\n"
        "EMAIL_BACKEND=console\nEMAIL_FROM=Coregrow AI <info@coregrow.co.uk>\n"
        "SMTP_HOST=\nSMTP_PORT=587\nSMTP_USERNAME=\nSMTP_PASSWORD=\nSMTP_SECURITY=starttls\n"
        "\n# ---- Hardware\nGPU_ENCODING=true\nHW_DECODING=true\nRENDER_MEMORY_LIMIT_PERCENT=70\n",
        encoding="utf-8")
    try:
        env.chmod(0o600)
    except OSError:
        pass


def _no_console_windows() -> None:
    """Windows: the server runs without a console, so every FFmpeg / PowerShell / nvidia-smi call would
    pop up a black window. Start all child processes with CREATE_NO_WINDOW instead."""
    if os.name != "nt":
        return
    import subprocess
    base = subprocess.Popen

    class _Hidden(base):
        def __init__(self, *args, **kwargs):
            kwargs["creationflags"] = kwargs.get("creationflags", 0) | 0x08000000  # CREATE_NO_WINDOW
            super().__init__(*args, **kwargs)

    subprocess.Popen = _Hidden


def main() -> None:
    _no_console_windows()
    data = Path(os.environ.get("COREGROW_DATA_DIR") or Path.home() / "CoregrowAI").expanduser()
    for sub in ("storage", "work", "logs"):
        (data / sub).mkdir(parents=True, exist_ok=True)
    _first_run_env(data)
    os.chdir(data)  # settings read ./.env from here

    port = int(os.environ.get("COREGROW_API_PORT", "47800"))
    web = os.environ.get("COREGROW_WEB_ORIGIN", "http://127.0.0.1:47801")
    # paths and wiring are owned by the app, not the user-editable .env
    os.environ.update({
        "DESKTOP_MODE": "true", "ENVIRONMENT": "development", "CELERY_EAGER": "true", "PROCESSING_LOCATION": "local",
        "DATABASE_URL": f"sqlite:///{(data / 'coregrow.db').as_posix()}",
        "STORAGE_BACKEND": "local", "STORAGE_LOCAL_ROOT": str(data / "storage"), "WORK_DIR": str(data / "work"),
        "FRONTEND_ORIGINS": f'["{web}"]', "FRONTEND_URL": web, "PUBLIC_API_URL": f"http://127.0.0.1:{port}",
    })

    from alembic import command
    from alembic.config import Config
    cfg = Config()
    cfg.set_main_option("script_location", str(_bundle_dir() / "alembic"))
    command.upgrade(cfg, "head")  # safe on every start; backs nothing out

    import uvicorn
    from app.main import app
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
