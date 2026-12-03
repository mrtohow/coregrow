"use client";
import { ChevronDown, ExternalLink, Send } from "lucide-react";
import { useState } from "react";
import { api } from "@/lib/api";
import { ago } from "@/lib/format";
import { Badge, Button, DeleteButton, Empty, ErrorBox, Input, StatusBadge, Textarea } from "./ui";

export function Evidence({ data }: { data: any }) {
  return (
    <div className="space-y-4 text-sm">
      {data.topics?.map((t: any, i: number) => (
        <div key={i} className="rounded-lg bg-ink-900/60 p-3">
          <div className="font-medium">{t.title}</div>
          <p className="mt-1 text-ink-300">{t.why_now}</p>
          <ul className="mt-2 space-y-1">
            {t.evidence?.map((e: any, j: number) => (
              <li key={j} className="flex items-start gap-2 text-xs">
                <Badge tone={e.verified && e.source_url ? "green" : "amber"}>{e.verified && e.source_url ? "verified" : "unverified"}</Badge>
                <span className="flex-1">{e.claim}{e.source_url && <> — <a className="text-brand-300 hover:underline" href={e.source_url} target="_blank" rel="noreferrer noopener">source</a></>}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {data.competitors?.map((c: any, i: number) => (
        <div key={i} className="rounded-lg bg-ink-900/60 p-3 text-xs">
          <div className="text-sm font-medium">{c.name}</div>
          <p className="mt-1"><span className="text-ink-400">Strengths:</span> {c.strengths?.join("; ")}</p>
          <p><span className="text-ink-400">Gaps:</span> {c.gaps?.join("; ")}</p>
        </div>
      ))}
      {!!data.assumptions?.length && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
          <div className="mb-1 font-medium text-amber-200">Assumptions (not verified)</div>
          <ul className="list-disc space-y-0.5 pl-4 text-amber-100/80">{data.assumptions.map((a: string, i: number) => <li key={i}>{a}</li>)}</ul>
        </div>
      )}
      {!!data.sources?.length && (
        <div className="text-xs"><div className="mb-1 text-ink-400">Sources consulted</div>
          <ul className="space-y-0.5">{data.sources.map((s: any) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-brand-300 hover:underline">{s.title?.slice(0, 90) || s.url} <ExternalLink className="h-3 w-3" /></a></li>)}</ul>
        </div>
      )}
    </div>
  );
}

export function ContentItemCard({ item, onChange }: { item: any; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true); setErr(null);
    try { await api(`/content/${item.id}`, { method: "PATCH", json: { title, body } }); setEdit(false); onChange(); } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }
  async function submit() {
    setBusy(true); setErr(null);
    try { await api(`/content/${item.id}/submit`, { method: "POST" }); onChange(); } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  return (
    <li className="rounded-xl border border-ink-700 bg-ink-850">
      <div className="flex items-center pr-2">
        <button className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Badge tone="blue">{item.kind}</Badge>
          {item.platform && <Badge>{item.platform}</Badge>}
          <span className="flex-1 truncate text-sm font-medium">{item.title}</span>
          <StatusBadge status={item.status} />
          <span className="hidden text-[11px] text-ink-400 sm:inline">{ago(item.created_at)}</span>
          <ChevronDown className={`h-4 w-4 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        <DeleteButton title={`Delete this ${item.kind}`} confirm={item.status === "published" ? "Delete here? (stays on the platform)" : "Delete?"}
          onDelete={async () => { await api(`/content/${item.id}`, { method: "DELETE" }); onChange(); }} />
      </div>
      {open && (
        <div className="space-y-3 border-t border-ink-700 px-4 py-4">
          {item.approval?.owner_notes && <div className="rounded-lg bg-amber-500/10 p-3 text-xs text-amber-200"><b>Your notes:</b> {item.approval.owner_notes}</div>}
          {edit ? (
            <>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} />
              <Textarea value={body} onChange={(e) => setBody(e.target.value)} className="min-h-[220px] font-mono text-xs" />
            </>
          ) : (
            <>
              {item.preview_url && /* eslint-disable-next-line @next/next/no-img-element */ <img src={item.preview_url} alt="" className="max-h-72 rounded-lg" />}
              {item.body && <pre className="whitespace-pre-wrap break-words font-sans text-sm text-ink-100">{item.body}</pre>}
              {item.kind === "research" && <Evidence data={item.data} />}
              {item.data?.hashtags?.length > 0 && <p className="text-xs text-brand-300">{item.data.hashtags.join(" ")}</p>}
            </>
          )}
          <ErrorBox error={err} />
          {item.status !== "published" && (
            <div className="flex flex-wrap gap-2">
              {edit ? <><Button size="sm" loading={busy} onClick={save}>Save</Button><Button size="sm" variant="ghost" onClick={() => setEdit(false)}>Cancel</Button></>
                : <Button size="sm" variant="secondary" onClick={() => setEdit(true)}>Edit</Button>}
              {["draft", "changes_requested", "rejected"].includes(item.status) && !edit && (
                <Button size="sm" loading={busy} onClick={submit}><Send className="h-3.5 w-3.5" /> Send for approval</Button>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function ContentList({ items, onChange, empty }: { items?: any[]; onChange: () => void; empty: string }) {
  if (!items) return null;
  if (!items.length) return <Empty title={empty} />;
  return <ul className="space-y-3">{items.map((i) => <ContentItemCard key={i.id + i.updated_at} item={i} onChange={onChange} />)}</ul>;
}
