"use client";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, Card, DeleteButton, ErrorBox, Input, Label, PageHeader, Select } from "@/components/ui";
import { api, useApi } from "@/lib/api";

const PLAT_COLOR: Record<string, string> = { youtube: "bg-red-500/20 text-red-200", instagram: "bg-pink-500/20 text-pink-200", tiktok: "bg-cyan-500/20 text-cyan-200", linkedin: "bg-sky-500/20 text-sky-200", facebook: "bg-blue-500/20 text-blue-200" };

export default function CalendarPage() {
  const [month, setMonth] = useState(() => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d; });
  const start = new Date(month); start.setDate(1 - ((month.getDay() + 6) % 7));
  const end = new Date(start); end.setDate(start.getDate() + 42);
  const q = useApi<any>(`/calendar?start=${start.toISOString()}&end=${end.toISOString()}`);
  const [form, setForm] = useState({ title: "", date: "", time: "12:00", platform: "" });
  const [err, setErr] = useState<string | null>(null);

  const byDay = useMemo(() => {
    const m: Record<string, any[]> = {};
    const add = (iso: string, x: any) => { const k = new Date(iso).toDateString(); (m[k] ||= []).push(x); };
    q.data?.entries.forEach((e: any) => add(e.scheduled_at, { ...e, type: "entry" }));
    q.data?.posts.forEach((p: any) => add(p.scheduled_at, { ...p, type: "post" }));
    return m;
  }, [q.data]);

  const days = Array.from({ length: 42 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return d; });

  return (
    <>
      <PageHeader title="Content Calendar" subtitle="Plans from the Content Strategist and your scheduled posts in one view (Europe/London)." />
      <div className="grid gap-6 xl:grid-cols-[1fr_300px]">
        <Card title={month.toLocaleDateString("en-GB", { month: "long", year: "numeric" })} action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft className="h-4 w-4" /></Button>
            <Button size="sm" variant="ghost" onClick={() => { const d = new Date(); d.setDate(1); setMonth(d); }}>Today</Button>
            <Button size="sm" variant="ghost" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight className="h-4 w-4" /></Button>
          </div>}>
          <ErrorBox error={q.error} onRetry={q.reload} />
          <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg bg-ink-700 text-xs">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="bg-ink-900 px-2 py-1.5 text-ink-400">{d}</div>)}
            {days.map((d) => {
              const items = byDay[d.toDateString()] || [];
              const today = d.toDateString() === new Date().toDateString();
              return (
                <div key={d.toISOString()} className={`min-h-[92px] bg-ink-850 p-1.5 ${d.getMonth() !== month.getMonth() ? "opacity-40" : ""}`}>
                  <div className={`mb-1 text-[11px] ${today ? "font-bold text-brand-300" : "text-ink-300"}`}>{d.getDate()}</div>
                  {items.map((x) => (
                    <div key={x.id} title={x.notes || x.title} className={`group/item mb-1 flex items-center rounded px-1 py-0.5 text-[10px] ${PLAT_COLOR[x.platform] || "bg-ink-700 text-ink-200"} ${x.status === "cancelled" ? "line-through opacity-50" : ""}`}>
                      <span className="min-w-0 flex-1 truncate">{new Date(x.scheduled_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} {x.title}{x.type === "post" ? ` · ${x.status}` : ""}</span>
                      {x.type === "entry" && <button aria-label={`Remove ${x.title}`} title="Remove from calendar" className="ml-0.5 hidden shrink-0 rounded px-0.5 hover:bg-black/30 group-hover/item:block"
                        onClick={async () => { try { await api(`/calendar/${x.id}`, { method: "DELETE" }); q.reload(); } catch (e: any) { setErr(e.message); } }}>×</button>}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </Card>
        <Card title="Plan an item">
          <div className="space-y-3">
            <div><Label>Title</Label><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-2">
              <div><Label>Date</Label><Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} /></div>
              <div><Label>Time</Label><Input type="time" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} /></div>
            </div>
            <div><Label>Platform</Label><Select value={form.platform} onChange={(e) => setForm({ ...form, platform: e.target.value })}>
              <option value="">—</option>{["youtube", "instagram", "tiktok", "linkedin", "facebook"].map((p) => <option key={p}>{p}</option>)}</Select></div>
            <ErrorBox error={err} />
            <Button disabled={!form.title || !form.date} onClick={async () => {
              try { await api("/calendar", { method: "POST", json: { title: form.title, platform: form.platform || null, scheduled_at: new Date(`${form.date}T${form.time}`).toISOString() } }); setForm({ ...form, title: "" }); q.reload(); }
              catch (e: any) { setErr(e.message); }
            }}><Plus className="h-4 w-4" /> Add to calendar</Button>
            <p className="text-[11px] text-ink-400">Planned items are reminders. Actual publishing is scheduled from Publishing after approval.</p>
          </div>
        </Card>
        <Card title="This month" className="xl:col-start-2">
          {!q.data?.entries.length && !q.data?.posts.length && <p className="text-xs text-ink-400">Nothing planned in this view.</p>}
          <ul className="space-y-1 text-xs">
            {[...(q.data?.entries || []).map((e: any) => ({ ...e, type: "entry" })), ...(q.data?.posts || []).map((p: any) => ({ ...p, type: "post" }))]
              .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at)).map((x) => (
              <li key={x.type + x.id} className="flex items-center gap-2 rounded-md px-1 py-0.5 hover:bg-ink-800">
                <span className="w-20 shrink-0 text-ink-400">{new Date(x.scheduled_at).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} {new Date(x.scheduled_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>
                <span className="min-w-0 flex-1 truncate" title={x.title}>{x.title}{x.type === "post" ? ` · ${x.platform} post (${x.status})` : ""}</span>
                <DeleteButton title={x.type === "post" ? "Remove this post from publishing" : "Remove from calendar"} confirm="Remove?"
                  onDelete={async () => { await api(x.type === "post" ? `/publishing/posts/${x.id}` : `/calendar/${x.id}`, { method: "DELETE" }); q.reload(); }} />
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}
