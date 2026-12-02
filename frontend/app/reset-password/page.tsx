"use client";
import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { AuthCard, tokenFromHash } from "@/components/AuthCard";
import { Button, ErrorBox, Input, Label } from "@/components/ui";
import { api } from "@/lib/api";

export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setToken(tokenFromHash());
    // drop the token from the address bar / history once read
    if (window.location.hash) history.replaceState(null, "", window.location.pathname);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw !== pw2) { setError("The two passwords do not match."); return; }
    setBusy(true); setError(null);
    try {
      const r = await api<{ message: string }>("/auth/reset-password", { method: "POST", json: { token, new_password: pw } });
      setDone(r.message);
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }

  return (
    <AuthCard subtitle="Choose a new password">
      {token === null ? null : done ? (
        <div className="space-y-4 text-sm">
          <p role="status" className="rounded-lg bg-emerald-500/10 p-3 text-emerald-200">{done}</p>
          <Link href="/login" className="block"><Button className="w-full">Sign in</Button></Link>
        </div>
      ) : !token ? (
        <div className="space-y-4 text-sm">
          <ErrorBox error="This page needs the link from your reset email. Open the link exactly as it was sent, or request a new one." />
          <Link href="/forgot-password" className="block text-center text-brand-300 hover:underline">Request a new link</Link>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div><Label hint="at least 12 characters">New password</Label><Input type="password" autoComplete="new-password" minLength={12} required value={pw} onChange={(e) => setPw(e.target.value)} /></div>
          <div><Label>Repeat new password</Label><Input type="password" autoComplete="new-password" minLength={12} required value={pw2} onChange={(e) => setPw2(e.target.value)} /></div>
          <ErrorBox error={error} />
          {error && /invalid|expired|used/i.test(error) && <Link href="/forgot-password" className="block text-center text-xs text-brand-300 hover:underline">Request a new link</Link>}
          <Button type="submit" className="w-full" loading={busy} disabled={pw.length < 12}>Set new password</Button>
          <p className="text-[11px] text-ink-400">The link works once and expires. Changing your password signs out every other session.</p>
        </form>
      )}
    </AuthCard>
  );
}
