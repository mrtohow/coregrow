"use client";
import clsx from "clsx";
import {
  ArrowLeft, ArrowRight, BarChart3, Bell, BookImage, CalendarDays, CheckCircle2, Clapperboard, Cpu, LayoutDashboard, LogOut, Menu, Palette, PenSquare,
  Search, Send, Settings, Sparkles, X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, ReactNode, useContext, useEffect, useRef, useState } from "react";
import { api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";
import { Loading } from "./ui";

export const NAV = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/command", label: "AI Command", icon: Sparkles },
  { href: "/research", label: "Research", icon: Search },
  { href: "/content", label: "Content Studio", icon: PenSquare },
  { href: "/design", label: "Design Studio", icon: Palette },
  { href: "/video", label: "Video Editor", icon: Clapperboard },
  { href: "/hardware", label: "Hardware", icon: Cpu },
  { href: "/calendar", label: "Content Calendar", icon: CalendarDays },
  { href: "/approvals", label: "Approval Centre", icon: CheckCircle2 },
  { href: "/publishing", label: "Publishing", icon: Send },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
  { href: "/brand", label: "Brand Library", icon: BookImage },
  { href: "/settings", label: "Settings", icon: Settings },
];

type Me = { user: { id: string; email: string; role: string }; profile: { display_name: string; company: string } | null };
const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx);

export function Logo({ className = "h-7 w-7" }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logo-mark.svg" alt="" className={className} />;
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const { data, reload } = useApi<{ unread: number; items: any[] }>("/notifications", { poll: 20000 });
  const root = useRef<HTMLDivElement>(null);
  // close when clicking anywhere else or pressing Esc
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button aria-label="Notifications" className="relative rounded-lg p-2 text-ink-200 hover:bg-ink-700" onClick={() => setOpen(!open)}>
        <Bell className="h-5 w-5" />
        {!!data?.unread && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-brand-500" />}
      </button>
      {open && (
        <div className="absolute right-0 z-[300] mt-2 w-96 max-w-[calc(100vw-2rem)] rounded-xl border border-ink-600 bg-ink-850 shadow-2xl shadow-black/60 animate-fade-in">
          <div className="flex items-center justify-between border-b border-ink-700 px-4 py-2.5">
            <span className="text-sm font-semibold">Notifications</span>
            <span className="flex gap-3">
              <button className="text-xs text-brand-300" onClick={async () => { await api("/notifications/read-all", { method: "POST" }); reload(); }}>Mark all read</button>
              {!!data?.items.length && <button className="text-xs text-ink-300 hover:text-red-300" onClick={async () => { await api("/notifications", { method: "DELETE" }); reload(); }}>Clear all</button>}
            </span>
          </div>
          <ul className="max-h-[70vh] overflow-y-auto">
            {!data?.items.length && <li className="px-4 py-6 text-center text-xs text-ink-300">You’re all caught up.</li>}
            {data?.items.map((n) => (
              <li key={n.id} className={clsx("group/n relative border-b border-ink-700/60 px-4 py-3 pr-8 text-xs", !n.read_at && "bg-ink-800")}>
                <button aria-label="Remove notification" title="Remove" className="absolute right-2 top-2.5 rounded p-1 text-ink-400 opacity-0 hover:bg-ink-700 hover:text-red-300 focus:opacity-100 group-hover/n:opacity-100"
                  onClick={async () => { await api(`/notifications/${n.id}`, { method: "DELETE" }); reload(); }}><X className="h-3.5 w-3.5" /></button>
                <div className="flex items-center gap-2">
                  <span className={clsx("h-1.5 w-1.5 rounded-full", { error: "bg-red-400", warning: "bg-amber-400", success: "bg-emerald-400", info: "bg-brand-400" }[n.kind as string] || "bg-ink-400")} />
                  {n.link?.startsWith("/") ? <Link href={n.link} className="font-medium text-ink-50 hover:underline" onClick={() => setOpen(false)}>{n.title}</Link>
                    : <span className="font-medium text-ink-50">{n.title}</span>}
                </div>
                {n.body && <p className="mt-1 line-clamp-3 break-words text-ink-300" title={n.body}>{n.body}</p>}
                <p className="mt-1 text-ink-400">{ago(n.created_at)}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Back / Forward through the pages you visited, like a web browser.
// Buttons in the top bar, ⌘[ / ⌘] (Ctrl on Windows), Alt+← / Alt+→ and the mouse's side buttons.
function HistoryNav() {
  const router = useRouter();
  const path = usePathname();
  const [can, setCan] = useState({ back: true, fwd: true });
  useEffect(() => {
    // the Navigation API (Chromium / Electron) knows whether there is somewhere to go
    const nav = (window as any).navigation;
    const update = () => { if (nav && "canGoBack" in nav) setCan({ back: !!nav.canGoBack, fwd: !!nav.canGoForward }); };
    update();
    nav?.addEventListener?.("currententrychange", update);
    return () => nav?.removeEventListener?.("currententrychange", update);
  }, [path]);
  useEffect(() => {
    const typing = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      // Alt+arrows move the playhead in the video editor, so only use them elsewhere
      const inEditor = /^\/video\/[^/]+/.test(window.location.pathname);
      if ((mod && !e.shiftKey && !e.altKey && e.key === "[") || (e.altKey && !mod && e.key === "ArrowLeft" && !inEditor)) { e.preventDefault(); router.back(); }
      else if ((mod && !e.shiftKey && !e.altKey && e.key === "]") || (e.altKey && !mod && e.key === "ArrowRight" && !inEditor)) { e.preventDefault(); router.forward(); }
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button === 3) { e.preventDefault(); router.back(); }
      else if (e.button === 4) { e.preventDefault(); router.forward(); }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mouseup", onMouse); };
  }, [router]);
  const btn = "rounded-lg p-2 text-ink-200 hover:bg-ink-700 hover:text-ink-50 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent";
  return (
    <div className="flex items-center">
      <button aria-label="Back" title="Back (⌘[)" className={btn} disabled={!can.back} onClick={() => router.back()}><ArrowLeft className="h-4 w-4" /></button>
      <button aria-label="Forward" title="Forward (⌘])" className={btn} disabled={!can.fwd} onClick={() => router.forward()}><ArrowRight className="h-4 w-4" /></button>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [mobile, setMobile] = useState(false);
  // account pages that work signed out
  const isLogin = ["/login", "/forgot-password", "/reset-password", "/verify-email", "/setup"].some((p) => path.startsWith(p));

  useEffect(() => {
    if (isLogin) return;
    api<Me>("/auth/me").then(setMe).catch((e) => {
      // signed out, session revoked or expired → sign in, then come back here
      if (e?.status === 401) router.replace("/login?next=" + encodeURIComponent(window.location.pathname));
    });
  }, [isLogin, router]);
  useEffect(() => setMobile(false), [path]);

  if (isLogin) return <>{children}</>;
  if (!me) return <div className="flex h-screen items-center justify-center"><Loading label="Starting Coregrow" /></div>;

  const fullBleed = /^\/video\/[^/]+/.test(path);
  const nav = (
    <nav className="flex flex-1 flex-col gap-0.5 px-3" aria-label="Main">
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = href === "/" ? path === "/" : path.startsWith(href);
        return (
          <Link key={href} href={href} className={clsx(
            "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors",
            active ? "bg-brand-500/15 text-brand-300" : "text-ink-200 hover:bg-ink-800 hover:text-ink-50")}>
            <Icon className="h-4 w-4" /> {label}
          </Link>
        );
      })}
    </nav>
  );
  const sidebar = (
    <div className="flex h-full flex-col bg-ink-900">
      <div className="flex items-center gap-2.5 px-5 py-5">
        <Logo />
        <div>
          <div className="text-[15px] font-semibold tracking-tight">Coregrow <span className="text-brand-400">AI</span></div>
          <div className="text-[10px] uppercase tracking-[0.14em] text-ink-400">Digital workforce</div>
        </div>
      </div>
      {nav}
      <div className="border-t border-ink-700 p-4 text-[11px] leading-relaxed text-ink-400">
        We Listen. We Seek the Solution.<br />We Share the Success.
      </div>
    </div>
  );

  return (
    <MeCtx.Provider value={me}>
      <div className="flex h-screen overflow-hidden">
        <aside className="hidden w-60 shrink-0 border-r border-ink-700 lg:block">{sidebar}</aside>
        {mobile && (
          <div className="fixed inset-0 z-[260] flex lg:hidden">
            <div className="w-64 border-r border-ink-700">{sidebar}</div>
            <button aria-label="Close menu" className="flex-1 bg-black/60" onClick={() => setMobile(false)} />
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="relative z-[250] flex h-14 shrink-0 items-center justify-between gap-3 border-b border-ink-700 bg-ink-900 px-4">
            <div className="flex items-center gap-2">
              <button aria-label="Open menu" className="rounded-lg p-2 hover:bg-ink-700 lg:hidden" onClick={() => setMobile(true)}><Menu className="h-5 w-5" /></button>
              <HistoryNav />
              <span className="text-xs text-ink-300">{me.profile?.company || "Coregrow"} · <span className="capitalize">{me.user.role}</span></span>
            </div>
            <div className="flex items-center gap-1">
              <Notifications />
              <span className="hidden px-2 text-xs text-ink-300 sm:inline">{me.user.email}</span>
              <button aria-label="Sign out" className="rounded-lg p-2 text-ink-200 hover:bg-ink-700"
                onClick={async () => { await api("/auth/logout", { method: "POST" }).catch(() => {}); router.push("/login"); }}>
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </header>
          <main className={clsx("flex-1 overflow-y-auto", !fullBleed && "px-4 py-6 md:px-8")}>
            {fullBleed ? children : <div className="mx-auto max-w-7xl">{children}</div>}
          </main>
        </div>
      </div>
    </MeCtx.Provider>
  );
}

export function MobileClose({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick}><X className="h-4 w-4" /></button>;
}
