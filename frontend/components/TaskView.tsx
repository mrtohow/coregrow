"use client";
import { CheckCircle2, Circle, Loader2, RotateCcw, XCircle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";
import { Badge, Button, Card, ErrorBox, Progress, StatusBadge } from "./ui";

const AGENT: Record<string, string> = {
  research: "Research Agent", strategist: "Content Strategist", designer: "Graphic Designer",
  video_producer: "Video Producer", publisher: "Publishing Manager", analyst: "Performance Analyst",
};

function RunIcon({ s }: { s: string }) {
  if (s === "completed") return <CheckCircle2 className="h-4 w-4 text-emerald-400" />;
  if (s === "failed") return <XCircle className="h-4 w-4 text-red-400" />;
  if (s === "running") return <Loader2 className="h-4 w-4 animate-spin text-brand-400" />;
  return <Circle className="h-4 w-4 text-ink-500" />;
}

export function TaskView({ taskId }: { taskId: string }) {
  const { data: t, error, reload } = useApi<any>(`/ai/tasks/${taskId}`, {
    poll: (d) => (!d || ["planning", "running"].includes(d.status) ? 2500 : false),
  });
  const [retrying, setRetrying] = useState(false);
  const [retryErr, setRetryErr] = useState<string | null>(null);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!t) return null;
  return (
    <Card title={<span className="line-clamp-1">{t.instruction}</span>} action={<StatusBadge status={t.status} />}>
      {t.status === "planning" && <p className="flex items-center gap-2 text-sm text-ink-300"><Loader2 className="h-4 w-4 animate-spin" /> Understanding the instruction and planning tasks…</p>}
      {t.plan?.summary && <p className="mb-3 text-sm text-ink-200">{t.plan.summary}</p>}
      {!!t.runs.length && <Progress value={t.progress} className="mb-4" />}
      <ol className="space-y-3">
        {t.runs.map((r: any) => (
          <li key={r.id} className="rounded-lg border border-ink-700 bg-ink-900/60 p-3">
            <div className="flex items-center gap-2">
              <RunIcon s={r.status} />
              <span className="text-sm font-medium">{AGENT[r.agent] || r.agent}</span>
              <Badge>{r.action.replace(/_/g, " ")}</Badge>
              <span className="ml-auto text-[11px] text-ink-400">{r.attempts > 1 ? `attempt ${r.attempts} · ` : ""}{r.tokens_used ? `${r.tokens_used.toLocaleString()} tokens` : ""}</span>
            </div>
            {r.input?.description && <p className="mt-1 pl-6 text-xs text-ink-300">{r.input.description}</p>}
            {r.error && <p className="mt-2 pl-6 text-xs text-red-300">{r.error}</p>}
            {r.output?.content_item_ids?.length > 0 && (
              <p className="mt-2 pl-6 text-xs text-ink-300">
                Created {r.output.content_item_ids.length} item(s) ·{" "}
                <Link className="text-brand-300 hover:underline" href={r.agent === "designer" ? "/design" : r.agent === "research" ? "/research" : "/content"}>view</Link>
                {r.output.timeline_ids && <> · <Link className="text-brand-300 hover:underline" href={`/video/${t.project_id}`}>open in editor</Link></>}
              </p>
            )}
            {r.output?.note && <p className="mt-1 pl-6 text-xs text-amber-300">{r.output.note}</p>}
          </li>
        ))}
      </ol>
      {t.error && t.status === "failed" && !t.runs.length && <ErrorBox error={t.error} />}
      {t.summary && <p className="mt-4 text-sm text-ink-200">{t.summary}</p>}
      {["failed", "partial"].includes(t.status) && (
        <div className="mt-4 flex items-center gap-3">
          <Button variant="secondary" size="sm" loading={retrying} onClick={async () => {
            setRetrying(true); setRetryErr(null);
            try { await api(`/ai/tasks/${t.id}/retry`, { method: "POST" }); await reload(); } catch (e: any) { setRetryErr(e.message); }
            setRetrying(false);
          }}><RotateCcw className="h-3.5 w-3.5" /> Retry failed steps</Button>
          {retryErr && <span className="text-xs text-red-300">{retryErr}</span>}
        </div>
      )}
      <p className="mt-3 text-[11px] text-ink-400">Started {ago(t.created_at)}. Nothing is published without your approval.</p>
    </Card>
  );
}

/** Run a single agent action from a module page and show live progress. */
export function useAgentRun() {
  const [taskId, setTaskId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(instruction: string, steps: any[], projectId?: string | null) {
    setBusy(true); setError(null);
    try {
      const t = await api("/ai/tasks", { method: "POST", json: { instruction, steps, project_id: projectId || null } });
      setTaskId(t.id);
    } catch (e: any) { setError(e.message); }
    setBusy(false);
  }
  return { taskId, error, busy, run, setTaskId };
}
