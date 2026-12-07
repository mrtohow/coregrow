"use client";
import { CheckCircle2, MessageSquareWarning, ShieldCheck, XCircle } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, DeleteButton, Empty, ErrorBox, PageHeader, StatusBadge, Textarea } from "@/components/ui";
import { Evidence } from "@/components/ContentList";
import { useMe } from "@/components/AppShell";
import { api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";

function ApprovalCard({ a, onDone, canDecide }: { a: any; onDone: () => void; canDecide: boolean }) {
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const c = a.content;
  const r = a.ai_review || {};
  async function decide(decision: string) {
    setBusy(decision); setErr(null);
    try { await api(`/approvals/${a.id}/decide`, { method: "POST", json: { decision, notes } }); onDone(); } catch (e: any) { setErr(e.message); }
    setBusy(null);
  }
  return (
    <Card title={<span className="flex items-center gap-2"><Badge tone="blue">{c.kind}</Badge>{c.platform && <Badge>{c.platform}</Badge>}<span className="truncate">{c.title}</span></span>} action={<span className="flex items-center gap-1"><StatusBadge status={a.status} />
      <DeleteButton label="Remove from Approval Centre" title="Remove from Approval Centre (the content stays as a draft)" confirm="Remove request?"
        onDelete={async () => { await api(`/approvals/${a.id}`, { method: "DELETE" }); onDone(); }} />
      <DeleteButton label="Delete content" title={`Delete this ${c.kind} completely`} confirm={`Delete the ${c.kind}?`}
        className="ml-0.5" onDelete={async () => { await api(`/content/${c.id}`, { method: "DELETE" }); onDone(); }} /></span>}>
      <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
        <div className="space-y-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {c.video_url ? (
            <video src={c.video_url} poster={c.preview_url || undefined} controls preload="metadata" className="max-h-96 w-full rounded-lg bg-black" />
          ) : c.preview_url && <img src={c.preview_url} alt="" className="max-h-80 rounded-lg" />}
          {c.media && <p className="text-xs text-ink-400">{c.media.filename} {c.media.width ? `· ${c.media.width}×${c.media.height}` : ""}</p>}
          {c.data?.plan?.label && <p className="text-xs"><Badge tone={c.data.plan.upscaled ? "amber" : "green"}>{c.data.plan.label}</Badge></p>}
          {c.body && <pre className="max-h-96 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-ink-900 p-3 font-sans text-sm">{c.body}</pre>}
          {c.kind === "research" && <Evidence data={c.data} />}
          {c.data?.hashtags?.length > 0 && <p className="text-xs text-brand-300">{c.data.hashtags.join(" ")}</p>}
        </div>
        <div className="space-y-3 text-xs">
          <div className="rounded-lg border border-ink-700 p-3">
            <div className="mb-2 flex items-center gap-2 font-medium"><ShieldCheck className="h-4 w-4 text-brand-400" /> AI review {r.score !== undefined && <Badge tone={r.score >= 7 ? "green" : "amber"}>{r.score}/10</Badge>}</div>
            {r.error && <p className="text-amber-300">{r.error}</p>}
            {!r.score && !r.error && <p className="text-ink-400">No AI review (no AI key saved in Settings).</p>}
            {r.strengths?.length > 0 && <><p className="mt-1 text-ink-400">Strengths</p><ul className="list-disc pl-4">{r.strengths.map((s: string, i: number) => <li key={i}>{s}</li>)}</ul></>}
            {r.risks?.length > 0 && <><p className="mt-2 text-ink-400">Risks</p><ul className="list-disc pl-4 text-amber-200">{r.risks.map((s: string, i: number) => <li key={i}>{s}</li>)}</ul></>}
            {r.fact_check_needed?.length > 0 && <><p className="mt-2 text-ink-400">Check before publishing</p><ul className="list-disc pl-4 text-amber-200">{r.fact_check_needed.map((s: string, i: number) => <li key={i}>{s}</li>)}</ul></>}
          </div>
          {a.status === "pending" && canDecide && (
            <>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes or requested changes…" className="min-h-[70px] text-xs" />
              <ErrorBox error={err} />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" loading={busy === "approve"} onClick={() => decide("approve")}><CheckCircle2 className="h-3.5 w-3.5" /> Approve</Button>
                <Button size="sm" variant="secondary" loading={busy === "request_changes"} onClick={() => decide("request_changes")}><MessageSquareWarning className="h-3.5 w-3.5" /> Request changes</Button>
                <Button size="sm" variant="ghost" loading={busy === "reject"} onClick={() => decide("reject")}><XCircle className="h-3.5 w-3.5" /> Reject</Button>
              </div>
            </>
          )}
          {a.owner_notes && <p className="text-ink-300"><b>Notes:</b> {a.owner_notes}</p>}
          <p className="text-ink-400">Requested {ago(a.created_at)}{a.decided_at ? ` · decided ${ago(a.decided_at)}` : ""}</p>
        </div>
      </div>
    </Card>
  );
}

export default function Approvals() {
  const me = useMe();
  const [status, setStatus] = useState("pending");
  const q = useApi<any[]>(`/approvals?status=${status}`);
  return (
    <>
      <PageHeader title="Approval Centre" subtitle="AI creates → AI reviews → you review → you approve. Nothing is published without your explicit approval, and editing approved content requires approval again." />
      <div className="mb-4 flex gap-2">
        {["pending", "approved", "changes_requested", "rejected", "all"].map((s) => (
          <button key={s} onClick={() => setStatus(s)} className={`rounded-full px-3 py-1 text-xs capitalize ${status === s ? "bg-brand-500 text-white" : "bg-ink-800 text-ink-200"}`}>{s.replace("_", " ")}</button>
        ))}
      </div>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.data && !q.data.length && <Empty icon={<CheckCircle2 className="h-6 w-6" />} title={status === "pending" ? "Nothing waiting for approval" : "Nothing here"} />}
      <div className="space-y-4">{q.data?.map((a) => <ApprovalCard key={a.id} a={a} onDone={q.reload} canDecide={me?.user.role === "owner"} />)}</div>
    </>
  );
}
