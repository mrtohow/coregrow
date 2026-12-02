# Coregrow AI — desktop app

A real desktop app for macOS and Windows, from one codebase, that runs Coregrow AI **entirely on your own computer**:

- **Coregrow server**: FastAPI, bundled with PyInstaller. It is the local processing agent: it detects the GPU, tests hardware encoders/decoders, and does renders, proxies, waveforms and analysis.
- **Web UI**: Next.js standalone, run by Electron's built-in Node.
- **FFmpeg + ffprobe**: bundled.

Opening the app starts the server and the UI (on `127.0.0.1` only, ports 47800/47801). Quitting stops both, including any running render.

## Install (macOS)

1. Open `dist/Coregrow-AI-<version>-<arch>.dmg` and drag **Coregrow AI** onto **Applications**.
2. Open it from Applications or Launchpad. The first launch takes up to a minute while macOS checks the new app. Later launches take a few seconds.
3. **First run:** you're asked to create the owner account (email + password, at least 12 characters). This only works while no account exists, and only from this computer.

The app is **not code-signed** (that needs an Apple Developer ID, £79/year). On *this* Mac it opens normally because you built it. On another Mac, the first time, right-click the app → **Open** → **Open**.

## Where your data lives

`~/Library/Application Support/Coregrow AI/` (menu **Coregrow → Open data folder**):

| | |
|---|---|
| `coregrow.db` | projects, timelines, versions, settings, audit log |
| `storage/` | original media (never modified), proxies, renders |
| `work/outbox/` | password-reset emails while email isn't configured yet |
| `.env` | generated secrets + your settings (SMTP for Forgot password, `OPENAI_API_KEY`) |
| `logs/` | server and UI logs |

Edit `.env` from **Coregrow → Edit settings file**, then quit and reopen the app. Back up this whole folder; it also contains the keys that decrypt connected social accounts.

## One codebase, both platforms

The same code builds the Mac and Windows apps. Platform differences are handled inside it:
- `.exe` names and Windows process shutdown (`taskkill`)
- no console windows on Windows
- Windows fonts for titles
- GPU detection with `system_profiler` on macOS and CIM/`nvidia-smi` on Windows
- the right FFmpeg build per platform

| Installer | Built by | Status |
|---|---|---|
| macOS Intel `.dmg` | this Mac, or GitHub Actions `macos-15-intel` | **Built and tested on a real Mac** |
| macOS Apple Silicon `.dmg` | GitHub Actions `macos-15` (or any M-series Mac) | Ready to build. Not yet run |
| Windows `Coregrow-AI-Setup.exe` | GitHub Actions `windows-latest` (or any Windows 10/11 PC) | Ready to build. Not yet run |

### Automatic builds (GitHub Actions)

`.github/workflows/desktop.yml` builds all three installers on GitHub's own Mac and Windows machines. On each platform it runs, in order:
1. the backend tests (with that platform's FFmpeg)
2. the frontend tests
3. a smoke test of the bundled server: fresh install, owner setup, hardware detection and FFmpeg

Installers appear under the run's **Artifacts**. Pushing a tag such as `v1.0.1` also attaches them to a GitHub Release. It runs on pushes to `main`, on pull requests, or by hand (**Actions → Desktop app → Run workflow**). Private repositories are fine.

### Build on your own machine

Run on the platform you're building for. PyInstaller can't cross-compile.

```bash
cd desktop
npm install
node scripts/build.mjs --package          # macOS → dist/Coregrow-AI-<version>-<arch>.dmg · Windows → dist/Coregrow-AI-Setup-<version>.exe
node scripts/smoke.mjs                    # optional: test the bundled server
npm start                                 # run from build/ without packaging (COREGROW_DATA_DIR=<folder> for a test folder)
```

Needs Python 3.9+ with `pip install -r backend/requirements.txt pyinstaller` (set `PYTHON=` to point at it) and Node 20+. FFmpeg is downloaded automatically (pinned versions, see `scripts/fetch-ffmpeg.mjs`), or set `FFMPEG_DIR=`.

### Windows notes

- Install: run `Coregrow-AI-Setup.exe`. You can choose the folder, and it adds Start-menu and desktop shortcuts. Data lives in `%APPDATA%\Coregrow AI\`.
- SmartScreen will say "Windows protected your PC" because the installer isn't signed. Click **More info → Run anyway**. Signing needs a code-signing certificate.
- GPU: NVIDIA (NVENC), AMD (AMF) and Intel (Quick Sync) encoders are used when the driver supports them. Each one is tested before use. Otherwise it falls back to the CPU.

## Limits (honest)

- Unsigned, so Gatekeeper asks once on other Macs. There is no auto-update yet: install a new .dmg over the old one. Your data folder is kept.
- **Windows and Apple Silicon builds have not been run yet.** Run the GitHub workflow (or build on those machines) and check its smoke test before relying on them.
- No auto-update yet: install the new version over the old one. Your data folder is kept.
- Bundled FFmpeg comes from static GPL builds (evermeet.cx and martin-riedl.de for macOS, gyan.dev for Windows). That's fine for private use. Check the licence before distributing the app to others.
