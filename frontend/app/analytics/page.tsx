"use client";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { TaskView, useAgentRun } from "@/components/TaskView";
import { Button, Card, DeleteButton, Empty, ErrorBox, PageHeader, Select, Stat } from "@/components/ui";
import { api, useApi } from "@/lib/api";

export default function Analytics() {
  const [days, setDays] = useState(30);
  const q = useApi<any>(`/analytics?days=${days}`);
  const agent = useAgentRun();
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const totals = q.data?.totals || {};
  const all = Object.values(totals).reduce((a: any, m: any) => ({ views: a.views + m.views, likes: a.likes + m.likes, comments: a.comments + m.comments, posts: a.posts + m.posts }), { views: 0, likes: 0, comments: 0, posts: 0 }) as any;
  const series: any[] = q.data?.series || [];
  const max = Math.max(1, ...series.map((s) => s.views));

  return (
    <>
      <PageHeader title="Analytics" subtitle="Measured from the platforms’ official APIs. No estimated or invented numbers." actions={<>
        <Select className="w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option></Select>
        <Button variant="secondary" onClick={async () => { try { const r = await api("/analytics/sync", { method: "POST" }); setSyncMsg(`Updated ${r.updated} posts`); q.reload(); } catch (e: any) { setSyncMsg(e.message); } }}><RefreshCw className="h-4 w-4" /> Sync now</Button>
        <Button onClick={() => agent.run("Performance report", [{ key: "a", agent: "analyst", action: "performance_report", params: { days } }])} loading={agent.busy}>AI performance report</Button>
      </>} />
      {syncMsg && <p className="mb-4 text-xs text-ink-300">{syncMsg}</p>}
      <ErrorBox error={q.error || agent.error} onRetry={q.reload} />
      {agent.taskId && <div className="mb-6"><TaskView taskId={agent.taskId} /></div>}
      {q.data && !q.data.connected_accounts && !all.posts ? (
        <Empty title="No analytics yet">Connect YouTube in Settings and publish approved content. Views, likes and comments are imported every 6 hours.</Empty>
      ) : q.data && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <Stat label="Views" value={all.views.toLocaleString()} /><Stat label="Likes" value={all.likes.toLocaleString()} />
            <Stat label="Comments" value={all.comments.toLocaleString()} /><Stat label="Posts measured" value={all.posts} />
          </div>
          <Card title="Views per day (cumulative snapshot)">
            {!series.length ? <p className="text-sm text-ink-300">No data in this period.</p> : (
              <div className="flex h-48 items-end gap-1" role="img" aria-label="Views per day">
                {series.map((s, i) => <div key={i} title={`${s.date} · ${s.platform}: ${s.views.toLocaleString()}`} className="flex-1 rounded-t bg-brand-500/80 hover:bg-brand-400" style={{ height: `${(s.views / max) * 100}%` }} />)}
              </div>
            )}
          </Card>
          <Card title="Top content">
            {!q.data.top_posts.length ? <p className="text-sm text-ink-300">No measured posts yet.</p> : (
              <table className="w-full text-sm"><thead><tr className="text-left text-xs text-ink-400"><th className="py-1">Title</th><th>Platform</th><th className="text-right">Views</th><th className="w-10" /></tr></thead>
                <tbody>{q.data.top_posts.map((p: any, i: number) => <tr key={i} className="border-t border-ink-700"><td className="py-2">{p.url ? <a className="hover:underline" href={p.url} target="_blank" rel="noreferrer noopener">{p.title}</a> : p.title}</td><td className="capitalize">{p.platform}</td><td className="text-right tabular-nums">{p.views.toLocaleString()}</td><td className="text-right">{p.post_id && <DeleteButton title="Remove this post's stats (the next sync brings them back while the post is live)" confirm="Remove?" onDelete={async () => { await api(`/analytics/posts/${p.post_id}`, { method: "DELETE" }); q.reload(); }} />}</td></tr>)}</tbody></table>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
