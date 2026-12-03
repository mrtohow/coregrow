"use client";
import { Clapperboard, Sparkles } from "lucide-react";
import Link from "next/link";
import { Badge, Card, Empty, ErrorBox, PageHeader, Progress, Skeleton, Stat, StatusBadge } from "@/components/ui";
import { useMe } from "@/components/AppShell";
import { useApi } from "@/lib/api";
import { ago, when } from "@/lib/format";

export default function Dashboard() {
  const me = useMe();
  const { data, error, reload } = useApi<any>("/dashboard", {
    poll: (d) => (d && (d.counts.rendering || d.counts.ai_running) ? 4000 : 30000),
  });
  const hour = new Date().getHours();
  const greet = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  return (
    <>
      <PageHeader title={`${greet}${me?.profile?.display_name ? ", " + me.profile.display_name : ""}`}
        subtitle="Here’s what your digital workforce is doing." actions={<Link href="/command" className="inline-flex h-10 items-center gap-2 rounded-lg bg-brand-500 px-4 text-sm font-medium text-white hover:bg-brand-600"><Sparkles className="h-4 w-4" /> Give an instruction</Link>} />
      <ErrorBox error={error} onRetry={reload} />
      {!data && !error && <div className="grid grid-cols-2 gap-4 md:grid-cols-5">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-24" />)}</div>}
      {data && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            {([["Active projects", data.counts.projects, "/video"], ["Pending approvals", data.counts.pending_approvals, "/approvals"],
              ["Scheduled", data.counts.scheduled, "/calendar"], ["Published", data.counts.published, "/publishing"],
              ["Rendering", data.counts.rendering, "/video"], ["AI tasks running", data.counts.ai_running, "/command"]] as [string, number, string][]).map(([l, v, href]) => (
              <Link key={l} href={href} className="block rounded-xl transition hover:ring-2 hover:ring-brand-500/60 focus-visible:ring-2 focus-visible:ring-brand-500"><Stat label={l} value={v} /></Link>
            ))}
          </div>
          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Current projects" action={<Link className="text-xs text-brand-300" href="/video">All projects</Link>} className="lg:col-span-2">
              {!data.projects.length ? (
                <Empty icon={<Clapperboard className="h-6 w-6" />} title="No projects yet" action={<Link href="/video" className="text-sm text-brand-300">Create your first video project →</Link>}>
                  Upload footage, let the AI analyse it, and edit in the Coregrow Video Editor.
                </Empty>
              ) : (
                <ul className="divide-y divide-ink-700">
                  {data.projects.map((p: any) => (
                    <li key={p.id} className="flex items-center justify-between py-2.5">
                      <Link href={p.kind === "video" ? `/video/${p.id}` : "/content"} className="text-sm font-medium hover:text-brand-300">{p.name}</Link>
                      <span className="text-xs text-ink-400">updated {ago(p.updated_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Pending approvals" action={<Link className="text-xs text-brand-300" href="/approvals">Review</Link>}>
              {!data.pending_approvals.length ? <p className="text-sm text-ink-300">Nothing waiting for you.</p> : (
                <ul className="space-y-2.5">
                  {data.pending_approvals.map((a: any) => (
                    <li key={a.id}>
                      <Link href="/approvals" className="flex items-start justify-between gap-2 rounded-md text-sm hover:text-brand-300">
                        <span className="line-clamp-2">{a.title}</span><Badge tone="amber">{a.kind}</Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Video rendering" action={<Link className="text-xs text-brand-300" href="/video">Open Video Editor</Link>}>
              {!data.renders.length ? <p className="text-sm text-ink-300">No renders yet.</p> : (
                <ul className="space-y-3">
                  {data.renders.map((r: any) => (
                    <li key={r.id}>
                      <div className="flex items-center justify-between text-xs"><Link href={`/video/${r.project_id}`} className="truncate hover:underline">{r.label || "Render"}</Link><StatusBadge status={r.status} /></div>
                      {["queued", "rendering", "quality_check"].includes(r.status) && <Progress value={r.progress} className="mt-1.5" />}
                      {r.error && <p className="mt-1 line-clamp-2 text-[11px] text-red-300">{r.error}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="AI task activity" action={<Link className="text-xs text-brand-300" href="/command">Open AI Command</Link>}>
              {!data.ai_tasks.length ? <p className="text-sm text-ink-300">No AI tasks yet.</p> : (
                <ul className="space-y-3">
                  {data.ai_tasks.map((t: any) => (
                    <li key={t.id} className="text-sm">
                      <div className="flex items-start justify-between gap-2"><Link href={`/command?task=${t.id}`} className="line-clamp-1 hover:underline">{t.instruction}</Link><StatusBadge status={t.status} /></div>
                      <p className="text-[11px] text-ink-400">{t.summary || ago(t.created_at)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Scheduled & published" action={<span className="flex gap-3"><Link className="text-xs text-brand-300" href="/calendar">Calendar</Link><Link className="text-xs text-brand-300" href="/publishing">Publishing</Link></span>}>
              <ul className="space-y-2.5 text-sm">
                {[...data.scheduled.map((s: any) => ({ ...s, k: "scheduled", t: s.scheduled_at })), ...data.published.map((s: any) => ({ ...s, k: "published", t: s.published_at }))]
                  .map((s: any) => (
                    <li key={s.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">{s.url ? <a href={s.url} target="_blank" rel="noreferrer" className="hover:underline">{s.title}</a> : <Link href={s.k === "scheduled" ? "/calendar" : "/publishing"} className="hover:underline">{s.title}</Link>}</span>
                      <span className="shrink-0 text-[11px] text-ink-400">{s.platform} · {when(s.t)}</span>
                    </li>
                  ))}
                {!data.scheduled.length && !data.published.length && <li className="text-ink-300">Nothing scheduled. Approved content can be scheduled from Publishing.</li>}
              </ul>
            </Card>
            <Card title="Performance (last 30 days)" className="lg:col-span-3" action={<Link className="text-xs text-brand-300" href="/analytics">Open Analytics</Link>}>
              {!Object.keys(data.performance).length ? (
                <p className="text-sm text-ink-300">No platform data yet. Metrics appear after you connect an account and publish approved content.</p>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {Object.entries(data.performance).map(([p, m]: any) => (
                    <div key={p} className="rounded-lg bg-ink-800 p-3">
                      <div className="text-xs capitalize text-ink-300">{p} · {m.posts} posts</div>
                      <div className="mt-1 text-xl font-semibold tabular-nums">{m.views.toLocaleString()} <span className="text-xs font-normal text-ink-300">views</span></div>
                      <div className="text-[11px] text-ink-400">{m.likes.toLocaleString()} likes · {m.comments.toLocaleString()} comments</div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
