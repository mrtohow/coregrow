# Coregrow AI

A private AI digital workforce for Coregrow. It covers research, content strategy, design, a professional video editor with Sony S-Log3 support, an approval-gated publishing pipeline and analytics. Everything runs under one owner's control.

> *We Listen. We Seek the Solution. We Share the Success.*

| Module | Route | Status |
|---|---|---|
| Dashboard | `/` | Working |
| AI Command Centre | `/command` | Working. AI agents need `OPENAI_API_KEY` |
| Research Agent | `/research` | Needs `OPENAI_API_KEY` (uses OpenAI web search, with sources) |
| Content Strategist | `/content` | Needs `OPENAI_API_KEY`. Manual writing works without it |
| Graphic Design Studio | `/design` | Templates render without AI. AI imagery needs `OPENAI_API_KEY` |
| **Coregrow Video Editor** | `/video` | Working end to end with FFmpeg (see below) |
| Content Calendar | `/calendar` | Working |
| Approval Centre | `/approvals` | Working. Only the owner can approve |
| Publishing Manager | `/publishing` | YouTube implemented (needs Google OAuth credentials). Other platforms marked *not available yet* |
| Performance Analyst | `/analytics` | Imports YouTube statistics after publishing. The AI report needs `OPENAI_API_KEY` |
| Brand Library | `/brand` | Working (colours, voice, logos, LUTs with a declared input profile) |
| Settings & Admin | `/settings` | Working (profile, password, social accounts, system status, audit log) |

## Stack

- **Backend:** Python 3.9+, FastAPI, SQLAlchemy 2, Alembic, PostgreSQL (SQLite for local dev and tests), Redis, Celery, FFmpeg/ffprobe, OpenAI API.
- **Frontend:** Next.js 15 (App Router), React 19, TypeScript, Tailwind.
- **Auth:** email and password (bcrypt), a JWT in an httpOnly cookie, and RBAC (`viewer < editor < admin < owner`). OAuth tokens are encrypted at rest with Fernet.
- **Storage:** local disk or any S3-compatible bucket. Originals are write-once.

## Desktop app (recommended for the owner's computer)

`desktop/` packages everything into a desktop app for **macOS (.dmg) and Windows (Setup .exe) from one codebase**: the server, web UI and FFmpeg, all running locally on your GPU. There is no terminal and no separate install. On first run you create the owner account. GitHub Actions builds all installers (`.github/workflows/desktop.yml`). See [desktop/README.md](desktop/README.md).

## Quick start (local, no Docker)

You need Python 3.9+, Node 20+ and FFmpeg 6+ (7+ recommended) on PATH.

```bash
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
cp .env.example .env        # fill in SECRET_KEY and CREDENTIALS_ENCRYPTION_KEY (commands are in the file)
alembic upgrade head
python -m app.cli create-owner info@coregrow.co.uk   # prompts twice for a password (min 12 chars); never stored in code
python -m app.cli seed-brand
uvicorn app.main:app --port 8000
```

```bash
cd frontend
npm install
cp .env.example .env.local  # NEXT_PUBLIC_API_URL=http://localhost:8000
npm run dev                 # http://localhost:3000
```

With `CELERY_EAGER=true` (the default), background jobs run in-process, so you don't need Redis. The API process on your computer is then also the **local processing agent**: it detects the GPU, tests hardware encoders/decoders, and does renders, proxies, waveforms and analysis on your own hardware (see **Hardware** in the app). For production, set `CELERY_EAGER=false` and run the workers (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).

### With Docker

```bash
cp backend/.env.example backend/.env   # set secrets
docker compose up --build
docker compose exec api alembic upgrade head
docker compose exec api python -m app.cli create-owner you@company.com
```

## Tests

```bash
cd backend && pytest -q            # 39 tests; FFmpeg tests skip if ffmpeg is not on PATH
cd frontend && npm test            # timeline editing logic
cd frontend && npx tsc --noEmit && npm run build
```

The suites cover real 4K and HD renders with post-render quality checks, refusal of fake 4K, S-Log3 maths and Sony XML detection, resumable uploads, `.cgproj` round-trips, the approval-fingerprint gate, agent dependency handling, and honest failure when AI is not configured.

## API documentation

While the API is running:

- Swagger UI: `http://localhost:8000/docs`
- ReDoc: `http://localhost:8000/redoc`
- OpenAPI JSON: `http://localhost:8000/openapi.json`

All endpoints live under `/api/v1`.

## Local hardware, timeline and accounts

**Local processing.** A browser cannot access your GPU, so heavy work runs in a *local processing agent*: the Coregrow API/worker on the owner's Mac or Windows PC.
- In single-machine mode the API itself is the agent. In distributed mode run `celery -A app.worker worker -Q video_local` on your computer.
- The agent detects GPUs (vendor, model, VRAM) using `system_profiler`/`ioreg` on macOS, `nvidia-smi` and CIM on Windows, and `lspci` on Linux.
- Every hardware encoder (NVENC, AMF, Quick Sync, VideoToolbox, VAAPI) and every hardware decoder is checked with a real test encode or decode before it is used. The best one is chosen automatically. If a hardware render fails on particular footage, it is re-rendered in software and the render records why.
- RAM:
  - Each render gets a memory budget. If it won't fit, threads are reduced first, then the render is refused with a clear message.
  - A watchdog stops FFmpeg if its process tree grows past the owner's limit.
- Renders go to the local queue (`video_local`) first. They go to the cloud (`video`) only when no local agent is online (`local_first`) or when the owner picks *Cloud*. Set this in **Hardware → Performance settings**, or per render in Export.
- The **Hardware** page shows, live:
  - GPU, CPU, RAM and disk use, plus temperature where the OS exposes it
  - tested acceleration
  - render speed, fps and ETA
  - processing agents

**Timeline (.cgproj v2).**
- Unlimited V/A tracks plus text/subtitle, graphics/overlay and adjustment (effects) tracks. Tracks have lock, hide, mute, solo, rename, group and reorder.
- Drag media from the media panel onto the timeline and tracks are created automatically:
  - A video lands on a free picture track, with its embedded audio on an audio track at the same start.
  - The owner chooses whether embedded audio is *attached* (linked clips move, trim and change speed together), a *separate* clip, or *left out*. ⌘L unlinks or relinks.
  - An audio file gets its own audio track with a waveform.
- The first video sets the sequence (resolution and exact frame rate). It can be changed at any time, and footage is never converted on import.
- Editing:
  - Clips: trim, split, ripple delete, copy/paste/duplicate, cross-track moves, magnetic snapping, zoom.
  - Audio: speed/slow motion (pitch-preserving), gain, 3-band EQ, noise reduction, fades, volume keyframes, ducking under a dialogue track.
  - Picture: PiP/transform/opacity keyframes, rectangle/ellipse masks with feather, grading, adjustment layers.
- Autosave runs every 15 s by default (configurable).
  - Every save is a server-side version. Restoring creates a new version, so nothing is lost.
  - Unsaved edits are mirrored in the browser for crash recovery.
  - Recent projects open first. `.cgproj` download/import is the offline backup.
- Proxies (540/720/1080p) are made for heavy footage and played in the editor. Exports always render from the originals.

**Accounts.**
- The owner account is created with the CLI. Passwords are never in source code.
- Sessions are server-side: sign out really ends them. You can list sessions and revoke them one by one or all others at once.
- Forgot password:
  - The email has a single-use link that expires after 30 minutes. The token travels in the URL fragment and only its SHA-256 is stored.
  - Requesting a new link invalidates older ones.
  - The reply is the same whether or not the address exists.
  - Requests are rate-limited per IP and per account.
  - All sessions are signed out on reset, and a confirmation email is sent.
- Email verification and password change are also available. Security events go to the audit log.
- Email only counts as working after a real delivery. **Settings → Account security** shows the backend and the last delivery or failure, and has a *Send test email* button.

CLI: `create-owner`, `set-password`, `set-owner-email`, `send-test-email`, `seed-brand`, `backup-db`.

## Architecture

```
frontend (Next.js) ──cookie──▶ FastAPI /api/v1 ──▶ PostgreSQL
                                   │  └─▶ object storage (originals/, proxies/, renders/)
                                   └─▶ Redis ─▶ Celery workers: video_local (owner's computer: GPU, heartbeats)
                                                · video (cloud, only when chosen) · ai (OpenAI) · default
                                                Celery beat: due posts · analytics sync · stuck-job recovery
```

| Path | Purpose |
|---|---|
| `backend/app/services/color.py` | S-Log3 / S-Gamut3(.Cine) → Rec.709 maths, generated 33³ LUTs |
| `backend/app/services/probe.py` | ffprobe and Sony NonRealTimeMeta XML parsing |
| `backend/app/services/analysis.py` | Footage analysis: exposure (IRE), focus, shots, audio loudness |
| `backend/app/services/cgproj.py` | `.cgproj` project format (validated, versioned) |
| `backend/app/services/render.py` | Export planning, FFmpeg graph, encoders, quality check |
| `backend/app/services/autoedit.py` | Best-shot selection, beat-synced cuts, social versions |
| `backend/app/agents/workforce.py` | The agents, planner and runner |
| `backend/app/services/hardware.py` | GPU/CPU/RAM/disk detection, tested HW encoders/decoders, memory budget |
| `backend/app/services/processing.py` | Processing agents, heartbeats, local-first routing |
| `backend/app/services/email.py` | SMTP / dev outbox delivery, recorded results, templates |
| `backend/app/services/jobs.py` | Render jobs, the publish gate (`assert_publishable`), analytics |
| `backend/app/publishing/providers.py` | Official platform APIs (YouTube) |
| `frontend/components/editor/` | Video editor UI (timeline, preview, inspector, export) |
| `frontend/lib/cgproj.ts` | Pure, tested timeline edit operations |

## Rules the code enforces

These are rules in code, not guidelines:

1. **Originals are never modified.** They are stored under `originals/` as read-only, overwrites are refused, and they are de-duplicated by SHA-256. Edits live in `.cgproj` documents.
2. **No blind LUTs.** The colour transform is chosen from the clip's identified profile:
   - Sony XML metadata or sidecar is used first, then owner confirmation.
   - "Looks like log" is only a *suspicion* shown to the owner. It is never applied on its own.
   - Brand LUTs must declare their input profile.
3. **No fake 4K.** An export that would enlarge any clip is refused unless *Allow upscaling* is ticked, and then the output is labelled `UPSCALED`. "Native 4K" is shown only when no clip is enlarged. Source and export resolutions, bitrate and estimated size are shown before rendering.
4. **Every render is checked.** ffprobe verifies resolution, frame rate, codec, colour tags, duration, the audio stream and black frames. Failures are shown.
5. **Nothing is published without owner approval.**
   - Approval binds to a fingerprint of the exact content, so editing approved content needs a fresh approval.
   - Only the `owner` role can approve.
   - No agent can publish.
6. **A post is "published" only when the platform returns a post id.** Analytics are imported from the platform, never estimated.
7. **No pretend integrations.** If OpenAI or a platform is not configured, the UI and API say so and the action fails clearly.

## What is and isn't connected

| Item | State |
|---|---|
| FFmpeg pipeline (probe, analysis, proxies, LUTs, H.264/HEVC/ProRes export, QC) | Tested locally with FFmpeg 7/9 |
| SQLite + in-process jobs | Tested |
| PostgreSQL + Redis + Celery workers | Code paths written; **not yet run against real Postgres/Redis** |
| Hardware detection + VideoToolbox encode/decode (macOS, Intel Iris Plus) | **Tested** on a real Mac: GPU detected, 4K render used VideoToolbox |
| NVIDIA NVENC/CUDA, AMD AMF, Intel QSV on Windows, VAAPI on Linux | Code paths written and self-testing; **not yet run on that hardware** |
| GPU / CPU temperatures | Shown where the OS exposes them (nvidia-smi, Linux sensors). **macOS shows none** (needs privileged tools) |
| Voice/music separation | **Not implemented** (says so in the inspector) |
| Email (password reset, verification) | Tested against a real SMTP test server and the dev outbox. **SMTP for info@coregrow.co.uk is not configured: reset emails will not reach a real inbox until it is** |
| OpenAI agents | Implemented. **Need `OPENAI_API_KEY`; not yet tested against the live API** |
| YouTube publishing and statistics | Implemented with the official Data API v3. **Needs Google OAuth credentials; not yet tested live** |
| TikTok, Instagram, Facebook, LinkedIn | Not implemented. Each needs a platform app review first (requirements are listed in Settings) |
| Desktop app, macOS Intel | **Built and tested on a real Mac**: install, first-run setup, GPU render, clean quit. Unsigned |
| Desktop app, Windows + macOS Apple Silicon | Same code, with an automatic GitHub build, tests and smoke test. **Not yet built or run on those machines** |
| Multi-user teams | Future work. The data model is per-owner with RBAC roles ready |

## Licence

Private, owned by Coregrow. Not for redistribution.
