"""Administration CLI.

  python -m app.cli create-owner --email info@coregrow.co.uk   (prompts for the password)
  python -m app.cli set-password --email info@coregrow.co.uk   (prompts; signs out all sessions)
  python -m app.cli set-owner-email --email info@coregrow.co.uk
  python -m app.cli send-test-email                             (checks SMTP settings with a real message)
  python -m app.cli seed-brand                                   (CoreGrow colours + philosophy)
  python -m app.cli backup-db /path/to/backup.json              (logical JSON backup of projects/timelines)
"""
import argparse
import getpass
import json
import sys

from app.db import SessionLocal
from app.models import BrandAsset, Profile, Project, Timeline, User
from app.security import hash_password


def create_owner(email: str, password: str = None) -> None:
    db = SessionLocal()
    if db.query(User).filter_by(role="owner").first():
        sys.exit("An owner already exists. CoreGrow is a private, single-owner system.")
    pw = password or _prompt_password()
    u = User(email=email.lower(), password_hash=hash_password(pw), role="owner")
    db.add(u)
    db.flush()
    db.add(Profile(user_id=u.id, display_name=email.split("@")[0], company="CoreGrow", industry="Digital growth & content for SMEs"))
    db.commit()
    print(f"Owner {email} created.")


def _prompt_password() -> str:
    pw = getpass.getpass("New password (min 12 chars): ")
    if pw != getpass.getpass("Repeat password: "):
        sys.exit("Passwords do not match")
    return pw


def set_password(email: str, password: str = None) -> None:
    from app.models import AuthSession, utcnow
    db = SessionLocal()
    u = db.query(User).filter_by(email=email.lower()).first()
    if not u:
        sys.exit("No such account")
    u.password_hash = hash_password(password or _prompt_password())
    u.password_changed_at = utcnow()
    for s in db.query(AuthSession).filter(AuthSession.user_id == u.id, AuthSession.revoked_at.is_(None)).all():
        s.revoked_at = utcnow()
    db.commit()
    print(f"Password updated for {u.email}; all sessions signed out.")


def set_owner_email(email: str) -> None:
    db = SessionLocal()
    u = db.query(User).filter_by(role="owner").first()
    if not u:
        sys.exit("No owner yet: use create-owner")
    if db.query(User).filter(User.email == email.lower(), User.id != u.id).first():
        sys.exit("That email is used by another account")
    u.email, u.email_verified_at = email.lower(), None  # must be verified again
    db.commit()
    print(f"Owner email is now {u.email} (unverified until the verification link is opened).")


def send_test_email() -> None:
    from app.services import email as mail
    db = SessionLocal()
    u = db.query(User).filter_by(role="owner").first()
    if not u:
        sys.exit("No owner yet")
    m = mail.test_message(u.email)
    print(mail.deliver(mail.build(u.email, m["subject"], m["text"], m["html"])))


def seed_brand() -> None:
    db = SessionLocal()
    owner = db.query(User).filter_by(role="owner").first()
    if not owner:
        sys.exit("Create the owner first")
    defaults = [("colour", "Primary", {"hex": "#1688FF"}), ("colour", "Background", {"hex": "#0B0F17"}),
                ("colour", "Text", {"hex": "#F5F7FA"}),
                ("voice", "Philosophy", {"text": "We Listen. We Seek the Solution. We Share the Success."}),
                ("voice", "Tone", {"text": "Confident, warm, plain-spoken UK English for ambitious SMEs. Short sentences."})]
    for kind, name, value in defaults:
        if not db.query(BrandAsset).filter_by(owner_id=owner.id, kind=kind, name=name).first():
            db.add(BrandAsset(owner_id=owner.id, kind=kind, name=name, value=value))
    db.commit()
    print("Brand defaults added.")


def backup_db(path: str) -> None:
    """Project instruction backup (.cgproj documents). Media originals are backed up by the object store."""
    from app.services.cgproj import to_document

    db = SessionLocal()
    out = {"projects": []}
    for p in db.query(Project).all():
        out["projects"].append({"id": p.id, "name": p.name, "timelines": [to_document(db, t).model_dump() for t in p.timelines]})
    with open(path, "w") as fh:
        json.dump(out, fh, indent=1, default=str)
    print(f"Backed up {len(out['projects'])} projects to {path}")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create-owner")
    c.add_argument("--email", required=True)
    sp = sub.add_parser("set-password")
    sp.add_argument("--email", required=True)
    se = sub.add_parser("set-owner-email")
    se.add_argument("--email", required=True)
    sub.add_parser("send-test-email")
    sub.add_parser("seed-brand")
    b = sub.add_parser("backup-db")
    b.add_argument("path")
    a = ap.parse_args()
    if a.cmd == "create-owner":
        create_owner(a.email)
    elif a.cmd == "set-password":
        set_password(a.email)
    elif a.cmd == "set-owner-email":
        set_owner_email(a.email)
    elif a.cmd == "send-test-email":
        send_test_email()
    elif a.cmd == "seed-brand":
        seed_brand()
    elif a.cmd == "backup-db":
        backup_db(a.path)


if __name__ == "__main__":
    main()
