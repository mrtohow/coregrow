"use client";
import { FormEvent, useEffect, useState } from "react";
import { AuthCard } from "@/components/AuthCard";
import { Button, ErrorBox, Input, Label, Loading } from "@/components/ui";
import { api } from "@/lib/api";

/** First run of the desktop app: create the owner account (only possible while no account exists). */
export default function SetupPage() {
  const [ready, setReady] = useState(false);
  const [f, setF] = useState({ email: "", display_name: "", password: "", repeat: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ needs_setup: boolean }>("/auth/setup-status")
      .then((r) => (r.needs_setup ? setReady(true) : window.location.replace("/login")))
      .catch((e) => setError(e.message));
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (f.password !== f.repeat) { setError("The two passwords do not match."); return; }
    setBusy(true); setError(null);
    try {
      await api("/auth/setup-owner", { method: "POST", json: { email: f.email, password: f.password, display_name: f.display_name || null } });
      window.location.href = "/";
    } catch (err: any) { setError(err.message); setBusy(false); }
  }

  return (
    <AuthCard subtitle="Welcome — set up your owner account">
      {!ready ? (error ? <ErrorBox error={error} /> : <Loading label="Checking" />) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-xs text-ink-300">This account has full control of Coregrow AI on this computer. Your password is stored only as a secure hash on this computer.</p>
          <div><Label>Email</Label><Input type="email" autoComplete="username" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder="info@coregrow.co.uk" /></div>
          <div><Label hint="optional">Your name</Label><Input value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} /></div>
          <div><Label hint="at least 12 characters">Password</Label><Input type="password" autoComplete="new-password" minLength={12} required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
          <div><Label>Repeat password</Label><Input type="password" autoComplete="new-password" minLength={12} required value={f.repeat} onChange={(e) => setF({ ...f, repeat: e.target.value })} /></div>
          <ErrorBox error={error} />
          {f.password.length > 0 && f.password.length < 12 && (
            <p className="text-sm text-amber-300" role="status">
              Password is {f.password.length} characters — add {12 - f.password.length} more (at least 12).
            </p>
          )}
          {f.password.length >= 12 && f.repeat.length > 0 && f.repeat !== f.password && (
            <p className="text-sm text-amber-300" role="status">The two passwords don&apos;t match yet.</p>
          )}
          <Button type="submit" className="w-full" loading={busy} disabled={f.password.length < 12}>Create account and start</Button>
        </form>
      )}
    </AuthCard>
  );
}
