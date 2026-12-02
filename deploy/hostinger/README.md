# Coregrow AI on Hostinger

| What | Where it runs | Address (example) |
|---|---|---|
| **Download page** for the Mac and Windows apps | Your **Business web hosting** plan | `https://coregrow.co.uk/download/` |
| **Coregrow AI online** (the full app in a browser) | A **Hostinger VPS** (separate plan) | `https://app.coregrow.co.uk` + `https://api.coregrow.co.uk` |

Why two places: Coregrow's server needs Python, FFmpeg, PostgreSQL, Redis and background workers. Hostinger only
allows those on a VPS. Business web hosting serves websites and simple Node.js apps, which is exactly right for the
download page.

All commands below run on your Mac, in the `coregrow-ai` folder, unless they say *on the VPS*.

---

## A. Download page (Business hosting)

1. **Get the installers.** GitHub Actions builds them on every push to `main` (workflow *Desktop app*). Download the
   latest run's files:
   ```bash
   gh run download --repo <you>/coregrow-ai --dir deploy/hostinger/out/installers
   ```
2. **Build the page:**
   ```bash
   node deploy/hostinger/make-download-site.mjs --from deploy/hostinger/out/installers --web-app-url https://app.coregrow.co.uk
   ```
   Leave out `--web-app-url` until the VPS (part B) is live. Any installer that's missing shows as *Not available yet*.
3. **Upload.** In hPanel → **Websites** → coregrow.co.uk → **File manager** → `public_html`:
   - create a folder called `download`
   - upload **everything inside** `deploy/hostinger/out/download/` into it, including the hidden `.htaccess`
     (it makes the installers download instead of opening).
   If the browser upload rejects the large installers, use FTP instead (hPanel → **Files → FTP accounts**, then an FTP
   app such as FileZilla).
4. Open `https://coregrow.co.uk/download/`. A new version = repeat steps 1–3 (overwrite the files).

The apps aren't code-signed yet, so the page tells people how to open them the first time (Mac: *Privacy & Security
→ Open Anyway*; Windows: *More info → Run anyway*). Signing needs an Apple Developer account (about £79/year) and a
Windows code-signing certificate.

---

## B. Coregrow AI online (VPS)

### 1. Get a VPS
hPanel → **VPS** → buy a plan. Video rendering is heavy and a VPS has no graphics card, so choose
**at least 4 vCPU / 16 GB RAM** (e.g. KVM 4); KVM 2 works for light use. Disk holds all uploaded media.
- Operating system: **Ubuntu 24.04 with Docker** (any Ubuntu 22.04/24.04 works; the script installs Docker).
- Set a strong **root password** (and add your SSH key if you have one). Note the VPS **IP address**.

### 2. Point the names at the VPS
hPanel → **Domains** → coregrow.co.uk → **DNS / Nameservers** → add two **A** records:

| Type | Name | Points to |
|---|---|---|
| A | `app` | your VPS IP |
| A | `api` | your VPS IP |

Leave the existing records (website, email) alone.

### 3. Prepare email (for "Forgot password")
If info@coregrow.co.uk is a Hostinger mailbox: hPanel → **Emails** → check the mailbox exists and that you know its
password. The installer asks for it (hidden) and sends a test email. Server: `smtp.hostinger.com`, port `465`, `ssl`.

### 4. Upload and install
```bash
git archive --format=tar.gz -o deploy/hostinger/out/coregrow-server.tar.gz HEAD
scp deploy/hostinger/out/coregrow-server.tar.gz root@VPS_IP:/root/
ssh root@VPS_IP
```
*On the VPS:*
```bash
mkdir -p /opt/coregrow && tar -xzf /root/coregrow-server.tar.gz -C /opt/coregrow
bash /opt/coregrow/deploy/hostinger/vps/install.sh
```
It asks for the two addresses, the email settings and (optionally) an OpenAI key; generates every other secret;
builds and starts everything with HTTPS; then asks you to choose the **owner password** and sends a test email.
Then open `https://app.coregrow.co.uk` and sign in.

Settings live in `/opt/coregrow/deploy/hostinger/vps/.env` and `server.env` (root-only). **Back them up**: without
`CREDENTIALS_ENCRYPTION_KEY`, connected social accounts have to be reconnected.

### 5. Updating
Repeat step 4 (the `git archive`, `scp`, `tar` and `install.sh` lines). Settings, database and media are kept.

### 6. Backups (on the VPS)
```bash
cd /opt/coregrow/deploy/hostinger/vps
docker compose exec -T db pg_dump -U coregrow coregrow | gzip > backups/db-$(date +%F).sql.gz
```
Also turn on Hostinger's VPS **snapshots/backups** in hPanel; they cover the media too.

### Useful commands (on the VPS, in `/opt/coregrow/deploy/hostinger/vps`)
| | |
|---|---|
| Status | `docker compose ps` |
| Logs | `docker compose logs -f api worker` |
| Restart after editing `server.env` | `docker compose up -d` |
| Change the owner password | `docker compose exec api python -m app.cli set-password --email info@coregrow.co.uk` |
| Re-test email | `docker compose exec api python -m app.cli send-test-email` |

### What's different from the desktop app
- Renders run on the VPS's processor (no GPU), so they are slower than on a Mac or a PC with a graphics card.
- Uploads go over your internet connection; 4K camera files are large.
- The desktop app and the online app have **separate** accounts and projects.
