"use client";
import { AlertTriangle, ChevronDown, Film, Music, Plus, Upload } from "lucide-react";
import { Fragment, useState } from "react";
import { api } from "@/lib/api";
import { bytes, fps, PROFILE_LABEL } from "@/lib/format";
import { uploadFile, UploadProgress } from "@/lib/upload";
import { Badge, Button, DeleteButton, ErrorBox, Progress, Select, StatusBadge } from "../ui";
import { MEDIA_MIME } from "./Timeline";

const SEV = { high: "red", medium: "amber", low: "neutral" } as const;

function Feedback({ m }: { m: any }) {
  const a = m.analysis || {};
  if (!a.issues) return null;
  return (
    <div className="space-y-2 pt-2">
      <div className="flex items-center justify-between text-[11px]"><span className="text-ink-300">Quality score</span><b className="tabular-nums">{a.overall_score}</b></div>
      {!a.issues.length && <p className="text-[11px] text-emerald-300">No technical problems detected.</p>}
      {a.issues.map((i: any, k: number) => (
        <div key={k} className="rounded-md bg-ink-900 p-2 text-[11px]">
          <div className="flex items-center gap-1.5"><Badge tone={SEV[i.severity as keyof typeof SEV]}>{i.area.replace("_", " ")}</Badge></div>
          <p className="mt-1 text-ink-100">{i.what}</p>
          <p className="mt-1 text-ink-400"><b className="text-ink-300">Why:</b> {i.why}</p>
          <p className="mt-1 text-ink-300"><b>Fix:</b> {i.how_to_fix}</p>
        </div>
      ))}
      {a.segments?.length > 0 && (
        <div className="text-[11px] text-ink-300">Shots: {a.segments.map((s: any) => `${s.start.toFixed(1)}–${s.end.toFixed(1)}s ${s.usable ? "✓" : "✗ " + s.reasons.join(", ")}`).join(" · ")}</div>
      )}
    </div>
  );
}

function Detected({ m }: { m: any }) {
  const d = m.detected;
  if (!d) return null;
  const rows: [string, any][] = [
    ["Type", d.type], ["Resolution", d.resolution], ["Frame rate", d.frame_rate && `${fps(d.frame_rate)} fps (${d.frame_rate})`],
    ["Duration", d.duration_s != null && `${Number(d.duration_s).toFixed(2)} s`], ["Video codec", d.video_codec],
    ["Bit depth / chroma", d.bit_depth && `${d.bit_depth}-bit ${d.chroma || ""}`],
    ["Audio", d.audio_codec ? `${d.audio_codec} · ${d.audio_channels || "?"} ch${d.channel_layout ? ` (${d.channel_layout})` : ""}${d.sample_rate ? ` · ${d.sample_rate / 1000} kHz` : ""}` : d.type === "video" ? "no audio stream" : null],
    ["Colour profile", d.colour_profile && `${PROFILE_LABEL[d.colour_profile] || d.colour_profile} (${d.colour_profile_source})`],
    ["Camera", [d.camera?.manufacturer, d.camera?.model].filter(Boolean).join(" ") || null],
    ["Proxy", m.analysis?.proxy ? `${m.analysis.proxy.height}p · ${m.analysis.proxy.encoder}` : null],
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[10px]">
      {rows.filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt className="text-ink-400">{k}</dt><dd className="truncate text-ink-100" title={String(v)}>{v}</dd></Fragment>)}
    </dl>
  );
}

function MediaItem({ m, onAdd, onChanged }: { m: any; onAdd: () => void; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const draggable = m.status === "ready" && ["video", "audio", "image"].includes(m.kind);
  const needsProfile = m.kind === "video" && (m.color_profile === "unknown" || m.color_profile_source === "suspected");
  async function setProfile(color_profile: string) {
    setErr(null);
    try { await api(`/media/${m.id}/color-profile`, { method: "POST", json: { color_profile } }); onChanged(); }
    catch (er: any) { setErr(er.message); setOpen(true); }
  }
  return (
    <li className={`rounded-lg border border-ink-700 bg-ink-850 ${draggable ? "cursor-grab active:cursor-grabbing" : ""}`} draggable={draggable}
      title={draggable ? "Drag onto the timeline" : undefined}
      onDragStart={(e) => { e.dataTransfer.setData(MEDIA_MIME, m.id); e.dataTransfer.effectAllowed = "copy"; }}>
      <div className="flex gap-2 p-2">
        <div className="relative h-12 w-20 shrink-0 overflow-hidden rounded bg-ink-900">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {m.thumbnail_url ? <img src={m.thumbnail_url} alt="" className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center text-ink-500">{m.kind === "audio" ? <Music className="h-4 w-4" /> : <Film className="h-4 w-4" />}</div>}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium" title={m.filename}>{m.filename}</p>
          <p className="text-[10px] text-ink-400">{m.width ? `${m.width}×${m.height} · ${fps(m.fps)} fps` : m.kind}{m.bit_depth ? ` · ${m.bit_depth}-bit ${m.chroma || ""}` : ""} · {bytes(m.size_bytes)}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {m.status !== "ready" && <StatusBadge status={m.status} />}
            {m.kind === "video" && <Badge tone={m.color_profile.startsWith("slog3") ? "purple" : needsProfile ? "amber" : "neutral"}>{PROFILE_LABEL[m.color_profile]}</Badge>}
            {m.camera?.model && <Badge>{m.camera.model}</Badge>}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1">
          {m.status === "ready" && ["video", "audio", "image"].includes(m.kind) && <button aria-label="Add to timeline" onClick={onAdd} className="rounded p-1 text-brand-300 hover:bg-ink-700"><Plus className="h-4 w-4" /></button>}
          {<button aria-label="Details" onClick={() => setOpen(!open)} className="rounded p-1 text-ink-300 hover:bg-ink-700"><ChevronDown className="h-4 w-4" /></button>}
          <DeleteButton className="p-1" title="Delete this file (only if no timeline uses it)" confirm="Delete file?"
            onDelete={async () => { await api(`/media/${m.id}`, { method: "DELETE" }); onChanged(); }} />
        </div>
      </div>
      {needsProfile && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-ink-700 px-2 py-1.5 text-[10px] text-amber-300">
          <AlertTriangle className="h-3 w-3" />{m.color_profile_source === "suspected" ? "Looks like log — confirm profile" : "Confirm colour profile"}
          <span className="ml-auto flex gap-1">
            <button className="rounded border border-ink-600 px-1.5 py-0.5 text-ink-100 hover:border-brand-400" title="Filmed normally (phone, stock, standard camera profile): keep the colours as they are"
              onClick={() => setProfile("rec709")}>It&apos;s normal video</button>
            <button className="rounded border border-ink-600 px-1.5 py-0.5 text-ink-100 hover:border-purple-400" title="Filmed in Sony S-Log3 / S-Gamut3.Cine: convert to normal colour"
              onClick={() => setProfile("slog3_sgamut3cine")}>It&apos;s S-Log3</button>
          </span>
        </div>
      )}
      {open && (
        <div className="border-t border-ink-700 p-2">
          {m.error && <ErrorBox error={m.error} />}
          <Detected m={m} />
          {m.kind === "video" && (
            <Select className="h-8 py-0 text-xs" value={m.color_profile_source === "owner" ? m.color_profile : ""} aria-label="Confirm colour profile" onChange={async (e) => {
              if (e.target.value) await setProfile(e.target.value);
            }}>
              <option value="">Confirm input profile…</option>
              {Object.entries(PROFILE_LABEL).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          )}
          <ErrorBox error={err} />
          <Feedback m={m} />
        </div>
      )}
    </li>
  );
}

export function MediaPanel({ projectId, media, onAdd, onChanged }: { projectId: string; media: any[]; onAdd: (m: any) => void; onChanged: () => void }) {
  const [uploads, setUploads] = useState<Record<string, UploadProgress>>({});
  const [failed, setFailed] = useState<File[]>([]);

  async function send(files: File[]) {
    for (const f of files) {
      try {
        await uploadFile(f, projectId, (p) => setUploads((u) => ({ ...u, [f.name]: p })));
        setFailed((x) => x.filter((y) => y !== f));
      } catch {
        setFailed((x) => (x.includes(f) ? x : [...x, f]));
      }
      onChanged();
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-ink-700 p-3">
        <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-ink-500 px-3 py-3 text-xs text-ink-200 hover:border-brand-500"
          onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); send(Array.from(e.dataTransfer.files)); }}>
          <Upload className="h-4 w-4" /> Upload videos (MP4, MOV…), audio, images
          <input type="file" multiple className="hidden" accept="video/*,audio/*,image/*,.xml,.XML,.mxf,.MXF,.cube" onChange={(e) => send(Array.from(e.target.files || []))} />
        </label>
        <p className="mt-2 text-[10px] leading-snug text-ink-400">Drag clips onto the timeline — tracks are created automatically. Originals are stored untouched and never converted. Large 4K files upload in resumable chunks. Optional, Sony cameras only: add the <code>M01.XML</code> file next to each clip for reliable S-Log3 detection.</p>
        {Object.values(uploads).filter((u) => u.status !== "done").map((u) => (
          <div key={u.file} className="mt-2 text-[11px]">
            <div className="flex justify-between"><span className="truncate">{u.file}</span><span>{u.status === "finishing" ? "verifying…" : `${Math.round((u.sent / u.total) * 100)}%`}</span></div>
            <Progress value={u.sent / u.total} />
            {u.error && <p className="text-red-300">{u.error}</p>}
          </div>
        ))}
        {failed.length > 0 && <Button size="sm" variant="secondary" className="mt-2 w-full" onClick={() => send(failed)}>Resume {failed.length} upload(s)</Button>}
      </div>
      <ul className="flex-1 space-y-2 overflow-y-auto p-3">
        {!media.length && <li className="text-center text-xs text-ink-400">No media in this project yet.</li>}
        {media.filter((m) => m.kind !== "render").map((m) => <MediaItem key={m.id} m={m} onAdd={() => onAdd(m)} onChanged={onChanged} />)}
      </ul>
    </div>
  );
}
