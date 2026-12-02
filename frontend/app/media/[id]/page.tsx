"use client";
import Link from "next/link";
import { use } from "react";
import { Card, ErrorBox, Loading, PageHeader } from "@/components/ui";
import { useApi } from "@/lib/api";
import { bytes, fps, PROFILE_LABEL } from "@/lib/format";

export default function MediaPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const q = useApi<any>(`/media/${id}`);
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const m = q.data;
  return (
    <>
      <PageHeader title={m.filename} subtitle={`${m.kind} · ${bytes(m.size_bytes)} · SHA-256 ${m.sha256.slice(0, 16)}…`} actions={m.project_id && <Link className="text-sm text-brand-300" href={`/video/${m.project_id}`}>Open project</Link>} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Preview">{m.proxy_url ? <video src={m.proxy_url} controls className="w-full rounded" /> : <p className="text-sm text-ink-300">No preview.</p>}</Card>
        <Card title="Technical">
          <dl className="grid grid-cols-2 gap-y-1 text-sm">
            <dt className="text-ink-400">Resolution</dt><dd>{m.width}×{m.height}</dd>
            <dt className="text-ink-400">Frame rate</dt><dd>{fps(m.fps)} ({m.fps})</dd>
            <dt className="text-ink-400">Codec</dt><dd>{m.video_codec} {m.bit_depth}-bit {m.chroma}</dd>
            <dt className="text-ink-400">Colour</dt><dd>{PROFILE_LABEL[m.color_profile]} ({m.color_profile_source})</dd>
            <dt className="text-ink-400">Camera</dt><dd>{m.camera?.model || "—"}</dd>
            <dt className="text-ink-400">Audio</dt><dd>{m.audio?.codec ? `${m.audio.codec} ${m.audio.sample_rate} Hz ${m.audio.channels}ch` : "—"}</dd>
          </dl>
          <p className="mt-3 text-xs text-ink-400">Confirm the colour profile and view the footage feedback from the editor’s media panel.</p>
        </Card>
      </div>
    </>
  );
}
