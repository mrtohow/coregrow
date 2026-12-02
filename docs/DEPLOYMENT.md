# Deploying Coregrow AI

**Hostinger:** step-by-step for a download page on Business hosting and the full app on a VPS is in [deploy/hostinger/README.md](../deploy/hostinger/README.md).

## Recommended production layout

| Component | Suggested service |
|---|---|
| Frontend | Vercel, or the `frontend` Docker image (Next.js standalone) behind your reverse proxy |
| API | The `backend` Docker image (uvicorn) on a VM, ECS or Fly.io, behind HTTPS |
| Video workers | A separate machine with a fast disk, plenty of RAM and ideally an NVIDIA GPU. Run `celery -A app.worker worker -Q video -c 1` per GPU |
| AI and default workers | `celery -A app.worker worker -Q ai,default,celery -c 4` |
| Scheduler | Exactly **one** `celery -A app.worker beat` |
| Database | Managed PostgreSQL 15+ (RDS, Supabase, Neon…) |
| Queue | Managed Redis 7 |
| Storage | S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2). Block public access |

The API and all workers must share the same database, Redis and storage bucket.

## Steps

1. **Secrets.** Generate them and keep them in your secret manager, not in git:
   ```bash
   python -c "import secrets;print(secrets.token_urlsafe(64))"                                  # SECRET_KEY
   python -c "from cryptography.fernet import Fernet;print(Fernet.generate_key().decode())"     # CREDENTIALS_ENCRYPTION_KEY
   ```
   Losing `CREDENTIALS_ENCRYPTION_KEY` means every connected social account must be reconnected. Back it up.

2. **Environment** (see `backend/.env.example`):
   ```
   ENVIRONMENT=production
   COOKIE_SECURE=true
   FRONTEND_ORIGINS=["https://app.coregrow.co.uk"]
   PUBLIC_API_URL=https://api.coregrow.co.uk
   DATABASE_URL=postgresql+psycopg://...
   REDIS_URL=redis://...
   CELERY_EAGER=false
   STORAGE_BACKEND=s3
   S3_BUCKET=... S3_ENDPOINT_URL=... S3_REGION=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=...
   OPENAI_API_KEY=...
   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=...
   FRONTEND_URL=https://app.coregrow.co.uk
   EMAIL_BACKEND=smtp
   SMTP_HOST=... SMTP_PORT=587 SMTP_USERNAME=... SMTP_PASSWORD=... SMTP_SECURITY=starttls
   EMAIL_FROM=Coregrow AI <info@coregrow.co.uk>
   PROCESSING_LOCATION=cloud      # on cloud workers; the owner's computer runs with PROCESSING_LOCATION=local
   ```
   In production the API refuses to start in three cases:
   - the default secret key
   - a non-https `FRONTEND_URL`
   - `EMAIL_BACKEND=console`
   Frontend: `NEXT_PUBLIC_API_URL=https://api.coregrow.co.uk`. This is the only frontend variable, and it is not a secret.

   **Cookies across domains.** The session cookie is `SameSite=Lax`, so serve the frontend and API from the same site (for example `app.` and `api.` under one registrable domain).

3. **Database.**
   ```bash
   alembic upgrade head
   python -m app.cli create-owner --email info@coregrow.co.uk     # prompts for the password; nothing is stored in code
   python -m app.cli seed-brand
   ```
   Run `alembic upgrade head` on every deploy, before the new API version starts.

4. **Email (required for Forgot password).**
   1. Use the mailbox provider for coregrow.co.uk: Microsoft 365, Google Workspace, or a transactional service such as Amazon SES, SendGrid or Postmark.
   2. Create an SMTP credential (an app password or API key). Put it in `SMTP_PASSWORD` in your secret manager.
   3. Publish SPF, DKIM and DMARC for the domain so reset emails are not marked as spam.
   4. Run `python -m app.cli send-test-email`, or use **Settings → Account security → Send test email**. Email is reported as *working* only after the server accepts a real message. Until then, password-reset emails are not delivered, and the app says so.

5. **The owner's computer (local processing agent).**
   1. Install Python, FFmpeg 6+ and the backend, the same as the quick start.
   2. With `PROCESSING_LOCATION=local`, run `celery -A app.worker worker -Q video_local -c 1` with the production `DATABASE_URL`, `REDIS_URL` and storage settings. It sends a heartbeat every 10 s.
   3. Renders go to it while it is online. With `local_first`, the cloud `video` queue is used only when it isn't online.
   4. FFmpeg builds:
      - Windows with NVIDIA: use a build with `--enable-nvenc --enable-cuda` (the gyan.dev "full" build).
      - AMD: `--enable-amf`.
      - Intel: `--enable-libvpl`.
      - macOS: the standard build includes VideoToolbox.
   5. Check **Hardware** in the app. Every encoder shown has passed a real test on that machine.

6. **FFmpeg.** The Docker image installs Debian's FFmpeg.
   - For GPU encoding, build FFmpeg with `--enable-nvenc` (or use an NVIDIA CUDA base image) and set `GPU_ENCODING=true`.
   - Check what the server found under **Settings → System**.
   - HEVC and ProRes need `libx265` and `prores_ks`, which ship with standard builds.

7. **YouTube.**
   1. In Google Cloud, enable *YouTube Data API v3*.
   2. Create an OAuth client of type *Web application* with the redirect URI `https://api.coregrow.co.uk/api/v1/social/youtube/callback`.
   3. Add the scopes `youtube.upload` and `youtube.readonly`.

   Until Google verifies the app, uploads are forced to private. Connect the account in **Settings → Social accounts**.

8. **Storage sizing.**
   - 4K XAVC S-I 10-bit runs at about 240 GB per hour of footage. XAVC HS is about 30–70 GB per hour.
   - Set `STORAGE_QUOTA_BYTES` and `MAX_UPLOAD_BYTES` to fit.
   - Uploads are chunked and resumable. Make sure your proxy allows request bodies of at least `UPLOAD_CHUNK_BYTES` (16 MB by default). In nginx, use `client_max_body_size 32m;`.

9. **Backups.**
   - Database: use point-in-time recovery from your managed provider. `python -m app.cli backup-db <path>` covers SQLite installs.
   - Bucket: enable versioning on the storage bucket.
   - Timelines: every save and autosave is a server-side version (autosaves pruned to the latest 50, 300 in all). `.cgproj` export/import gives offline backups and restores.

## Operations

- **Health:** `GET /health` (no auth) and `GET /api/v1/system/status` (signed in). The status endpoint reports the database, Redis, FFmpeg, encoders, OpenAI and storage.
- **Logs:** structured JSON on stdout. Every request carries an `X-Request-ID`.
- **Audit log:** owner-only, under **Settings → Audit log**. It records sign-ins, approvals, publishes, deletions and connections.
- **Stuck jobs:** beat re-queues renders and agent tasks that stop reporting progress.
- **Rate limits:** login and expensive endpoints are rate-limited per user and per IP. The limits are shared across instances through Redis.

## Untested deployment paths

These are written but have not yet been exercised end to end:

- Postgres, Redis and Celery workers (development used SQLite with in-process jobs)
- The Docker images
- S3 storage
- NVENC / AMF / QSV / VAAPI encoders on real Windows/Linux hardware (VideoToolbox on macOS is tested)
- Real SMTP delivery from info@coregrow.co.uk (tested against a local SMTP server only)
- Live OpenAI calls
- Live YouTube publishing

Run through the [README test checklist](../README.md#tests) on staging, then upload, render, approve and publish one private YouTube video before going live.
