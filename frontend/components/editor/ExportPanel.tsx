"use client";
import { CheckCircle2, Cpu, Download, RotateCcw, Send, X, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { api, useApi } from "@/lib/api";
import { bytes } from "@/lib/format";
import { Doc } from "@/lib/cgproj";
import { Badge, Button, ErrorBox, Label, Progress, Select, StatusBadge } from "../ui";

export function ExportPanel({ doc, timelineId, projectId, dirty, onClose, onSaveFirst, embedded = false }: {
  doc: Doc; timelineId: string; projectId: string; dirty: boolean; onClose: () => void; onSaveFirst: () => Promise<void>; embedded?: boolean;
}) {
  const [ex, setEx] = useState({ ...doc.export });
  const [plan, setPlan] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const perf = useApi<any>("/system/performance");
  const [processing, setProcessing] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  const renders = useApi<any>(`/projects/${projectId}`, { poll: (d) => (d?.renders?.some((r: any) => ["queued", "rendering", "quality_check"].includes(r.status)) ? 2500 : 15000) });

  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const r = await api(`/timelines/${timelineId}/render-plan`, { method: "POST", json: { export: ex } });
        if (live) setPlan(r);
      } catch (e: any) { if (live) setErr(e.message); }
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [ex, timelineId, doc.timeline.version]);

  const set = (k: string, v: any) => setEx({ ...ex, [k]: v });

  async function render() {
    setBusy(true); setErr(null);
    try {
      if (dirty) await onSaveFirst();
      await api(`/timelines/${timelineId}/render`, { method: "POST", json: { export: ex, ...(processing ? { processing } : {}) } });
      renders.reload();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  return (
    <div className={embedded ? "h-full" : "fixed inset-0 z-[300] flex justify-end bg-black/50"} role={embedded ? "region" : "dialog"} aria-label="Export">
      <div className={`h-full w-full overflow-y-auto bg-ink-900 p-5 ${embedded ? "" : "max-w-lg border-l border-ink-700 animate-fade-in"}`}>
        <div className="mb-4 flex items-center justify-between"><h2 className="text-lg font-semibold">{embedded ? "Deliver" : "Export"}</h2>{!embedded && <button aria-label="Close" onClick={onClose}><X className="h-5 w-5" /></button>}</div>
        <div className="grid grid-cols-2 gap-3">
          <div><Label>Resolution</Label>
            <Select value={ex.resolution} onChange={(e) => set("resolution", e.target.value)}>
              <option value="3840x2160">4K UHD (3840×2160)</option><option value="2560x1440">QHD (2560×1440)</option>
              <option value="1920x1080">Full HD (1920×1080)</option><option value="1280x720">HD (1280×720)</option>
              <option value="source">Sequence ({doc.timeline.width}×{doc.timeline.height})</option>
            </Select>
          </div>
          <div><Label>Aspect</Label>
            <Select value={ex.aspect} onChange={(e) => set("aspect", e.target.value)}>
              <option value="16:9">16:9 landscape</option><option value="9:16">9:16 vertical</option><option value="1:1">1:1 square</option><option value="4:5">4:5 portrait</option>
            </Select>
          </div>
          <div><Label>Frame rate</Label>
            <Select value={ex.fps || ""} onChange={(e) => set("fps", e.target.value || null)}>
              <option value="">Original ({doc.timeline.fps})</option>
              {["24000/1001", "24/1", "25/1", "30000/1001", "30/1", "50/1", "60000/1001", "60/1"].map((f) => <option key={f} value={f}>{f.replace("/1", "").replace("000/1001", ".976")}</option>)}
            </Select>
          </div>
          <div><Label>Codec</Label>
            <Select value={ex.codec} onChange={(e) => set("codec", e.target.value)}>
              <option value="h264">H.264 (universal)</option><option value="hevc">H.265 / HEVC 10-bit</option><option value="prores">Apple ProRes (master)</option>
            </Select>
          </div>
          {ex.codec === "prores" ? (
            <div><Label>ProRes profile</Label>
              <Select value={ex.prores_profile} onChange={(e) => set("prores_profile", e.target.value)}>
                {["proxy", "lt", "standard", "hq", "4444"].map((p) => <option key={p} value={p}>{p.toUpperCase()}</option>)}
              </Select>
            </div>
          ) : (
            <div><Label>Quality</Label>
              <Select value={ex.quality} onChange={(e) => set("quality", e.target.value)}>
                <option value="high">High</option><option value="very_high">Very high</option><option value="master">Master</option>
              </Select>
            </div>
          )}
          <div><Label hint="Mbps, blank = auto">Bitrate</Label>
            <input className="w-full rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm" type="number" min={1} value={ex.bitrate_mbps ?? ""} onChange={(e) => set("bitrate_mbps", e.target.value ? Number(e.target.value) : null)} />
          </div>
          <div><Label>Audio</Label>
            <Select value={ex.audio_codec} onChange={(e) => set("audio_codec", e.target.value)}>
              <option value="aac">AAC 320 kbps</option><option value="pcm">PCM 24-bit (lossless)</option>
            </Select>
          </div>
          <div className="col-span-2"><Label hint="evens out the whole mix">Sound level</Label>
            <Select value={ex.loudness || "off"} onChange={(e) => set("loudness", e.target.value)}>
              <option value="off">As mixed (no change)</option>
              <option value="youtube">YouTube, TikTok, Instagram, Spotify (−14 LUFS)</option>
              <option value="podcast">Podcast, Apple (−16 LUFS)</option>
              <option value="broadcast">TV broadcast (−23 LUFS, EBU R128)</option>
            </Select>
          </div>
          <div className="col-span-2 space-y-2 pt-1 text-xs">
            <label className="flex items-center gap-2"><input type="checkbox" checked={ex.burn_captions} onChange={(e) => set("burn_captions", e.target.checked)} /> Burn captions into the picture (an .srt is always produced)</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={ex.gpu !== false} onChange={(e) => set("gpu", e.target.checked)} /> Use hardware (GPU) encoding when available — verified on this machine, software fallback if it fails</label>
            <label className="flex items-center gap-2 text-amber-200"><input type="checkbox" checked={ex.allow_upscale} onChange={(e) => set("allow_upscale", e.target.checked)} /> Allow upscaling (output will be labelled UPSCALED)</label>
          </div>
        </div>

        <div className="mt-5 rounded-xl border border-ink-700 bg-ink-850 p-4 text-sm">
          {!plan ? <p className="text-ink-300">Checking…</p> : !plan.ok ? (
            <div className="space-y-2">
              <p className="flex items-start gap-2 text-amber-200"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{plan.error}</p>
              {plan.native_max && <p className="text-xs text-ink-300">Highest native output: <b>{plan.native_max}</b></p>}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                {plan.plan.upscaled ? <Badge tone="amber">UPSCALED</Badge> : plan.plan.native_4k ? <Badge tone="green">Native 4K</Badge> : <Badge tone="green">Native</Badge>}
                <span className="font-medium">{plan.plan.width}×{plan.plan.height} · {plan.plan.fps} fps · {plan.plan.codec.toUpperCase()}</span>
              </div>
              <p className="text-xs text-ink-300">{plan.plan.label}</p>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                <dt className="text-ink-400">Duration</dt><dd>{plan.plan.duration_s.toFixed(2)}s</dd>
                <dt className="text-ink-400">Video bitrate</dt><dd>{plan.plan.video_mbps} Mbps</dd>
                <dt className="text-ink-400">Estimated size</dt><dd>{bytes(plan.plan.estimated_size_bytes)}</dd>
                <dt className="text-ink-400">Largest source</dt><dd>{plan.plan.largest_source || "—"}</dd>
                <dt className="text-ink-400">Quality</dt><dd className="col-span-1">{plan.plan.quality_estimate}</dd>
              </dl>
              {plan.plan.passthrough && <p className="text-xs text-emerald-300">Untouched single clip: the original stream will be copied with no recompression.</p>}
              {plan.plan.clips.filter((c: any) => c.frame_rate_conversion).map((c: any) => <p key={c.clip_id} className="text-[11px] text-amber-300">{c.media}: frame-rate conversion {c.frame_rate_conversion}</p>)}
            </div>
          )}
        </div>
        <div className="mt-4">
          <Label hint="where the render runs">Process on</Label>
          <Select value={processing} onChange={(e) => setProcessing(e.target.value)} aria-label="Process on">
            <option value="">Default ({({ local_first: "this computer first", local_only: "this computer only", cloud: "cloud" } as any)[perf.data?.processing] || "this computer first"})</option>
            <option value="local_first">This computer first (cloud only if no local agent is online)</option>
            <option value="local_only">This computer only</option>
            <option value="cloud">Cloud worker (explicit)</option>
          </Select>
        </div>
        <ErrorBox error={err} />
        <Button className="mt-4 w-full" loading={busy} disabled={!plan?.ok} onClick={render}>{dirty ? "Save & render" : "Render"}</Button>

        <h3 className="mb-2 mt-8 text-sm font-semibold">Renders</h3>
        <ul className="space-y-3">
          {!renders.data?.renders?.length && <li className="text-xs text-ink-400">No renders yet.</li>}
          {renders.data?.renders?.map((r: any) => <RenderRow key={r.id} r={r} onChange={renders.reload} />)}
        </ul>
      </div>
    </div>
  );
}

function RenderRow({ r, onChange }: { r: any; onChange: () => void }) {
  const [detail, setDetail] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const active = ["queued", "rendering", "quality_check"].includes(r.status);
  return (
    <li className="rounded-lg border border-ink-700 bg-ink-850 p-3 text-xs">
      <div className="flex items-center justify-between gap-2"><span className="truncate font-medium">{r.plan?.label || "Render"}</span><StatusBadge status={r.status} /></div>
      {active && <Progress value={r.progress} className="mt-2" />}
      {r.processing && <ProcessingInfo p={r.processing} active={active} />}
      {r.error && <p className="mt-2 text-red-300">{r.error}</p>}
      {r.quality_report?.checks && (
        <ul className="mt-2 grid grid-cols-2 gap-1">
          {r.quality_report.checks.map((c: any) => (
            <li key={c.check} className="flex items-center gap-1" title={c.detail}>
              {c.passed ? <CheckCircle2 className="h-3 w-3 text-emerald-400" /> : <XCircle className="h-3 w-3 text-red-400" />}{c.check.replace(/_/g, " ")}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {r.status === "completed" && <>
          <Button size="sm" variant="secondary" onClick={async () => {
            // open the tab synchronously so popup blockers allow it, then point it at the signed URL
            const w = window.open("", "_blank");
            try { const d = await api(`/renders/${r.id}`); setDetail(d); if (w) { w.opener = null; w.location.href = d.download_url; } else window.location.href = d.download_url; }
            catch (e: any) { w?.close(); setErr(e.message); }
          }}><Download className="h-3.5 w-3.5" /> Download</Button>
          <Button size="sm" variant="secondary" onClick={async () => { try { await api(`/renders/${r.id}/to-content`, { method: "POST" }); setErr("Sent to the Approval Centre."); } catch (e: any) { setErr(e.message); } }}><Send className="h-3.5 w-3.5" /> Send for approval</Button>
        </>}
        {active && <Button size="sm" variant="ghost" onClick={async () => { await api(`/renders/${r.id}/cancel`, { method: "POST" }); onChange(); }}>Cancel</Button>}
        {["failed", "cancelled"].includes(r.status) && <Button size="sm" variant="ghost" onClick={async () => { await api(`/renders/${r.id}/retry`, { method: "POST" }); onChange(); }}><RotateCcw className="h-3.5 w-3.5" /> Retry</Button>}
      </div>
      {detail?.output && <p className="mt-2 text-ink-400">{detail.output.filename} · {bytes(detail.output.size_bytes)} · SHA-256 {detail.output.sha256.slice(0, 12)}…{detail.subtitles_url && <> · <a className="text-brand-300" href={detail.subtitles_url}>.srt</a></>}</p>}
      {err && <p className="mt-2 text-ink-300">{err}</p>}
    </li>
  );
}

const dur = (s?: number | null) => (s == null ? "—" : s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

function ProcessingInfo({ p, active }: { p: any; active: boolean }) {
  return (
    <div className="mt-2 rounded-md bg-ink-900 p-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <Cpu className="h-3 w-3 text-brand-300" />
        <span>{p.location === "cloud" || p.target === "cloud" ? "Cloud" : "Local"}{p.agent ? ` · ${p.agent}` : ""}</span>
        {p.encoder && <Badge tone={p.hardware_encoding ? "green" : "neutral"}>{p.hardware_encoding ? "GPU" : "CPU"} · {p.encoder}</Badge>}
        {p.decoder && p.decoder !== "software" && <Badge tone="green">decode {p.decoder}</Badge>}
      </div>
      <div className="mt-1 grid grid-cols-2 gap-x-3 text-ink-300">
        {p.speed_x != null && <span>Speed {Number(p.speed_x).toFixed(2)}× realtime</span>}
        {p.fps != null && <span>{Number(p.fps).toFixed(0)} fps</span>}
        {active && p.eta_s != null && <span>ETA {dur(p.eta_s)}</span>}
        {!active && p.elapsed_s != null && <span>Took {dur(p.elapsed_s)}</span>}
        {p.peak_memory_bytes != null && <span>Peak RAM {bytes(p.peak_memory_bytes)}{p.memory_limit_bytes ? ` / limit ${bytes(p.memory_limit_bytes)}` : ""}</span>}
        {p.gpu && <span className="col-span-2 truncate" title={p.gpu}>GPU: {p.gpu}</span>}
      </div>
      {p.note && <p className="mt-1 text-ink-400">{p.note}</p>}
      {p.fallback && <p className="mt-1 text-amber-300">{p.fallback}</p>}
    </div>
  );
}
