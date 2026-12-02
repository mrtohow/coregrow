"use client";
import { Trash2, Upload } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, ErrorBox, Input, Label, PageHeader, Select, Textarea } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { PROFILE_LABEL } from "@/lib/format";
import { uploadFile } from "@/lib/upload";

export default function Brand() {
  const q = useApi<any[]>("/brand");
  const [err, setErr] = useState<string | null>(null);
  const [colour, setColour] = useState({ name: "", hex: "#1688FF" });
  const [voice, setVoice] = useState({ name: "", text: "" });
  const [lutProfile, setLutProfile] = useState("slog3_sgamut3cine");
  const [msg, setMsg] = useState("");
  const add = async (body: any) => { setErr(null); try { await api("/brand", { method: "POST", json: body }); q.reload(); } catch (e: any) { setErr(e.message); } };
  const by = (k: string) => (q.data || []).filter((b) => b.kind === k);
  const del = async (id: string) => { await api(`/brand/${id}`, { method: "DELETE" }); q.reload(); };

  async function uploadAsset(kind: "logo" | "lut", f: File) {
    try {
      const m = await uploadFile(f, null, (p) => setMsg(`${f.name}: ${Math.round((p.sent / p.total) * 100)}%`));
      await add({ kind, name: f.name, media_file_id: m.id, value: kind === "lut" ? { input_profile: lutProfile, output: "rec709" } : {} });
      setMsg("");
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <>
      <PageHeader title="Brand Library" subtitle="Colours, voice, logos and LUTs that every agent and the editor use." />
      <ErrorBox error={err || q.error} />
      {msg && <p className="mb-3 text-xs text-ink-300">{msg}</p>}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Colours">
          <div className="mb-4 flex flex-wrap gap-3">
            {by("colour").map((c) => (
              <div key={c.id} className="group flex items-center gap-2 rounded-lg bg-ink-800 p-2 pr-3 text-xs">
                <span className="h-8 w-8 rounded-md border border-ink-600" style={{ background: c.value.hex }} />
                <div><div className="font-medium">{c.name}</div><div className="font-mono text-ink-400">{c.value.hex}</div></div>
                <button aria-label="Delete" onClick={() => del(c.id)} className="ml-1 opacity-0 group-hover:opacity-100"><Trash2 className="h-3.5 w-3.5 text-ink-400" /></button>
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <Input placeholder="Name (e.g. Primary)" value={colour.name} onChange={(e) => setColour({ ...colour, name: e.target.value })} />
            <input aria-label="Colour" type="color" value={colour.hex} onChange={(e) => setColour({ ...colour, hex: e.target.value })} className="h-10 w-12 rounded bg-transparent" />
            <Button disabled={!colour.name} onClick={() => add({ kind: "colour", name: colour.name, value: { hex: colour.hex.toUpperCase() } })}>Add</Button>
          </div>
          <p className="mt-2 text-[11px] text-ink-400">Name one colour “Primary” — the designer uses it for accents.</p>
        </Card>
        <Card title="Logos">
          <div className="mb-3 flex flex-wrap gap-3">
            {by("logo").map((l) => (
              <div key={l.id} className="group relative rounded-lg bg-ink-800 p-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {l.preview_url ? <img src={l.preview_url} alt={l.name} className="h-16 w-16 object-contain" /> : <div className="h-16 w-16 text-[10px]">{l.name}</div>}
                <button aria-label="Delete" onClick={() => del(l.id)} className="absolute right-1 top-1 opacity-0 group-hover:opacity-100"><Trash2 className="h-3.5 w-3.5" /></button>
              </div>
            ))}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-ink-500 px-3 py-2 text-xs"><Upload className="h-4 w-4" /> Upload PNG logo (transparent background)
            <input type="file" accept="image/png,image/webp" className="hidden" onChange={(e) => e.target.files?.[0] && uploadAsset("logo", e.target.files[0])} /></label>
        </Card>
        <Card title="Voice & guidelines">
          <ul className="mb-3 space-y-2 text-sm">{[...by("voice"), ...by("guideline")].map((v) => (
            <li key={v.id} className="group flex items-start gap-2 rounded-lg bg-ink-800 p-2"><div className="flex-1"><div className="text-xs font-medium">{v.name}</div><p className="text-xs text-ink-300">{v.value.text}</p></div>
              <button aria-label="Delete" onClick={() => del(v.id)} className="opacity-0 group-hover:opacity-100"><Trash2 className="h-3.5 w-3.5 text-ink-400" /></button></li>))}
          </ul>
          <div className="space-y-2">
            <Input placeholder="Name (e.g. Tone)" value={voice.name} onChange={(e) => setVoice({ ...voice, name: e.target.value })} />
            <Textarea placeholder="Describe how Coregrow sounds…" value={voice.text} onChange={(e) => setVoice({ ...voice, text: e.target.value })} className="min-h-[60px]" />
            <Button disabled={!voice.name || !voice.text} onClick={() => { add({ kind: "voice", name: voice.name, value: { text: voice.text } }); setVoice({ name: "", text: "" }); }}>Add</Button>
          </div>
        </Card>
        <Card title="LUTs">
          <p className="mb-3 text-xs text-ink-300">LUTs are never applied blindly: each one declares its input profile, and the editor only offers it for clips with that profile. Coregrow already includes a colour-managed S-Log3 → Rec.709 transform, so a LUT is optional (e.g. Sony’s official or a creative look).</p>
          <ul className="mb-3 space-y-1 text-xs">{by("lut").map((l) => <li key={l.id} className="flex items-center gap-2"><span className="flex-1">{l.name}</span><Badge tone="purple">{PROFILE_LABEL[l.value.input_profile]}</Badge><button aria-label="Delete" onClick={() => del(l.id)}><Trash2 className="h-3.5 w-3.5 text-ink-400" /></button></li>)}</ul>
          <div className="flex flex-wrap items-end gap-2">
            <div><Label>Input profile</Label><Select value={lutProfile} onChange={(e) => setLutProfile(e.target.value)} className="w-auto">
              {Object.entries(PROFILE_LABEL).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></div>
            <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-lg border border-dashed border-ink-500 px-3 text-xs"><Upload className="h-4 w-4" /> Upload .cube
              <input type="file" accept=".cube" className="hidden" onChange={(e) => e.target.files?.[0] && uploadAsset("lut", e.target.files[0])} /></label>
          </div>
        </Card>
      </div>
    </>
  );
}
