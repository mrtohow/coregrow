"use client";
import { ExternalLink, RotateCcw, Send } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, Card, DeleteButton, Empty, ErrorBox, Input, Label, PageHeader, Select, StatusBadge } from "@/components/ui";
import { useMe } from "@/components/AppShell";
import { SocialConnections } from "@/components/SocialConnections";
import { api, useApi } from "@/lib/api";
import { when } from "@/lib/format";

export default function Publishing() {
  const approved = useApi<any[]>("/content?status=approved");
  const accounts = useApi<any[]>("/social/accounts");
  const me = useMe();
  const posts = useApi<any[]>("/publishing/posts", { poll: (d) => (d?.some((p) => ["scheduled", "queued", "uploading"].includes(p.status)) ? 10000 : 30000) });
  const [sel, setSel] = useState({ item: "", account: "", at: "", privacy: "private" });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const connected = (accounts.data || []).filter((a) => a.status === "connected");
  const providers = useApi<any[]>("/social/providers");
  const chosen = connected.find((a) => a.id === sel.account);
  const publicOnly = !!providers.data?.find((p) => p.platform === chosen?.platform)?.public_only;

  return (
    <>
      <PageHeader title="Publishing" subtitle="Only owner-approved content can be scheduled. A post is marked published only when the platform confirms it." />
      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <div className="space-y-6">
          <Card title="Schedule approved content">
            {!connected.length ? (
              <Empty title="No connected accounts">Press Connect under Social media accounts below first.</Empty>
            ) : !approved.data?.length ? (
              <Empty title="Nothing approved yet">Approve items in the <Link href="/approvals" className="text-brand-300">Approval Centre</Link>.</Empty>
            ) : (
              <div className="space-y-3">
                <div><Label>Approved content</Label><Select value={sel.item} onChange={(e) => setSel({ ...sel, item: e.target.value })}>
                  <option value="">Choose…</option>{approved.data.map((i) => <option key={i.id} value={i.id}>{i.title} ({i.kind})</option>)}</Select></div>
                <div><Label>Account</Label><Select value={sel.account} onChange={(e) => setSel({ ...sel, account: e.target.value })}>
                  <option value="">Choose…</option>{connected.map((a) => <option key={a.id} value={a.id}>{a.platform} · {a.account_name}</option>)}</Select></div>
                <div><Label hint="blank = as soon as possible">When</Label><Input type="datetime-local" value={sel.at} onChange={(e) => setSel({ ...sel, at: e.target.value })} /></div>
                <div><Label hint={publicOnly ? "this platform has no private posts" : undefined}>Visibility</Label><Select value={publicOnly ? "public" : sel.privacy} disabled={publicOnly} onChange={(e) => setSel({ ...sel, privacy: e.target.value })}>
                  {!publicOnly && <><option value="private">Private</option><option value="unlisted">Unlisted</option></>}<option value="public">Public</option></Select></div>
                <ErrorBox error={err} />
                <Button loading={busy} disabled={!sel.item || !sel.account} onClick={async () => {
                  setBusy(true); setErr(null);
                  try {
                    await api("/publishing/schedule", { method: "POST", json: { content_item_id: sel.item, social_account_id: sel.account, privacy: publicOnly ? "public" : sel.privacy, scheduled_at: sel.at ? new Date(sel.at).toISOString() : null } });
                    posts.reload(); approved.reload();
                  } catch (e: any) { setErr(e.message); }
                  setBusy(false);
                }}><Send className="h-4 w-4" /> Schedule</Button>
              </div>
            )}
          </Card>
          <Card title="Social media accounts"><SocialConnections owner={me?.user.role === "owner"} onChange={() => { accounts.reload(); posts.reload(); }} /></Card>
        </div>
        <Card title="Posts" pad={false}>
          <ErrorBox error={posts.error} onRetry={posts.reload} />
          {posts.data && !posts.data.length && <div className="p-4"><Empty title="No posts yet" /></div>}
          <ul className="divide-y divide-ink-700">
            {posts.data?.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                <Badge>{p.platform}</Badge>
                <span className="flex-1 truncate">{p.title}</span>
                <span className="text-xs text-ink-400">{p.status === "published" ? when(p.published_at) : when(p.scheduled_at)}</span>
                <StatusBadge status={p.status} />
                {p.url && <a href={p.url} target="_blank" rel="noreferrer noopener" className="text-brand-300"><ExternalLink className="h-4 w-4" /></a>}
                {p.status === "scheduled" && <Button size="sm" variant="ghost" onClick={async () => { await api(`/publishing/posts/${p.id}/cancel`, { method: "POST" }); posts.reload(); }}>Cancel</Button>}
                {p.status === "failed" && <Button size="sm" variant="ghost" onClick={async () => { await api(`/publishing/posts/${p.id}/retry`, { method: "POST" }).catch((e) => setErr(e.message)); posts.reload(); }}><RotateCcw className="h-3.5 w-3.5" /> Retry</Button>}
                {me?.user.role === "owner" && p.status !== "publishing" && (
                  <DeleteButton title={p.status === "published" ? "Remove from this list (the post stays live on the platform)" : "Remove this post"}
                    confirm={p.status === "published" ? "Remove from list? (stays live)" : "Remove?"}
                    onDelete={async () => { await api(`/publishing/posts/${p.id}`, { method: "DELETE" }); posts.reload(); approved.reload(); }} />
                )}
                {p.error && <p className="w-full text-xs text-red-300">{p.error}</p>}
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}
