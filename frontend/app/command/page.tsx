"use client";
import { Send, Sparkles } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useState } from "react";
import { TaskView } from "@/components/TaskView";
import { Badge, Button, Card, DeleteButton, ErrorBox, PageHeader, Select, StatusBadge, Textarea } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";

const EXAMPLES = [
  "Research five trending topics in my industry, create three video concepts, prepare scripts, design thumbnails and prepare the posts for my approval.",
  "Analyse the footage in my latest project, give me professional feedback, and build a 30-second edit with a vertical version for Reels.",
  "Plan a two-week content calendar with three posts per week for LinkedIn and Instagram.",
  "Write YouTube, Instagram and TikTok captions for our new brand film.",
];

function Command() {
  const params = useSearchParams();
  const router = useRouter();
  const selected = params.get("task");
  const [text, setText] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const tasks = useApi<any[]>("/ai/tasks", { poll: 8000 });
  const agents = useApi<any>("/ai/agents");
  const projects = useApi<any[]>("/projects");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true); setErr(null);
    try {
      const t = await api("/ai/tasks", { method: "POST", json: { instruction: text, project_id: projectId || null } });
      setText("");
      router.push(`/command?task=${t.id}`);
      tasks.reload();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  return (
    <>
      <PageHeader title="AI Command Centre" subtitle="Tell your workforce what you need. It plans the work, picks the right agents, runs them in order and brings results back for your approval." />
      {agents.data && !agents.data.configured && (
        <div className="mb-4"><ErrorBox error="AI agents need an AI key: add your Claude API key in Settings → AI & connections. Video analysis, editing, captions and rendering work without it." /><a href="/settings#ai" className="mt-2 inline-block text-sm text-brand-400 underline">Add Claude key →</a></div>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <div className="space-y-6">
          <Card>
            <form onSubmit={submit} className="space-y-3">
              <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Research five trending topics in my industry, create three video concepts…" className="min-h-[110px] text-[15px]"
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(e as any); }} />
              <div className="flex flex-wrap items-center gap-3">
                <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="w-auto min-w-[220px]" aria-label="Project context">
                  <option value="">No project context</option>
                  {projects.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
                <Button type="submit" loading={busy} className="ml-auto"><Send className="h-4 w-4" /> Run</Button>
              </div>
              <ErrorBox error={err} />
            </form>
            <div className="mt-4 flex flex-wrap gap-2">
              {EXAMPLES.map((x) => (
                <button key={x} onClick={() => setText(x)} className="rounded-full border border-ink-600 px-3 py-1 text-left text-[11px] text-ink-200 hover:border-brand-500 hover:text-ink-50">{x.slice(0, 70)}…</button>
              ))}
            </div>
          </Card>
          {selected ? <TaskView key={selected} taskId={selected} /> : (
            <Card><p className="flex items-center gap-2 text-sm text-ink-300"><Sparkles className="h-4 w-4 text-brand-400" /> Results and live progress appear here.</p></Card>
          )}
        </div>
        <div className="space-y-6">
          <Card title="Task history" pad={false}>
            <ul className="max-h-[520px] divide-y divide-ink-700 overflow-y-auto">
              {!tasks.data?.length && <li className="p-4 text-sm text-ink-300">No tasks yet.</li>}
              {tasks.data?.map((t) => (
                <li key={t.id} className={`flex items-start hover:bg-ink-800 ${selected === t.id ? "bg-ink-800" : ""}`}>
                  <button onClick={() => router.push(`/command?task=${t.id}`)} className="min-w-0 flex-1 px-4 py-3 text-left">
                    <div className="flex items-start justify-between gap-2"><span className="line-clamp-2 text-sm">{t.instruction}</span><StatusBadge status={t.status} /></div>
                    <span className="text-[11px] text-ink-400">{ago(t.created_at)} · {t.runs.length} steps</span>
                  </button>
                  {!["planning", "running"].includes(t.status) && (
                    <DeleteButton className="mr-2 mt-2.5" title="Remove from history (what it created stays in its own page)" confirm="Remove?"
                      onDelete={async () => { await api(`/ai/tasks/${t.id}`, { method: "DELETE" }); if (selected === t.id) router.push("/command"); tasks.reload(); }} />
                  )}
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Your agents">
            <ul className="space-y-2">
              {agents.data?.agents.map((a: any) => (
                <li key={a.id} className="text-sm"><span className="font-medium">{a.name}</span>
                  <div className="mt-1 flex flex-wrap gap-1">{a.actions.map((x: string) => <Badge key={x}>{x.replace(/_/g, " ")}</Badge>)}</div>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}

export default function CommandPage() {
  return <Suspense><Command /></Suspense>;
}
