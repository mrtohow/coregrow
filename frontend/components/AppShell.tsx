"use client";
import clsx from "clsx";
import {
  ArrowLeft, ArrowRight, BarChart3, Bell, BookImage, CalendarDays, CheckCircle2, ChevronDown, Clapperboard, Cpu, LayoutDashboard, LogOut, Palette, PenSquare,
  Moon, Search, Send, Settings, Sparkles, Sun, X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, ReactNode, useContext, useEffect, useRef, useState } from "react";
import { API_URL, api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";
import { Loading } from "./ui";

type NavItem = { href: string; label: string; icon: typeof LayoutDashboard; hint?: string };
type NavEntry = NavItem | { label: string; icon: typeof LayoutDashboard; items: NavItem[] };

/** The main menu: single pages, and groups that open a list of related pages. */
export const NAV: NavEntry[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { label: "AI & Insights", icon: Sparkles, items: [
    { href: "/command", label: "AI Command Centre", icon: Sparkles, hint: "Give the AI workforce an instruction" },
    { href: "/research", label: "AI Research", icon: Search, hint: "Trends, competitors and topic ideas" },
    { href: "/analytics", label: "Analytics & Reports", icon: BarChart3, hint: "How your posts are performing" },
  ] },
  { label: "Content & Publishing", icon: PenSquare, items: [
    { href: "/content", label: "Content Studio", icon: PenSquare, hint: "Write posts, captions and scripts" },
    { href: "/approvals", label: "Approval Centre", icon: CheckCircle2, hint: "Review before anything goes out" },
    { href: "/calendar", label: "Content Calendar", icon: CalendarDays, hint: "What goes out, and when" },
    { href: "/publishing", label: "Publishing", icon: Send, hint: "Scheduled and published posts" },
  ] },
  { label: "Creative Studio", icon: Palette, items: [
    { href: "/design", label: "Design Studio", icon: Palette, hint: "Graphics and branded images" },
    { href: "/video", label: "Video Editor", icon: Clapperboard, hint: "Edit, colour and export videos" },
  ] },
  { label: "Workspace & Settings", icon: Settings, items: [
    { href: "/settings", label: "Settings", icon: Settings, hint: "Account, AI keys and social accounts" },
    { href: "/brand", label: "Brand Library", icon: BookImage, hint: "Logos, colours, fonts and LUTs" },
    { href: "/hardware", label: "Hardware", icon: Cpu, hint: "This computer's GPU and encoders" },
  ] },
];

const isActive = (href: string, path: string) => (href === "/" ? path === "/" : path === href || path.startsWith(href + "/"));

/** A menu group: click to open the list of its pages; closes on a pick, a click outside or Esc. */
function NavGroup({ label, icon: Icon, items, path }: { label: string; icon: typeof LayoutDashboard; items: NavItem[]; path: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const current = items.find((i) => isActive(i.href, path));
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={clsx(
        "flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-[13px] transition-colors",
        current ? "bg-brand-500/15 text-brand-300" : "text-ink-200 hover:bg-ink-800 hover:text-ink-50")}>
        <Icon className="h-4 w-4" /> {label}
        {current && <span className="hidden text-ink-300 xl:inline">· {current.label}</span>}
        <ChevronDown className={clsx("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-[300] mt-1 w-72 rounded-xl border border-ink-700 bg-ink-850 p-1.5 shadow-2xl">
          {items.map(({ href, label: l, icon: I, hint }) => (
            <Link key={href} href={href} role="menuitem" className={clsx("flex items-start gap-3 rounded-lg px-3 py-2",
              isActive(href, path) ? "bg-brand-500/15 text-brand-300" : "text-ink-100 hover:bg-ink-800")}>
              <I className="mt-0.5 h-4 w-4 shrink-0" />
              <span><span className="block text-sm">{l}</span>{hint && <span className="block text-[11px] text-ink-400">{hint}</span>}</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

/** Day / night switch; remembered on this computer. */
function ThemeToggle() {
  const [light, setLight] = useState(false);
  useEffect(() => setLight(document.documentElement.classList.contains("light")), []);
  const flip = () => {
    const next = !light;
    setLight(next);
    document.documentElement.classList.toggle("light", next);
    try { localStorage.setItem("cg-theme", next ? "light" : "dark"); } catch {}
  };
  return (
    <button aria-label={light ? "Switch to night mode" : "Switch to day mode"} title={light ? "Night mode" : "Day mode"} onClick={flip}
      className="rounded-lg p-2 text-ink-200 hover:bg-ink-700 hover:text-ink-50">
      {light ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
    </button>
  );
}

type Me = { user: { id: string; email: string; role: string }; profile: { display_name: string; company: string } | null };
const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx);

export function Logo({ className = "h-7 w-7" }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logo-mark.svg" alt="" className={className} />;
}

/** The desktop app's version; click to check for a newer one (new features arrive as in-app updates). */
function AppVersion() {
  const [v, setV] = useState<string | null>(null);
  useEffect(() => {
    fetch(API_URL.replace(/\/api\/v1$/, "") + "/health").then((r) => r.json()).then((h) => setV(h?.version || null)).catch(() => {});
  }, []);
  if (!v) return null;
  return (
    <button className="shrink-0 rounded-md border border-ink-700 px-1.5 py-0.5 text-[10px] text-ink-300 hover:border-brand-500 hover:text-brand-300"
      title="Check for updates" onClick={() => window.open("coregrow://check-updates")}>v{v}</button>
  );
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
  // account pages that work signed out
  const isLogin = ["/login", "/forgot-password", "/reset-password", "/verify-email", "/setup"].some((p) => path.startsWith(p));

  useEffect(() => {
    if (isLogin) return;
    api<Me>("/auth/me").then(setMe).catch((e) => {
      // signed out, session revoked or expired → sign in, then come back here
      if (e?.status === 401) router.replace("/login?next=" + encodeURIComponent(window.location.pathname));
    });
  }, [isLogin, router]);

  if (isLogin) return <>{children}</>;
  if (!me) return <div className="flex h-screen items-center justify-center"><Loading label="Starting CoreGrow" /></div>;

  const fullBleed = /^\/video\/[^/]+/.test(path);
  // the main menu runs across the top of every page
  const nav = (
    <nav className="flex min-w-0 flex-1 flex-wrap items-center gap-1 px-2" aria-label="Main">
      {NAV.map((e) => "items" in e ? <NavGroup key={e.label} label={e.label} icon={e.icon} items={e.items} path={path} /> : (
        <Link key={e.href} href={e.href} aria-current={isActive(e.href, path) ? "page" : undefined} className={clsx(
          "flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-[13px] transition-colors",
          isActive(e.href, path) ? "bg-brand-500/15 text-brand-300" : "text-ink-200 hover:bg-ink-800 hover:text-ink-50")}>
          <e.icon className="h-4 w-4" /> {e.label}
        </Link>
      ))}
    </nav>
  );

  return (
    <MeCtx.Provider value={me}>
      <div className="flex h-screen flex-col overflow-hidden">
        <header className="relative z-[250] shrink-0 border-b border-ink-700 bg-ink-900">
          <div className="flex h-11 items-center justify-between gap-3 border-b border-ink-800 px-3">
            <div className="flex min-w-0 items-center gap-2">
              <Link href="/" className="flex shrink-0 items-center gap-2 pr-1" title="Dashboard">
                <Logo className="h-6 w-6" />
                <span className="text-sm font-semibold tracking-tight">Core<span className="text-brand-400">Grow</span></span>
              </Link>
              <AppVersion />
              <HistoryNav />
              <span className="hidden truncate text-xs text-ink-300 sm:inline">{me.profile?.company || "CoreGrow"} · <span className="capitalize">{me.user.role}</span></span>
            </div>
            <div className="flex items-center gap-1">
              <ThemeToggle />
              <Notifications />
              <span className="hidden px-2 text-xs text-ink-300 md:inline">{me.user.email}</span>
              <button aria-label="Sign out" title="Sign out" className="rounded-lg p-2 text-ink-200 hover:bg-ink-700"
                onClick={async () => { await api("/auth/logout", { method: "POST" }).catch(() => {}); router.push("/login"); }}>
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
          <div className="flex py-1">{nav}</div>
        </header>
        <main className={clsx("min-h-0 flex-1 overflow-y-auto", !fullBleed && "px-4 py-6 md:px-8")}>
          {fullBleed ? children : <div className="mx-auto max-w-7xl">{children}</div>}
        </main>
      </div>
    </MeCtx.Provider>
  );
}

export function MobileClose({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick}><X className="h-4 w-4" /></button>;
}
