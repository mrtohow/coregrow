"use client";
import clsx from "clsx";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";

export function Button({ variant = "primary", size = "md", loading, className, children, ...p }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md"; loading?: boolean }) {
  return (
    <button
      {...p}
      disabled={p.disabled || loading}
      className={clsx(
        "inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400",
        size === "sm" ? "h-8 px-3 text-xs" : "h-10 px-4 text-sm",
        variant === "primary" && "bg-brand-500 text-white hover:bg-brand-600",
        variant === "secondary" && "bg-ink-700 text-ink-50 hover:bg-ink-600 border border-ink-600",
        variant === "ghost" && "text-ink-200 hover:bg-ink-700 hover:text-ink-50",
        variant === "danger" && "bg-red-600/90 text-white hover:bg-red-600",
        className,
      )}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}
      {children}
    </button>
  );
}

export function Card({ title, action, children, className, pad = true }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={clsx("rounded-xl border border-ink-700 bg-ink-850 animate-fade-in", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-3">
          <h2 className="text-sm font-semibold text-ink-50">{title}</h2>
          {action}
        </header>
      )}
      <div className={pad ? "p-4" : ""}>{children}</div>
    </section>
  );
}

const TONES: Record<string, string> = {
  neutral: "bg-ink-700 text-ink-200",
  blue: "bg-brand-500/15 text-brand-300",
  green: "bg-emerald-500/15 text-emerald-300",
  amber: "bg-amber-500/15 text-amber-300",
  red: "bg-red-500/15 text-red-300",
  purple: "bg-violet-500/15 text-violet-300",
};

export const STATUS_TONE: Record<string, keyof typeof TONES> = {
  completed: "green", ready: "green", approved: "green", published: "green", connected: "green",
  running: "blue", rendering: "blue", analysing: "blue", planning: "blue", uploading: "blue", quality_check: "blue", queued: "blue", scheduled: "purple",
  pending: "amber", pending_approval: "amber", partial: "amber", changes_requested: "amber", draft: "neutral", planned: "neutral",
  failed: "red", rejected: "red", cancelled: "neutral", skipped: "neutral", disconnected: "neutral",
};

export function Badge({ tone = "neutral", children, className }: { tone?: keyof typeof TONES; children: ReactNode; className?: string }) {
  return <span className={clsx("inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap", TONES[tone], className)}>{children}</span>;
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] || "neutral"}>{status.replace(/_/g, " ")}</Badge>;
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-ink-600 px-6 py-10 text-center">
      {icon && <div className="mb-3 text-ink-400">{icon}</div>}
      <p className="text-sm font-medium text-ink-100">{title}</p>
      {children && <p className="mt-1 max-w-md text-xs text-ink-300">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: { message: string } | string | null | undefined; onRetry?: () => void }) {
  if (!error) return null;
  const msg = typeof error === "string" ? error : error.message;
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="flex-1 whitespace-pre-wrap break-words">{msg}</div>
      {onRetry && <button className="text-xs underline" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-sm text-ink-300" aria-live="polite">
      <Loader2 className="h-4 w-4 animate-spin" /> {label}…
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx("animate-pulse rounded-lg bg-ink-700/60", className)} />;
}

export function Progress({ value, className }: { value: number; className?: string }) {
  return (
    <div className={clsx("h-1.5 w-full overflow-hidden rounded-full bg-ink-700", className)}>
      <div className="h-full rounded-full bg-brand-500 transition-all" style={{ width: `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }} />
    </div>
  );
}

const field = "w-full rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-ink-50 placeholder:text-ink-400 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500";

export function Input(p: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={clsx(field, p.className)} />;
}
export function Textarea(p: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...p} className={clsx(field, "min-h-[90px]", p.className)} />;
}
export function Select(p: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...p} className={clsx(field, "pr-8", p.className)} />;
}
export function Label({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="mb-1 block text-xs font-medium text-ink-200">
      {children}
      {hint && <span className="ml-1 font-normal text-ink-400">{hint}</span>}
    </label>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-ink-50 md:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-ink-300">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-850 p-4">
      <div className="text-xs text-ink-300">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink-50">{value}</div>
      {hint && <div className="mt-1 text-[11px] text-ink-400">{hint}</div>}
    </div>
  );
}

/** Trash button with an inline "Delete? Yes / No" step. `onDelete` does the request; its error is shown. */
export function DeleteButton({ onDelete, label = "Delete", confirm = "Delete?", title, className }:
  { onDelete: () => Promise<unknown>; label?: string; confirm?: string; title?: string; className?: string }) {
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!ask) return (
    <button type="button" title={title || label} aria-label={label}
      onClick={(e) => { e.stopPropagation(); setAsk(true); setErr(null); }}
      className={clsx("inline-flex items-center gap-1 rounded-md p-1.5 text-ink-400 hover:bg-red-500/15 hover:text-red-300", className)}>
      <Trash2 className="h-3.5 w-3.5" />{err && <span className="text-[11px] text-red-300">{err}</span>}
    </button>
  );
  return (
    <span className="inline-flex items-center gap-1 text-[11px]" onClick={(e) => e.stopPropagation()}>
      <span className="text-red-200">{confirm}</span>
      <button type="button" disabled={busy} className="rounded bg-red-600 px-2 py-0.5 text-white hover:bg-red-500 disabled:opacity-60"
        onClick={async () => { setBusy(true); try { await onDelete(); setAsk(false); } catch (e: any) { setErr(e.message); setAsk(false); } finally { setBusy(false); } }}>
        {busy ? "…" : "Yes"}</button>
      <button type="button" className="rounded px-2 py-0.5 text-ink-300 hover:bg-ink-700" onClick={() => setAsk(false)}>No</button>
    </span>
  );
}
