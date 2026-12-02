"""Transactional email (password reset, verification, security notices).

Backends (EMAIL_BACKEND):
* smtp    — any authorised SMTP service (Microsoft 365, Google Workspace, Postmark, SES, Mailgun…).
* console — development only: messages are written to WORK_DIR/outbox/*.eml, nothing is sent.
* none    — email disabled; features that need email say so.

Nothing assumes an address can send mail: delivery results are recorded in the audit log and the
Settings page shows whether a test message has actually been delivered.
"""
import logging
import smtplib
import ssl
import threading
import time
import uuid
from email.message import EmailMessage
from email.utils import formatdate, make_msgid, parseaddr
from pathlib import Path
from typing import Any, Dict, Optional

from app.config import get_settings

log = logging.getLogger("coregrow.email")


class EmailNotConfigured(RuntimeError):
    pass


def status() -> Dict[str, Any]:
    s = get_settings()
    if s.email_backend == "smtp":
        ok = bool(s.smtp_host)
        return {"backend": "smtp", "configured": ok, "host": s.smtp_host, "port": s.smtp_port,
                "security": s.smtp_security, "from": s.email_from,
                "note": None if ok else "SMTP_HOST is not set"}
    if s.email_backend == "console":
        return {"backend": "console", "configured": True, "from": s.email_from,
                "note": "Development mode: emails are written to the local outbox folder, not delivered"}
    return {"backend": "none", "configured": False, "note": "Email is disabled (EMAIL_BACKEND=none)"}


def build(to: str, subject: str, text: str, html: Optional[str] = None) -> EmailMessage:
    s = get_settings()
    msg = EmailMessage()
    msg["From"] = s.email_from
    msg["To"] = to
    msg["Subject"] = subject
    msg["Date"] = formatdate(localtime=False)
    domain = parseaddr(s.email_from)[1].split("@")[-1] or "coregrow.local"
    msg["Message-ID"] = make_msgid(domain=domain)
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(text)
    if html:
        msg.add_alternative(html, subtype="html")
    return msg


def deliver(msg: EmailMessage) -> str:
    """Send now. Returns a short delivery description; raises on failure."""
    s = get_settings()
    if s.email_backend == "none":
        raise EmailNotConfigured("Email is disabled (EMAIL_BACKEND=none)")
    if s.email_backend == "console":
        out = Path(s.work_dir) / "outbox"
        out.mkdir(parents=True, exist_ok=True)
        f = out / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}.eml"
        f.write_bytes(bytes(msg))
        f.chmod(0o600)
        return f"written to local outbox ({f.name})"
    if not s.smtp_host:
        raise EmailNotConfigured("SMTP_HOST is not set")
    ctx = ssl.create_default_context()
    if s.smtp_security == "ssl":
        server = smtplib.SMTP_SSL(s.smtp_host, s.smtp_port, timeout=s.smtp_timeout, context=ctx)
    else:
        server = smtplib.SMTP(s.smtp_host, s.smtp_port, timeout=s.smtp_timeout)
    try:
        server.ehlo()
        if s.smtp_security == "starttls":
            server.starttls(context=ctx)
            server.ehlo()
        if s.smtp_username:
            server.login(s.smtp_username, s.smtp_password or "")
        refused = server.send_message(msg)
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)
    finally:
        try:
            server.quit()
        except Exception:
            pass
    return f"accepted by {s.smtp_host}"


def _record(user_id: Optional[str], purpose: str, to: str, ok: bool, detail: str) -> None:
    from app.db import SessionLocal
    from app.models import AuditLog
    db = SessionLocal()
    try:
        masked = to[0] + "***@" + to.split("@")[-1] if "@" in to else "***"
        db.add(AuditLog(user_id=user_id, action="email.sent" if ok else "email.failed", entity_type="email",
                        details={"purpose": purpose, "to": masked, "detail": detail[:300]}))
        db.commit()
    finally:
        db.close()


def send(to: str, subject: str, text: str, html: Optional[str] = None, *, purpose: str,
         user_id: Optional[str] = None, background: bool = True) -> None:
    """Send and record the outcome. In the background by default so request timing never reveals anything."""
    msg = build(to, subject, text, html)

    def run():
        try:
            detail = deliver(msg)
            _record(user_id, purpose, to, True, detail)
        except Exception as exc:
            log.warning("email delivery failed (%s): %s", purpose, exc)
            _record(user_id, purpose, to, False, str(exc))

    if background and not get_settings().jobs_synchronous:
        threading.Thread(target=run, daemon=True).start()
    else:
        run()


# --------------------------------------------------------------------------- templates
def _wrap(title: str, body_html: str) -> str:
    return f"""<!doctype html><html><body style="margin:0;background:#0b0f17;font-family:Inter,Segoe UI,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table width="520" cellpadding="0" cellspacing="0" style="background:#111827;border-radius:12px;padding:32px;color:#e5e7eb">
<tr><td style="font-size:18px;font-weight:600;color:#ffffff;padding-bottom:4px">Coregrow AI</td></tr>
<tr><td style="font-size:13px;color:#1688ff;padding-bottom:24px">{title}</td></tr>
<tr><td style="font-size:14px;line-height:1.6">{body_html}</td></tr>
<tr><td style="font-size:12px;color:#6b7280;padding-top:24px">We Listen. We Seek the Solution. We Share the Success.</td></tr>
</table></td></tr></table></body></html>"""


def _button(url: str, label: str) -> str:
    return (f'<p style="padding:16px 0"><a href="{url}" style="background:#1688ff;color:#fff;text-decoration:none;'
            f'padding:12px 20px;border-radius:8px;font-weight:600">{label}</a></p>'
            f'<p style="font-size:12px;color:#9ca3af">Or paste this link into your browser:<br>{url}</p>')


def password_reset(to: str, url: str, minutes: int, ip: Optional[str]) -> Dict[str, str]:
    text = (f"Someone (hopefully you) asked to reset the password for your Coregrow AI account.\n\n"
            f"Reset your password: {url}\n\nThis link works once and expires in {minutes} minutes.\n"
            f"Requested from IP {ip or 'unknown'}. If you did not ask for this, ignore this email; "
            f"your password has not changed.")
    html = _wrap("Reset your password", f"<p>Someone (hopefully you) asked to reset the password for your Coregrow AI account.</p>"
                 + _button(url, "Choose a new password")
                 + f"<p>This link works once and expires in <b>{minutes} minutes</b>.</p>"
                 f"<p style='color:#9ca3af'>Requested from IP {ip or 'unknown'}. If this wasn't you, ignore this email — "
                 f"your password has not changed.</p>")
    return {"subject": "Reset your Coregrow AI password", "text": text, "html": html}


def password_changed(to: str, when: str, ip: Optional[str], how: str) -> Dict[str, str]:
    text = (f"The password for your Coregrow AI account was changed ({how}) at {when} from IP {ip or 'unknown'}.\n"
            f"All other sessions have been signed out.\n\nIf this wasn't you, reset your password immediately "
            f"and check the audit log in Settings.")
    html = _wrap("Your password was changed", f"<p>The password for your Coregrow AI account was changed ({how}) at "
                 f"<b>{when}</b> from IP {ip or 'unknown'}.</p><p>All other sessions have been signed out.</p>"
                 f"<p>If this wasn't you, reset your password immediately and check the audit log in Settings.</p>")
    return {"subject": "Your Coregrow AI password was changed", "text": text, "html": html}


def verify_email(to: str, url: str, hours: int) -> Dict[str, str]:
    text = f"Confirm that {to} is the email address for your Coregrow AI account:\n\n{url}\n\nThe link expires in {hours} hours."
    html = _wrap("Confirm your email address", f"<p>Confirm that <b>{to}</b> is the email address for your Coregrow AI account.</p>"
                 + _button(url, "Confirm email address") + f"<p>The link expires in {hours} hours.</p>")
    return {"subject": "Confirm your Coregrow AI email address", "text": text, "html": html}


def test_message(to: str) -> Dict[str, str]:
    text = "This is a test message from Coregrow AI. Email delivery is working."
    return {"subject": "Coregrow AI test email", "text": text,
            "html": _wrap("Test email", "<p>Email delivery from Coregrow AI is working.</p>")}
