# Releasing Coregrow AI (desktop)

## How updates reach people

1. `node desktop/scripts/release.mjs patch --notes "What changed"` (or `minor`, `major`, or an exact `1.4.0`).
   It bumps the version, commits, tags `vX.Y.Z`, pushes, and creates the GitHub Release with your notes.
2. GitHub Actions (`.github/workflows/desktop.yml`) builds **macOS Intel**, **macOS Apple chip** and **Windows**,
   runs the tests and a smoke test on each, and attaches every installer plus a `.sha256` checksum to the release.
3. The installed app checks the latest release 15 seconds after it starts and every 6 hours
   (**Coregrow AI → Check for Updates…** checks straight away). When a newer version has the installer for that
   computer, it downloads it in the background, checks the SHA-256, and asks **Restart now / Later**.
   *Later* installs it the next time the app quits. Turn automatic checks off in the same menu.

The swap itself: macOS: a small script waits for the app to quit, copies the new `Coregrow AI.app` out of the
disk image over the old one, and reopens it. Windows: the Setup .exe runs silently, then the app reopens.
If the app can't replace itself (run from the disk image, or a Mac account without rights to the Applications
folder), it shows the downloaded installer instead.

Logs: `~/Library/Application Support/Coregrow AI/logs/update.log` (Windows: `%APPDATA%\Coregrow AI\logs`).

Your data (database, media, settings) lives in that same Application Support folder, not in the app, so
updates never touch it.

## Signing (optional, recommended before giving the app to other people)

Without signing everything still works, but on another Mac the first open says the app is from an
unidentified developer (right-click → Open, or System Settings → Privacy & Security → Open Anyway), and
Windows SmartScreen warns once. Builds are ad-hoc signed so Apple-chip Macs can run them.

### macOS: Developer ID + notarisation

1. Join the Apple Developer Program (developer.apple.com, $99 a year).
2. In Xcode → Settings → Accounts → Manage Certificates, create a **Developer ID Application** certificate.
   In Keychain Access, export it with its private key as a `.p12` file with a password.
3. At appleid.apple.com create an **app-specific password**. Note your **Team ID** (developer.apple.com → Membership).
4. In GitHub: the repository → Settings → Secrets and variables → Actions → New repository secret:

   | Secret | Value |
   |---|---|
   | `MAC_CERT_P12_BASE64` | the .p12 file as base64: `base64 -i cert.p12 \| pbcopy` |
   | `MAC_CERT_PASSWORD` | the .p12 password |
   | `APPLE_ID` | your Apple ID email |
   | `APPLE_APP_SPECIFIC_PASSWORD` | the app-specific password |
   | `APPLE_TEAM_ID` | your 10-character Team ID |

The next release is then signed with hardened runtime and notarised by Apple (entitlements:
`desktop/assets/entitlements.mac.plist`). Never commit any of these values.

### Windows: code signing

Buy an OV or EV code-signing certificate, export it as `.pfx`, and add `WIN_CERT_P12_BASE64` (base64 of
the file) and `WIN_CERT_PASSWORD`. EV certificates on hardware tokens need a cloud-signing service instead.

## Building locally

`node desktop/scripts/build.mjs --package` builds for this computer only (an Intel Mac makes the Intel
build; the Apple-chip build needs an Apple-chip Mac or GitHub Actions). It also writes the `.sha256` files.
