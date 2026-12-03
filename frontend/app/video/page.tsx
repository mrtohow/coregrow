"use client";
import { Clapperboard, Copy, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, Card, Empty, ErrorBox, Input, PageHeader, Skeleton, Stat } from "@/components/ui";
import { useMe } from "@/components/AppShell";
import { api, useApi } from "@/lib/api";
import { ago, bytes } from "@/lib/format";

export default function VideoProjects() {
  const projects = useApi<any[]>("/projects");
  const storage = useApi<any>("/media/storage");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState<{ id: string; name: string } | null>(null);
  const owner = useMe()?.user.role === "owner";

  async function create() {
    setBusy(true); setErr(null);
    try { const p = await api("/projects", { method: "POST", json: { name, kind: "video" } }); window.location.href = `/video/${p.id}`; }
    catch (e: any) { setErr(e.message); setBusy(false); }
  }

  return (
    <>
      <PageHeader title="CoreGrow Video Editor" subtitle="Native multi-track editing, Sony S-Log3 colour pipeline, AI auto-edit and genuine 4K export. Projects save as editable .cgproj — never flattened." />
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
            <button className="ml-4 mt-3 inline-flex items-center gap-1 text-[11px] text-ink-400 hover:text-red-300" onClick={() => setDel({ id: p.id, name: p.name })}><Trash2 className="h-3 w-3" /> Delete</button>
          </div>
        ))}
      </div>
      {del && <DeleteProject project={del} owner={owner} onClose={() => setDel(null)} onDeleted={() => { setDel(null); projects.reload(); storage.reload(); }} />}
    </>
  );
}

/** Asks before deleting: shows what goes, and lets the owner also free the space used by this project's uploads. */
function DeleteProject({ project, owner, onClose, onDeleted }: { project: { id: string; name: string }; owner: boolean; onClose: () => void; onDeleted: () => void }) {
  const pv = useApi<any>(`/projects/${project.id}/delete-preview`);
  const [media, setMedia] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = pv.data;
  return (
    <div className="fixed inset-0 z-[300] grid place-items-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={`Delete ${project.name}`}
      onKeyDown={(e) => { if (e.key === "Escape") onClose(); }} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md rounded-xl border border-ink-700 bg-ink-850 p-5 shadow-xl">
        <h2 className="text-base font-semibold">Delete “{project.name}”?</h2>
        <ErrorBox error={pv.error || err} />
        {!d ? <Skeleton className="mt-3 h-16" /> : (
          <div className="mt-3 space-y-3 text-sm text-ink-200">
            <p>This removes the project, its {d.timelines} timeline(s), their saved versions and {d.renders} render record(s). It can&apos;t be undone.</p>
            {d.busy > 0 && <p className="rounded-lg bg-amber-500/10 p-2 text-amber-200">A render is still running. Cancel it in the editor first.</p>}
            {owner && d.media_files > 0 ? (
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-ink-700 p-3">
                <input type="checkbox" className="mt-1" checked={media} onChange={(e) => setMedia(e.target.checked)} />
                <span>Also delete the {d.media_files} uploaded video(s) and renders only this project uses (frees {bytes(d.media_bytes)}).
                  <span className="mt-1 block text-xs text-ink-400">Unticked, they stay in your media library. Videos other projects or posts use are always kept. Your own files elsewhere on this computer are never touched.</span></span>
              </label>
            ) : <p className="text-xs text-ink-400">Uploaded videos stay in your media library{d.media_files === 0 ? " (other projects or posts use them)" : ""}.</p>}
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} autoFocus>Cancel</Button>
          <Button variant="danger" loading={busy} disabled={!d || d.busy > 0} onClick={async () => {
            setBusy(true); setErr(null);
            try { await api(`/projects/${project.id}${media ? "?delete_media=true" : ""}`, { method: "DELETE" }); onDeleted(); }
            catch (e: any) { setErr(e.message); setBusy(false); }
          }}><Trash2 className="h-4 w-4" /> Delete project</Button>
        </div>
      </div>
    </div>
  );
}
