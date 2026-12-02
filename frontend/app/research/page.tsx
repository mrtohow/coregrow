"use client";
import { Search } from "lucide-react";
import { useState } from "react";
import { ContentList } from "@/components/ContentList";
import { TaskView, useAgentRun } from "@/components/TaskView";
import { Button, Card, ErrorBox, Input, Label, PageHeader, Textarea } from "@/components/ui";
import { useApi } from "@/lib/api";

export default function ResearchPage() {
  const [subject, setSubject] = useState("");
  const [audience, setAudience] = useState("Small and medium business owners in the UK");
  const [count, setCount] = useState(5);
  const [competitors, setCompetitors] = useState("");
  const agent = useAgentRun();
  const items = useApi<any[]>("/content?kind=research", { poll: agent.taskId ? 6000 : 0 });

  return (
    <>
      <PageHeader title="Research" subtitle="Trends, audiences and competitors — with sources. Verified facts are separated from assumptions." />
      <div className="grid gap-6 lg:grid-cols-[380px_1fr]">
        <div className="space-y-6">
          <Card title="Trend research">
            <div className="space-y-3">
              <div><Label>Topic or industry</Label><Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. restaurant marketing in London" /></div>
              <div><Label>Audience</Label><Input value={audience} onChange={(e) => setAudience(e.target.value)} /></div>
              <div><Label hint="1–10">Number of topics</Label><Input type="number" min={1} max={10} value={count} onChange={(e) => setCount(Number(e.target.value))} /></div>
              <Button loading={agent.busy} disabled={!subject.trim()} onClick={() => agent.run(`Research trends: ${subject}`, [
                { key: "r", agent: "research", action: "trending_topics", params: { subject, audience, count } }])}><Search className="h-4 w-4" /> Research</Button>
            </div>
          </Card>
          <Card title="Competitor analysis">
            <div className="space-y-3">
              <div><Label hint="names or URLs, one per line">Competitors</Label><Textarea value={competitors} onChange={(e) => setCompetitors(e.target.value)} /></div>
              <Button variant="secondary" loading={agent.busy} disabled={!competitors.trim()} onClick={() => agent.run("Competitor analysis", [
                { key: "c", agent: "research", action: "competitor_analysis", params: { competitors } }])}>Analyse competitors</Button>
            </div>
          </Card>
          <ErrorBox error={agent.error} />
          {agent.taskId && <TaskView taskId={agent.taskId} />}
        </div>
        <div>
          <ErrorBox error={items.error} onRetry={items.reload} />
          <ContentList items={items.data} onChange={items.reload} empty="No research yet. Start with a topic on the left." />
        </div>
      </div>
    </>
  );
}
