"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AuthCard, tokenFromHash } from "@/components/AuthCard";
import { ErrorBox, Loading } from "@/components/ui";
import { api } from "@/lib/api";

export default function VerifyEmailPage() {
  const [state, setState] = useState<"working" | "ok" | "error">("working");
  const [msg, setMsg] = useState("");
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const token = tokenFromHash();
    if (window.location.hash) history.replaceState(null, "", window.location.pathname);
    if (!token) { setState("error"); setMsg("This page needs the link from your verification email."); return; }
    api<{ email: string }>("/auth/verify-email", { method: "POST", json: { token } })
      .then((r) => { setState("ok"); setMsg(`${r.email} is verified.`); })
      .catch((e) => { setState("error"); setMsg(e.message); });
  }, []);
  return (
    <AuthCard subtitle="Email verification">
      {state === "working" && <Loading label="Verifying" />}
      {state === "ok" && <p role="status" className="rounded-lg bg-emerald-500/10 p-3 text-sm text-emerald-200">{msg}</p>}
      {state === "error" && <><ErrorBox error={msg} /><p className="mt-3 text-xs text-ink-400">Signed in? Send a fresh link from Settings → Account security.</p></>}
      <Link href="/" className="mt-4 block text-center text-sm text-brand-300 hover:underline">Continue to Coregrow</Link>
    </AuthCard>
  );
}
