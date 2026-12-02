#!/usr/bin/env bash
# Coregrow AI online, on a Hostinger VPS (Ubuntu 22.04/24.04). Run on the VPS as root:
#   sudo bash deploy/hostinger/vps/install.sh
# First run: asks for your domains and email (SMTP) settings, generates every secret, starts the app,
# gets HTTPS certificates, and asks you to set the owner password. Nothing secret is printed or stored in git:
# settings go to .env and server.env next to this script (readable by root only).
# Running it again (after uploading a new version of the code) keeps your settings and data and updates the app.
set -euo pipefail
cd "$(dirname "$0")"
say() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\n\033[1;31mStopped:\033[0m %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run it as root: sudo bash $0"

# ---- Docker
if ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker (Ubuntu packages)"
  apt-get update -qq
  apt-get install -y -qq docker.io docker-compose-v2 >/dev/null
  systemctl enable --now docker
fi
docker compose version >/dev/null 2>&1 || die "Docker Compose is not available. Pick the 'Ubuntu 24.04 with Docker' template in hPanel and try again."

# ---- Firewall (only if ufw is on): web ports + SSH
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443 >/dev/null
fi

# ---- Settings (first run only)
ask() { local v; read -r -p "$1 [$2]: " v; printf '%s' "${v:-$2}"; }
secret() { local v; read -r -s -p "$1: " v; echo >&2; printf '%s' "$v"; }
q() { case "$1" in *"'"*) die "values can't contain a single quote (')";; esac; printf "'%s'" "$1"; }
FIRST_RUN=0
if [ ! -f .env ] || [ ! -f server.env ]; then
  FIRST_RUN=1
  say "Settings"
  APP_DOMAIN=$(ask "Address of the app" "app.coregrow.co.uk")
  API_DOMAIN=$(ask "Address of the API" "api.coregrow.co.uk")
  OWNER_EMAIL=$(ask "Owner email (sign-in, and sender of password-reset emails)" "info@coregrow.co.uk")
  echo
  echo "Email for 'Forgot password'. For a Hostinger mailbox: smtp.hostinger.com, port 465, ssl."
  SMTP_HOST=$(ask "SMTP server" "smtp.hostinger.com")
  SMTP_PORT=$(ask "SMTP port" "465")
  SMTP_SECURITY=$(ask "SMTP security (ssl | starttls)" "ssl")
  SMTP_USERNAME=$(ask "SMTP username" "$OWNER_EMAIL")
  SMTP_PASSWORD=$(secret "SMTP password for $SMTP_USERNAME (typing is hidden)")
  OPENAI_API_KEY=$(secret "OpenAI API key (optional, Enter to skip; hidden)")

  umask 077
  cat > .env <<EOF
APP_DOMAIN=$APP_DOMAIN
API_DOMAIN=$API_DOMAIN
ACME_EMAIL=$OWNER_EMAIL
OWNER_EMAIL=$OWNER_EMAIL
POSTGRES_PASSWORD=$(openssl rand -hex 24)
WORKER_CONCURRENCY=2
EOF
  cat > server.env <<EOF
ENVIRONMENT=production
COOKIE_SECURE=true
SECRET_KEY=$(openssl rand -base64 64 | tr -d '\n=' | tr '+/' '-_')
CREDENTIALS_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr '+/' '-_')
FRONTEND_ORIGINS=["https://$APP_DOMAIN"]
FRONTEND_URL=https://$APP_DOMAIN
PUBLIC_API_URL=https://$API_DOMAIN
STORAGE_BACKEND=local
STORAGE_LOCAL_ROOT=/data/storage
WORK_DIR=/data/work
PROCESSING_LOCATION=cloud
GPU_ENCODING=false
HW_DECODING=false
EMAIL_BACKEND=smtp
EMAIL_FROM=$(q "Coregrow AI <$OWNER_EMAIL>")
SMTP_HOST=$(q "$SMTP_HOST")
SMTP_PORT=$SMTP_PORT
SMTP_SECURITY=$SMTP_SECURITY
SMTP_USERNAME=$(q "$SMTP_USERNAME")
SMTP_PASSWORD=$(q "$SMTP_PASSWORD")
OPENAI_API_KEY=$(q "$OPENAI_API_KEY")
EOF
  unset SMTP_PASSWORD OPENAI_API_KEY
  chmod 600 .env server.env
  echo "Saved to $(pwd)/.env and server.env (root only). Back these two files up: without them, saved logins to social accounts can't be decrypted."
fi
set -a; . ./.env; set +a

# ---- DNS check (warning only; HTTPS certificates need both names pointing here)
MYIP=$(hostname -I | awk '{print $1}')
for d in "$APP_DOMAIN" "$API_DOMAIN"; do
  ip=$(getent ahostsv4 "$d" | awk 'NR==1{print $1}')
  [ "$ip" = "$MYIP" ] || echo "Warning: $d points to '${ip:-nothing}', not this server ($MYIP). Add an A record in hPanel → Domains → DNS, then run this again."
done

# ---- Build and start
say "Building and starting Coregrow AI (the first build takes several minutes)"
mkdir -p backups
docker compose up -d --build --remove-orphans
say "Waiting for the API"
for i in $(seq 1 90); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q api)" 2>/dev/null)" = healthy ] && break
  [ "$i" = 90 ] && { docker compose logs --tail 60 api; die "the API did not start (log above)"; }
  sleep 4
done
docker image prune -f >/dev/null

# ---- Owner account + email test (first run)
if [ "$FIRST_RUN" = 1 ] || [ ! -f .owner-created ]; then
  say "Owner account for $OWNER_EMAIL. Choose a strong password (12+ characters); typing is hidden."
  until docker compose exec api python -m app.cli create-owner --email "$OWNER_EMAIL"; do
    docker compose exec -T api python -c "from app.db import SessionLocal; from app.models import User; import sys; sys.exit(0 if SessionLocal().query(User).filter_by(role='owner').first() else 1)" 2>/dev/null && break
    echo "Try again."
  done
  touch .owner-created
  say "Sending a test email to $OWNER_EMAIL"
  docker compose exec -T api python -m app.cli send-test-email || echo "Email is NOT working yet: 'Forgot password' won't deliver. Fix SMTP_* in server.env, then: docker compose up -d"
fi

say "Done"
echo "  App:  https://$APP_DOMAIN"
echo "  API:  https://$API_DOMAIN/health"
echo "  HTTPS certificates are fetched on the first visit; give it a minute if the browser warns."
