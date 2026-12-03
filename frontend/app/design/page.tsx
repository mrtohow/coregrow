"use client";
import { ImagePlus, Palette, Send, Wand2 } from "lucide-react";
import { useState } from "react";
import { TaskView, useAgentRun } from "@/components/TaskView";
import { Button, Card, DeleteButton, Empty, ErrorBox, Input, Label, PageHeader, Select, StatusBadge, Textarea } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { uploadFile } from "@/lib/upload";

function DesignEditor({ item, onDone }: { item: any; onDone: () => void }) {
  const [layers, setLayers] = useState<any[]>(item.data.design.layers);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (i: number, patch: any) => setLayers(layers.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="space-y-3 border-t border-ink-700 p-4">
      {layers.map((l, i) => (
        <div key={l.id || i} className="grid grid-cols-[90px_1fr] items-center gap-2 text-xs">
          <span className="text-ink-300">{l.id || l.type}</span>
          {l.type === "text" ? (
            <div className="flex gap-2">
              <Input value={l.text} onChange={(e) => set(i, { text: e.target.value })} />
              <input aria-label="Text colour" type="color" value={l.color?.slice(0, 7) || "#ffffff"} onChange={(e) => set(i, { color: e.target.value })} className="h-9 w-10 rounded bg-transparent" />
              <Input aria-label="Size" type="number" value={l.size} onChange={(e) => set(i, { size: Number(e.target.value) })} className="w-20" />
            </div>
          ) : (
            <label className="flex items-center gap-2"><input type="checkbox" checked={l.visible !== false} onChange={(e) => set(i, { visible: e.target.checked })} /> visible</label>
          )}
        </div>
      ))}
      <ErrorBox error={err} />
      <Button size="sm" loading={busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { await api(`/designs/${item.id}`, { method: "PUT", json: { design: { ...item.data.design, layers } } }); onDone(); } catch (e: any) { setErr(e.message); }
        setBusy(false);
      }}>Re-render design</Button>
    </div>
  );
}

export default function DesignStudio() {
  const formats = useApi<Record<string, { width: number; height: number }>>("/designs/formats");
  const items = useApi<any[]>("/content?kind=design", { poll: 0 });
  const agent = useAgentRun();
  const [fmt, setFmt] = useState("youtube_thumbnail");
  const [headline, setHeadline] = useState("");
  const [subline, setSubline] = useState("");
  const [bg, setBg] = useState<{ id: string; name: string } | null>(null);
  const [upMsg, setUpMsg] = useState("");
  const [titles, setTitles] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  return (
    <>
      <PageHeader title="Design Studio" subtitle="Thumbnails and social graphics in your brand colours. Every design stays editable — layers, not flattened images." />
      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <div className="space-y-6">
          <Card title="New design from brand template">
            <div className="space-y-3">
              <div><Label>Format</Label>
                <Select value={fmt} onChange={(e) => setFmt(e.target.value)}>
                  {formats.data && Object.entries(formats.data).map(([k, v]) => <option key={k} value={k}>{k.replace(/_/g, " ")} — {v.width}×{v.height}</option>)}
                </Select>
              </div>
              <div><Label>Headline</Label><Input value={headline} onChange={(e) => setHeadline(e.target.value)} maxLength={120} /></div>
              <div><Label>Subline</Label><Input value={subline} onChange={(e) => setSubline(e.target.value)} /></div>
              <div>
                <Label hint="optional">Background image</Label>
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-ink-600 px-3 py-2 text-xs text-ink-300 hover:border-brand-500">
                  <ImagePlus className="h-4 w-4" /> {bg ? bg.name : upMsg || "Upload JPG/PNG"}
                  <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={async (e) => {
                    const f = e.target.files?.[0]; if (!f) return;
                    try { const m = await uploadFile(f, null, (p) => setUpMsg(`${Math.round((p.sent / p.total) * 100)}%`)); setBg({ id: m.id, name: f.name }); }
                    catch (er: any) { setErr(er.message); }
                  }} />
                </label>
              </div>
              <ErrorBox error={err} />
              <Button loading={busy} disabled={!headline.trim()} onClick={async () => {
                setBusy(true); setErr(null);
                try { await api("/designs", { method: "POST", json: { format: fmt, headline, subline, background_media_id: bg?.id || null } }); items.reload(); setHeadline(""); setSubline(""); }
                catch (e: any) { setErr(e.message); }
                setBusy(false);
              }}><Palette className="h-4 w-4" /> Create design</Button>
            </div>
          </Card>
          <Card title="AI Graphic Designer">
            <div className="space-y-3">
              <div><Label hint="one per line">Video titles</Label><Textarea value={titles} onChange={(e) => setTitles(e.target.value)} /></div>
              <Button variant="secondary" loading={agent.busy} disabled={!titles.trim()} onClick={() => agent.run("Design thumbnails", [{
                key: "d", agent: "designer", action: "thumbnails", params: { titles: titles.split("\n").map((t) => t.trim()).filter(Boolean), format: fmt } }])}>
                <Wand2 className="h-4 w-4" /> Generate thumbnails
              </Button>
              <p className="text-[11px] text-ink-400">Generates a photographic background with OpenAI image generation, then composes headline, brand colour and logo as editable layers.</p>
            </div>
          </Card>
          <ErrorBox error={agent.error} />
          {agent.taskId && <TaskView taskId={agent.taskId} />}
        </div>
        <div>
          <ErrorBox error={items.error} onRetry={items.reload} />
          {items.data && !items.data.length && <Empty icon={<Palette className="h-6 w-6" />} title="No designs yet">Create one from the brand template or ask the AI designer.</Empty>}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.data?.map((d) => (
              <div key={d.id + d.updated_at} className="overflow-hidden rounded-xl border border-ink-700 bg-ink-850">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {d.preview_url ? <img src={d.preview_url} alt={d.title} className="aspect-video w-full bg-ink-900 object-contain" /> : <div className="aspect-video bg-ink-900" />}
                <div className="flex items-center justify-between gap-2 p-3">
                  <span className="truncate text-sm">{d.title}</span>
                  <span className="flex shrink-0 items-center gap-1"><StatusBadge status={d.status} />
                    <DeleteButton title="Delete this design" onDelete={async () => { await api(`/content/${d.id}`, { method: "DELETE" }); items.reload(); }} /></span>
                </div>
                <div className="flex gap-2 px-3 pb-3">
                  <Button size="sm" variant="secondary" onClick={() => setEditing(editing === d.id ? null : d.id)}>Edit layers</Button>
                  {["draft", "changes_requested"].includes(d.status) && (
                    <Button size="sm" onClick={async () => { await api(`/content/${d.id}/submit`, { method: "POST" }).catch((e) => setErr(e.message)); items.reload(); }}><Send className="h-3.5 w-3.5" /> Approval</Button>
                  )}
                </div>
                {editing === d.id && d.data?.design && <DesignEditor item={d} onDone={() => { setEditing(null); items.reload(); }} />}
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
