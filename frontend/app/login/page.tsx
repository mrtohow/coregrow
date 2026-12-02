"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useEffect, useState } from "react";
import { Logo } from "@/components/AppShell";
import { Button, ErrorBox, Input, Label } from "@/components/ui";
import { api } from "@/lib/api";

function LoginForm() {
  const params = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // desktop app, first run: no account exists yet → create the owner instead
  useEffect(() => {
    api<{ needs_setup: boolean }>("/auth/setup-status").then((r) => { if (r.needs_setup) window.location.replace("/setup"); }).catch(() => {});
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/auth/login", { method: "POST", json: { email, password } });
      const next = params.get("next");
      window.location.href = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(22,136,255,0.14),transparent_60%)] px-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-ink-700 bg-ink-850 p-8 shadow-2xl animate-fade-in">
        <div className="mb-8 flex items-center gap-3">
          <Logo className="h-9 w-9" />
          <div>
            <div className="text-lg font-semibold">Coregrow <span className="text-brand-400">AI</span></div>
            <div className="text-xs text-ink-300">Private owner access</div>
          </div>
        </div>
        <div className="space-y-4">
          <div><Label>Email</Label><Input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>
          <div>
            <div className="flex items-center justify-between"><Label>Password</Label><Link href="/forgot-password" className="mb-1 text-xs text-brand-300 hover:underline">Forgot password?</Link></div>
            <Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <ErrorBox error={error} />
          <Button type="submit" className="w-full" loading={busy}>Sign in</Button>
        </div>
        <p className="mt-6 text-center text-[11px] text-ink-400">We Listen. We Seek the Solution. We Share the Success.</p>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return <Suspense><LoginForm /></Suspense>;
}
