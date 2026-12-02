"use client";
import { ReactNode } from "react";
import { Logo } from "./AppShell";

/** Centered card used by the public account pages (sign in, forgot / reset password, verify email). */
export function AuthCard({ subtitle, children }: { subtitle: string; children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(22,136,255,0.14),transparent_60%)] px-4">
      <div className="w-full max-w-sm rounded-2xl border border-ink-700 bg-ink-850 p-8 shadow-2xl animate-fade-in">
        <div className="mb-8 flex items-center gap-3">
          <Logo className="h-9 w-9" />
          <div>
            <div className="text-lg font-semibold">Coregrow <span className="text-brand-400">AI</span></div>
            <div className="text-xs text-ink-300">{subtitle}</div>
          </div>
        </div>
        {children}
        <p className="mt-6 text-center text-[11px] text-ink-400">We Listen. We Seek the Solution. We Share the Success.</p>
      </div>
    </div>
  );
}

/** Reads `token` from the URL fragment (#token=…) — fragments are never sent to servers or logged. */
export function tokenFromHash(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.hash.replace(/^#/, "")).get("token") || "";
}
