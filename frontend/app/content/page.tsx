"use client";
import { useState } from "react";
import { ContentList } from "@/components/ContentList";
import { TaskView, useAgentRun } from "@/components/TaskView";
import { Button, Card, ErrorBox, Input, Label, PageHeader, Select, Textarea } from "@/components/ui";
import { api, useApi } from "@/lib/api";

const KINDS = [["", "All"], ["idea", "Ideas"], ["script", "Scripts"], ["post", "Captions & posts"], ["strategy", "Strategy"], ["report", "Reports"], ["feedback", "Footage feedback"]];
const PLATFORMS = ["youtube", "instagram", "tiktok", "linkedin", "facebook", "x"];

export default function ContentStudio() {
  const [kind, setKind] = useState("");
  const [brief, setBrief] = useState("");
  const [count, setCount] = useState(3);
  const [platforms, setPlatforms] = useState<string[]>(["youtube", "instagram", "tiktok", "linkedin"]);
  const [manual, setManual] = useState({ title: "", body: "", platform: "" });
  const [mErr, setMErr] = useState<string | null>(null);
  const agent = useAgentRun();
  const items = useApi<any[]>(`/content${kind ? `?kind=${kind}` : "?kind=idea,script,post,strategy,report,feedback,caption"}`, { poll: agent.taskId ? 6000 : 0 });

  const go = (action: string, label: string, params: any) => agent.run(label, [{ key: "s", agent: "strategist", action, params }]);

  return (
    <>
      <PageHeader title="Content Studio" subtitle="Strategies, video ideas, scripts and platform-ready captions from your Content Strategist." />
      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <div className="space-y-6">
          <Card title="Ask the Content Strategist">
            <div className="space-y-3">
              <div><Label>Brief</Label><Textarea value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="Goal, audience, offer, tone, anything to include or avoid…" /></div>
              <div><Label>Number of ideas / scripts</Label><Input type="number" min={1} max={10} value={count} onChange={(e) => setCount(Number(e.target.value))} /></div>
              <div><Label>Platforms</Label>
                <div className="flex flex-wrap gap-2">{PLATFORMS.map((p) => (
                  <label key={p} className="flex items-center gap-1.5 text-xs capitalize"><input type="checkbox" checked={platforms.includes(p)} onChange={(e) => setPlatforms(e.target.checked ? [...platforms, p] : platforms.filter((x) => x !== p))} />{p}</label>))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" loading={agent.busy} onClick={() => go("video_ideas", "Video ideas", { count, brief })}>Video ideas</Button>
                <Button size="sm" variant="secondary" loading={agent.busy} onClick={() => go("scripts", "Scripts", { brief: `${count} scripts. ${brief}` })}>Scripts</Button>
                <Button size="sm" variant="secondary" loading={agent.busy} onClick={() => go("captions", "Captions", { platforms, brief })}>Captions</Button>
                <Button size="sm" variant="secondary" loading={agent.busy} onClick={() => go("content_calendar", "Content plan", { days: 14, brief })}>14-day plan</Button>
              </div>
            </div>
          </Card>
          <ErrorBox error={agent.error} />
          {agent.taskId && <TaskView taskId={agent.taskId} />}
          <Card title="Write it yourself">
            <div className="space-y-3">
              <Input placeholder="Title" value={manual.title} onChange={(e) => setManual({ ...manual, title: e.target.value })} />
              <Textarea placeholder="Caption or script" value={manual.body} onChange={(e) => setManual({ ...manual, body: e.target.value })} />
              <Select value={manual.platform} onChange={(e) => setManual({ ...manual, platform: e.target.value })}>
                <option value="">Any platform</option>{PLATFORMS.map((p) => <option key={p} value={p}>{p}</option>)}
              </Select>
              <ErrorBox error={mErr} />
              <Button size="sm" disabled={!manual.title} onClick={async () => {
                try { await api("/content", { method: "POST", json: { kind: "post", title: manual.title, body: manual.body, platform: manual.platform || null } }); setManual({ title: "", body: "", platform: "" }); items.reload(); }
                catch (e: any) { setMErr(e.message); }
              }}>Save draft</Button>
            </div>
          </Card>
        </div>
        <div>
          <div className="mb-4 flex flex-wrap gap-2">
            {KINDS.map(([k, l]) => <button key={k} onClick={() => setKind(k)} className={`rounded-full px-3 py-1 text-xs ${kind === k ? "bg-brand-500 text-white" : "bg-ink-800 text-ink-200 hover:bg-ink-700"}`}>{l}</button>)}
          </div>
          <ErrorBox error={items.error} onRetry={items.reload} />
          <ContentList items={items.data} onChange={items.reload} empty="No content yet. Ask the strategist for ideas, or write your own." />
        </div>
      </div>
    </>
  );
}
