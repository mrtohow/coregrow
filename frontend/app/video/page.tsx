"use client";
import { Clapperboard, Copy, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, Card, Empty, ErrorBox, Input, PageHeader, Skeleton, Stat } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { ago, bytes } from "@/lib/format";

export default function VideoProjects() {
  const projects = useApi<any[]>("/projects");
  const storage = useApi<any>("/media/storage");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function create() {
    setBusy(true); setErr(null);
    try { const p = await api("/projects", { method: "POST", json: { name, kind: "video" } }); window.location.href = `/video/${p.id}`; }
    catch (e: any) { setErr(e.message); setBusy(false); }
  }

  return (
    <>
      <PageHeader title="Coregrow Video Editor" subtitle="Native multi-track editing, Sony S-Log3 colour pipeline, AI auto-edit and genuine 4K export. Projects save as editable .cgproj — never flattened." />
      <div className="mb-6 grid gap-4 md:grid-cols-[1fr_auto]">
        <Card>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create(); }}>
            <Input placeholder="New project name, e.g. Spring launch film" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" loading={busy} disabled={!name.trim()}><Plus className="h-4 w-4" /> Create</Button>
          </form>
          <ErrorBox error={err} />
        </Card>
        {storage.data && <Stat label="Storage used" value={`${bytes(storage.data.used_bytes)}`} hint={`of ${bytes(storage.data.quota_bytes)} (${storage.data.percent}%) · ${storage.data.backend}`} />}
      </div>
      <ErrorBox error={projects.error} onRetry={projects.reload} />
      {!projects.data && !projects.error && <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28" />)}</div>}
      {projects.data && !projects.data.filter((p) => p.kind === "video").length && (
        <Empty icon={<Clapperboard className="h-6 w-6" />} title="No video projects yet">Create a project, then upload your footage. The AI analyses every clip for exposure, focus, white balance, shake and audio.</Empty>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {projects.data?.filter((p) => p.kind === "video").map((p) => (
          <div key={p.id} className="group rounded-xl border border-ink-700 bg-ink-850 p-4 transition-colors hover:border-brand-500/60">
            <Link href={`/video/${p.id}`} className="block">
              <div className="text-sm font-semibold group-hover:text-brand-300">{p.name}</div>
              <div className="mt-1 text-xs text-ink-400">{p.media_count} media · {p.timelines.length} timeline(s) · {ago(p.updated_at)}</div>
              <div className="mt-2 flex flex-wrap gap-1">{p.timelines.slice(0, 3).map((t: any) => <span key={t.id} className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-ink-300">{t.name} {t.width}×{t.height}</span>)}</div>
            </Link>
            <button className="mt-3 inline-flex items-center gap-1 text-[11px] text-ink-400 hover:text-ink-100" onClick={async () => { await api(`/projects/${p.id}/duplicate`, { method: "POST" }); projects.reload(); }}><Copy className="h-3 w-3" /> Duplicate</button>
          </div>
        ))}
      </div>
    </>
  );
}
