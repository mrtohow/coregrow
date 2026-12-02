"use client";
import Link from "next/link";
import { FormEvent, useState } from "react";
import { AuthCard } from "@/components/AuthCard";
import { Button, ErrorBox, Input, Label } from "@/components/ui";
import { api } from "@/lib/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ message: string }>("/auth/forgot-password", { method: "POST", json: { email } });
      setSent(r.message);
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }

  return (
    <AuthCard subtitle="Reset your password">
      {sent ? (
        <div className="space-y-4 text-sm">
          <p role="status" className="rounded-lg bg-emerald-500/10 p-3 text-emerald-200">{sent}</p>
          <p className="text-xs text-ink-400">For your security we show the same message whether or not the address has an account.</p>
          <Link href="/login" className="block text-center text-sm text-brand-300 hover:underline">Back to sign in</Link>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-xs text-ink-300">Enter your account email. If it matches an account we will email a secure, single-use link to choose a new password.</p>
          <div><Label>Email</Label><Input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>
          <ErrorBox error={error} />
          <Button type="submit" className="w-full" loading={busy}>Send reset link</Button>
          <Link href="/login" className="block text-center text-xs text-ink-300 hover:text-ink-50">Back to sign in</Link>
        </form>
      )}
    </AuthCard>
  );
}
