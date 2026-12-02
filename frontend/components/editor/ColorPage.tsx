"use client";
import { ChevronLeft, ChevronRight, ClipboardCopy, ClipboardPaste, Copy, Layers, Pause, Play, RotateCcw, SplitSquareHorizontal } from "lucide-react";
import { PointerEvent as RPointerEvent, useEffect, useMemo, useRef, useState } from "react";
import { API_URL } from "@/lib/api";
import {
  activeVisual, Clip, defaultProps, Doc, end, findClip, Grade, neutralWheels, puckToRgb, rgbToPuck, Track, updateClip, Wheel, WheelName,
} from "@/lib/cgproj";
import { PROFILE_LABEL } from "@/lib/format";
import { Badge, Button, Select } from "../ui";
import { LutPicker, Slider } from "./Inspector";
import { Preview } from "./Preview";

const WHEELS: [WheelName, string, string][] = [
  ["lift", "Lift", "shadows"], ["gamma", "Gamma", "midtones"], ["gain", "Gain", "highlights"], ["offset", "Offset", "everything"],
];

export function timecode(t: number, fps: number) {
  const n = Math.round(fps);
  const fr = Math.max(0, Math.round(t * fps));
  const s = Math.floor(fr / n);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}:${String(fr % n).padStart(2, "0")}`;
}

const isGraded = (c: Clip) => {
  const g = c.props.grade, d = defaultProps().grade;
  return (["exposure", "temperature", "tint", "contrast", "saturation", "highlights", "shadows", "skin_tone", "gamma"] as const).some((k) => Math.abs((g[k] as number) - (d[k] as number)) > 1e-4)
    || !!g.lut_id || Object.values(g.wheels || {}).some((w) => Object.values(w).some((v) => Math.abs(v) > 1e-4));
};

/** The Color page: viewer, scopes, clip strip, primary wheels and bars. Every change is the same grade the export uses. */
export function ColorPage(p: {
  doc: Doc; media: Record<string, any>; luts: any[]; playhead: number; playing: boolean; fps: number; selected: string | null;
  onTime: (t: number) => void; setPlaying: (v: boolean) => void; onSelect: (id: string | null) => void; onChange: (d: Doc) => void; onLutsChanged: () => void;
}) {
  const { doc, media, playhead } = p;
  const [bypass, setBypass] = useState(false);
  const [copied, setCopied] = useState<Grade | null>(null);
  const strip = useMemo(() => doc.tracks.flatMap((t, ti) => (["video", "graphics", "adjustment"].includes(t.kind) ? t.clips.map((c) => ({ c, t, ti })) : []))
    .sort((a, b) => a.c.start - b.c.start || b.ti - a.ti), [doc]);
  const sel = p.selected ? findClip(doc, p.selected) : null;
  const current: { clip: Clip; track: Track } | null = sel && ["video", "graphics", "adjustment"].includes(sel.track.kind) ? sel
    : (() => { const c = activeVisual(doc, playhead); return c ? findClip(doc, c.id) : null; })();
  const clip = current?.clip || null;
  const m = clip?.media_id ? media[clip.media_id] : null;
  const g = clip?.props.grade;
  const profile = g?.input_profile || m?.color_profile || "rec709";
  const compatible = p.luts.filter((l) => l.value?.input_profile === profile);
  const srcT = clip ? clip.in_point + Math.min(Math.max(0, playhead - clip.start), end(clip) - clip.start - 0.01) * (clip.props.speed || 1) : 0;
  const idx = clip ? strip.findIndex((s) => s.c.id === clip.id) : -1;

  const setGrade = (fn: (g: Grade) => Grade) => clip && p.onChange(updateClip(doc, clip.id, (c) => ({ ...c, props: { ...c.props, grade: fn(c.props.grade) } })));
  const setG = (k: keyof Grade, v: any) => setGrade((x) => ({ ...x, [k]: v }));
  const setWheel = (n: WheelName, w: Wheel) => setGrade((x) => ({ ...x, wheels: { ...x.wheels, [n]: w } }));
  const go = (i: number) => { const s = strip[i]; if (!s) return; p.onSelect(s.c.id); p.onTime(s.c.start + Math.min(0.5, (end(s.c) - s.c.start) / 2)); };
  const pasteTo = (ids: string[]) => {
    if (!copied) return;
    let d = doc;
    for (const id of ids) d = updateClip(d, id, (c) => ({ ...c, props: { ...c.props, grade: { ...JSON.parse(JSON.stringify(copied)), input_profile: c.props.grade.input_profile } } }));
    p.onChange(d);
  };

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_92px_minmax(250px,32%)] bg-ink-950">
      {/* viewer row */}
      <div className="grid min-h-0 grid-cols-[230px_minmax(0,1fr)_380px] border-b border-ink-700">
        <aside className="min-h-0 space-y-3 overflow-y-auto border-r border-ink-700 bg-ink-900 p-3 text-xs">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Clip</div>
          {clip ? (<>
            <div className="truncate font-medium text-ink-100">{m?.filename || (current?.track.kind === "adjustment" ? "Adjustment layer" : "Clip")}</div>
            <div className="flex flex-wrap gap-1"><Badge>{current?.track.name || current?.track.kind}</Badge>{m && <Badge tone={profile.startsWith("slog3") ? "purple" : "neutral"}>{PROFILE_LABEL[profile] || profile}</Badge>}</div>
            {current?.track.kind !== "adjustment" && (
              <Select className="h-8 py-0 text-xs" value={g?.input_profile || ""} aria-label="Input colour profile" onChange={(e) => setG("input_profile", e.target.value || null)}>
                <option value="">Input: media profile</option>
                {Object.entries(PROFILE_LABEL).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>Input: {v}</option>)}
              </Select>
            )}
            <LutPicker profile={profile} luts={p.luts} compatible={compatible} value={g?.lut_id || null} onPick={(id) => setG("lut_id", id)}
              onUploaded={(id) => { p.onLutsChanged(); setG("lut_id", id); }} />
            <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Grade</div>
            <div className="grid grid-cols-2 gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => g && setCopied(JSON.parse(JSON.stringify(g)))} title="Copy this clip's grade"><ClipboardCopy className="h-3.5 w-3.5" /> Copy</Button>
              <Button size="sm" variant="secondary" disabled={!copied} onClick={() => pasteTo([clip.id])} title="Paste the copied grade onto this clip"><ClipboardPaste className="h-3.5 w-3.5" /> Paste</Button>
              <Button size="sm" variant="secondary" disabled={!copied} className="col-span-2" onClick={() => pasteTo(strip.filter((s) => s.t.kind !== "adjustment").map((s) => s.c.id))} title="Paste the copied grade onto every clip"><Copy className="h-3.5 w-3.5" /> Paste to all clips</Button>
              <Button size="sm" variant="ghost" className="col-span-2" onClick={() => setGrade((x) => ({ ...defaultProps().grade, input_profile: x.input_profile }))}><RotateCcw className="h-3.5 w-3.5" /> Reset grade</Button>
            </div>
            {copied && <p className="text-[10px] text-ink-400">A grade is copied. Paste it onto other clips.</p>}
          </>) : <p className="text-ink-400">Move the playhead over a clip, or pick one in the strip below.</p>}
        </aside>
        <section className="flex min-h-0 flex-col bg-black">
          <div className="min-h-0 flex-1"><Preview doc={doc} media={media} playhead={playhead} playing={p.playing} onTime={p.onTime} bypassGrade={bypass} /></div>
          <div className="flex items-center justify-center gap-2 border-t border-ink-800 bg-ink-900 py-1.5 text-xs">
            <Button size="sm" variant="ghost" onClick={() => go(idx - 1)} disabled={idx <= 0} aria-label="Previous clip (↑)" title="Previous clip (↑)"><ChevronLeft className="h-4 w-4" /></Button>
            <Button size="sm" variant="secondary" onClick={() => p.setPlaying(!p.playing)} aria-label={p.playing ? "Pause" : "Play"}>{p.playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}</Button>
            <Button size="sm" variant="ghost" onClick={() => go(idx + 1)} disabled={idx < 0 || idx >= strip.length - 1} aria-label="Next clip (↓)" title="Next clip (↓)"><ChevronRight className="h-4 w-4" /></Button>
            <span className="font-mono text-ink-200">{timecode(playhead, p.fps)}</span>
            <button className={`ml-3 inline-flex items-center gap-1 rounded px-2 py-1 ${bypass ? "bg-amber-600 text-white" : "text-ink-300 hover:bg-ink-700"}`} aria-pressed={bypass}
              title="Before / after: show the picture without this grade" onClick={() => setBypass(!bypass)}><SplitSquareHorizontal className="h-3.5 w-3.5" /> {bypass ? "Before (grade off)" : "Before / after"}</button>
          </div>
        </section>
        <aside className="min-h-0 overflow-y-auto border-l border-ink-700 bg-ink-900 p-2">
          {m && (m.kind === "video" || m.kind === "image") && g ? <Scopes mediaId={m.id} grade={g} t={srcT} />
            : <p className="p-3 text-xs text-ink-400">Scopes show the selected video clip.</p>}
        </aside>
      </div>
      {/* clip strip */}
      <div className="flex min-w-0 gap-1.5 overflow-x-auto border-b border-ink-700 bg-ink-900 px-2 py-1.5" role="listbox" aria-label="Clips">
        {strip.map((s, i) => {
          const mm = s.c.media_id ? media[s.c.media_id] : null;
          const on = clip?.id === s.c.id;
          return (
            <button key={s.c.id} role="option" aria-selected={on} onClick={() => go(i)} title={`${mm?.filename || "Adjustment layer"} · ${s.t.name || s.t.kind}`}
              className={`relative flex w-[118px] shrink-0 flex-col overflow-hidden rounded border text-left ${on ? "border-brand-400 ring-1 ring-brand-400" : "border-ink-700 hover:border-ink-500"}`}>
              <div className="relative h-[52px] w-full bg-ink-800">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {mm?.thumbnail_url ? <img src={mm.thumbnail_url} alt="" className="h-full w-full object-cover" /> : <Layers className="absolute inset-0 m-auto h-5 w-5 text-ink-400" />}
                <span className="absolute left-1 top-0.5 rounded bg-black/70 px-1 font-mono text-[9px] text-ink-100">{String(i + 1).padStart(2, "0")}</span>
                {isGraded(s.c) && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-brand-400" title="Graded" />}
              </div>
              <div className="flex justify-between gap-1 px-1 py-0.5 font-mono text-[9px] text-ink-300"><span>{timecode(s.c.start, p.fps)}</span><span>{s.t.name || (s.t.kind === "adjustment" ? "FX" : "V")}</span></div>
            </button>
          );
        })}
        {!strip.length && <p className="p-3 text-xs text-ink-400">Put clips on the timeline (Edit page) to grade them here.</p>}
      </div>
      {/* wheels + primaries */}
      <div className="grid min-h-0 grid-cols-[minmax(0,1fr)_300px] overflow-hidden bg-ink-900">
        <div className="flex min-w-0 items-start justify-around gap-2 overflow-x-auto px-3 py-2">
          {WHEELS.map(([n, label, hint]) => (
            <ColorWheel key={n} label={label} hint={hint} wheel={g?.wheels?.[n] || neutralWheels()[n]} disabled={!clip} onChange={(w) => setWheel(n, w)} />
          ))}
        </div>
        <div className="min-h-0 space-y-1.5 overflow-y-auto border-l border-ink-700 p-3">
          {g && (<>
            <Slider label="Contrast" value={g.contrast} min={-100} max={100} onChange={(v) => setG("contrast", v)} />
            <Slider label="Saturation" value={g.saturation} min={-100} max={100} onChange={(v) => setG("saturation", v)} />
            <Slider label="Temperature" value={g.temperature} min={-100} max={100} onChange={(v) => setG("temperature", v)} />
            <Slider label="Tint" value={g.tint} min={-100} max={100} onChange={(v) => setG("tint", v)} />
            <Slider label="Exposure" value={g.exposure} min={-3} max={3} step={0.05} unit=" st" onChange={(v) => setG("exposure", v)} />
            <Slider label="Highlights" value={g.highlights} min={-100} max={100} onChange={(v) => setG("highlights", v)} />
            <Slider label="Shadows" value={g.shadows} min={-100} max={100} onChange={(v) => setG("shadows", v)} />
            <Slider label="Skin tone" value={g.skin_tone} min={-100} max={100} onChange={(v) => setG("skin_tone", v)} />
          </>)}
        </div>
      </div>
    </div>
  );
}

/** Colour wheel: drag the puck to push a colour into this range; the ring below raises or lowers it. Double-click resets. */
function ColorWheel({ label, hint, wheel, onChange, disabled }: { label: string; hint: string; wheel: Wheel; onChange: (w: Wheel) => void; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const size = 128;
  const pk = rgbToPuck(wheel);
  const r = Math.hypot(pk.x, pk.y);
  const px = r > 1 ? pk.x / r : pk.x, py = r > 1 ? pk.y / r : pk.y;
  const stops = useMemo(() => Array.from({ length: 13 }, (_, i) => {
    const a = (i * 30 * Math.PI) / 180;
    const c = puckToRgb(Math.sin(a), Math.cos(a));
    const ch = (v: number) => Math.round(Math.min(1, Math.max(0, 0.5 + v * 1.1)) * 255);
    return `rgb(${ch(c.r)},${ch(c.g)},${ch(c.b)}) ${i * 30}deg`;
  }).join(","), []);
  const move = (e: RPointerEvent) => {
    const b = ref.current!.getBoundingClientRect();
    let x = ((e.clientX - b.left) / b.width) * 2 - 1, y = -(((e.clientY - b.top) / b.height) * 2 - 1);
    const d = Math.hypot(x, y);
    if (d > 1) { x /= d; y /= d; }
    if (e.shiftKey) { x *= 0.25; y *= 0.25; }
    onChange({ ...wheel, ...puckToRgb(x, y) });
  };
  const fmt = (v: number) => (v >= 0 ? " " : "") + v.toFixed(2);
  return (
    <div className={`flex w-[150px] shrink-0 flex-col items-center gap-1 ${disabled ? "pointer-events-none opacity-40" : ""}`}>
      <div className="flex w-full items-center justify-between text-[11px]"><span className="font-semibold text-ink-100">{label}</span>
        <button className="text-ink-400 hover:text-ink-100" title={`Reset ${label}`} aria-label={`Reset ${label}`} onClick={() => onChange({ r: 0, g: 0, b: 0, y: 0 })}><RotateCcw className="h-3 w-3" /></button></div>
      <div ref={ref} role="slider" aria-label={`${label} colour (${hint})`} aria-valuetext={`R ${wheel.r.toFixed(2)} G ${wheel.g.toFixed(2)} B ${wheel.b.toFixed(2)}`} tabIndex={0}
        className="relative cursor-crosshair touch-none rounded-full" style={{ width: size, height: size, background: `radial-gradient(circle, #2a2e36 0 46%, transparent 47%), conic-gradient(${stops})` }}
        onPointerDown={(e) => { (e.target as HTMLElement).setPointerCapture(e.pointerId); move(e); }}
        onPointerMove={(e) => { if (e.buttons) move(e); }}
        onDoubleClick={() => onChange({ ...wheel, r: 0, g: 0, b: 0 })}
        onKeyDown={(e) => {
          const st = e.shiftKey ? 0.01 : 0.05;
          const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, st], ArrowDown: [0, -st] }[e.key as string];
          if (d) { e.preventDefault(); e.stopPropagation(); onChange({ ...wheel, ...puckToRgb(px + d[0], py + d[1]) }); }
        }}>
        <div className="pointer-events-none absolute inset-[8%] rounded-full border border-ink-600/60" />
        <div className="pointer-events-none absolute left-1/2 top-0 h-full w-px bg-ink-500/40" /><div className="pointer-events-none absolute left-0 top-1/2 h-px w-full bg-ink-500/40" />
        <div className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-black/40 shadow"
          style={{ left: `${50 + px * 46}%`, top: `${50 - py * 46}%` }} />
      </div>
      <input type="range" min={-1} max={1} step={0.005} value={wheel.y} aria-label={`${label} master (${hint})`} className="w-full"
        onChange={(e) => onChange({ ...wheel, y: Number(e.target.value) })} onDoubleClick={() => onChange({ ...wheel, y: 0 })} />
      <div className="grid w-full grid-cols-4 text-center font-mono text-[9px] tabular-nums">
        <span className="text-ink-200">{fmt(wheel.y)}</span><span className="text-red-300">{fmt(wheel.r)}</span><span className="text-green-300">{fmt(wheel.g)}</span><span className="text-blue-300">{fmt(wheel.b)}</span>
      </div>
      <div className="grid w-full grid-cols-4 text-center text-[8px] uppercase text-ink-500"><span>Y</span><span>R</span><span>G</span><span>B</span></div>
    </div>
  );
}

type ScopeKind = "parade" | "waveform" | "vectorscope" | "histogram";

/** Scopes from the exact export frame (input transform, LUT, wheels, grade), refreshed after each change. */
export function Scopes({ mediaId, grade, t }: { mediaId: string; grade: Grade; t: number }) {
  const [kind, setKind] = useState<ScopeKind>("parade");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pixels, setPixels] = useState<ImageData | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify({ mediaId, grade, t: Math.round(t * 10) / 10 });
  useEffect(() => {
    const ctl = new AbortController();
    const h = setTimeout(async () => {
      setBusy(true); setErr(null);
      try {
        const r = await fetch(`${API_URL}/media/${mediaId}/graded-frame`, {
          method: "POST", credentials: "include", headers: { "content-type": "application/json" }, signal: ctl.signal,
          body: JSON.stringify({ t: Math.max(0, t), grade, height: 216 }) });
        if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail || `HTTP ${r.status}`);
        const bmp = await createImageBitmap(await r.blob());
        const w = 320, hh = Math.max(1, Math.round((bmp.height / bmp.width) * w));
        const c = document.createElement("canvas"); c.width = w; c.height = hh;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(bmp, 0, 0, w, hh);
        setPixels(ctx.getImageData(0, 0, w, hh));
      } catch (e: any) { if (e.name !== "AbortError") setErr(e.message); } finally { setBusy(false); }
    }, 300);
    return () => { clearTimeout(h); ctl.abort(); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (pixels && canvas.current) drawScope(canvas.current, pixels, kind); }, [pixels, kind]);
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex items-center gap-1">
        {(["parade", "waveform", "vectorscope", "histogram"] as ScopeKind[]).map((k) => (
          <button key={k} onClick={() => setKind(k)} aria-pressed={kind === k}
            className={`rounded px-1.5 py-0.5 text-[11px] capitalize ${kind === k ? "bg-brand-600 text-white" : "text-ink-300 hover:bg-ink-700"}`}>{k === "parade" ? "RGB parade" : k}</button>
        ))}
        {busy && <span className="ml-auto text-[10px] text-ink-400">updating…</span>}
      </div>
      <canvas ref={canvas} width={360} height={kind === "vectorscope" ? 300 : 220} className="w-full rounded bg-black" aria-label={`${kind} scope`} role="img" />
      {err && <p className="text-[11px] text-red-300">{err}</p>}
      <p className="text-[10px] text-ink-400">Measured on the frame at the playhead, rendered exactly like the export.</p>
    </div>
  );
}

function drawScope(cv: HTMLCanvasElement, img: ImageData, kind: ScopeKind) {
  const ctx = cv.getContext("2d")!;
  const W = cv.width, H = kind === "vectorscope" ? 300 : 220;
  cv.height = H;
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  const d = img.data, n = img.width * img.height;
  const out = ctx.createImageData(W, H);
  const o = out.data;
  const add = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (Math.floor(y) * W + Math.floor(x)) * 4;
    o[i] = Math.min(255, o[i] + r); o[i + 1] = Math.min(255, o[i + 1] + g); o[i + 2] = Math.min(255, o[i + 2] + b); o[i + 3] = 255;
  };
  const pad = 14, top = 6, bh = H - top - 16;
  const yOf = (v: number) => top + bh - (v / 255) * bh;
  if (kind === "parade" || kind === "waveform") {
    const k = kind === "parade" ? 3 : 1;
    const sw = (W - pad - 4) / k;
    const inten = Math.max(8, Math.round(2400 / img.height));
    for (let p = 0; p < n; p++) {
      const x = p % img.width, r = d[p * 4], g = d[p * 4 + 1], b = d[p * 4 + 2];
      const fx = (x / img.width) * sw;
      if (kind === "parade") {
        add(pad + fx, yOf(r), inten, inten * 0.25, inten * 0.25);
        add(pad + sw + fx, yOf(g), inten * 0.25, inten, inten * 0.25);
        add(pad + 2 * sw + fx, yOf(b), inten * 0.3, inten * 0.4, inten);
      } else {
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        add(pad + fx, yOf(y), inten * 0.75, inten, inten * 0.75);
      }
    }
    ctx.putImageData(out, 0, 0);
    ctx.strokeStyle = "rgba(255,255,255,0.12)"; ctx.fillStyle = "rgba(255,255,255,0.45)"; ctx.font = "9px ui-monospace, monospace";
    for (const v of [0, 25, 50, 75, 100]) { const y = yOf((v / 100) * 255); ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W, y); ctx.stroke(); ctx.fillText(String(v), 0, y + 3); }
    if (kind === "parade") for (let i = 1; i < 3; i++) { ctx.beginPath(); ctx.moveTo(pad + i * sw, top); ctx.lineTo(pad + i * sw, top + bh); ctx.stroke(); }
  } else if (kind === "vectorscope") {
    const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 10;
    const inten = 28;
    for (let p = 0; p < n; p++) {
      const r = d[p * 4] / 255, g = d[p * 4 + 1] / 255, b = d[p * 4 + 2] / 255;
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const cb = (b - y) / 1.8556, cr = (r - y) / 1.5748;  // -0.5..0.5
      add(cx + cb * 2 * R, cy - cr * 2 * R, inten * (0.4 + r), inten * (0.4 + g), inten * (0.4 + b));
    }
    ctx.putImageData(out, 0, 0);
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    for (const f of [0.25, 0.5, 0.75, 1]) { ctx.beginPath(); ctx.arc(cx, cy, R * f, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
    // 75% colour targets and the skin tone line
    ctx.font = "9px ui-sans-serif, system-ui"; ctx.fillStyle = "rgba(255,255,255,0.6)";
    for (const [lab, r, g, b] of [["R", 0.75, 0, 0], ["Mg", 0.75, 0, 0.75], ["B", 0, 0, 0.75], ["Cy", 0, 0.75, 0.75], ["G", 0, 0.75, 0], ["Yl", 0.75, 0.75, 0]] as [string, number, number, number][]) {
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const x0 = cx + ((b - y) / 1.8556) * 2 * R, y0 = cy - ((r - y) / 1.5748) * 2 * R;
      ctx.strokeRect(x0 - 4, y0 - 4, 8, 8); ctx.fillText(lab, x0 + 6, y0 + 3);
    }
    const skin = (123 * Math.PI) / 180;
    ctx.strokeStyle = "rgba(255,190,120,0.45)"; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(skin) * R, cy - Math.sin(skin) * R); ctx.stroke();
  } else {
    const bins = [new Float32Array(256), new Float32Array(256), new Float32Array(256)];
    for (let p = 0; p < n; p++) { bins[0][d[p * 4]]++; bins[1][d[p * 4 + 1]]++; bins[2][d[p * 4 + 2]]++; }
    const max = Math.max(...bins.flatMap((b) => Array.from(b.slice(2, 254)))) || 1;
    ctx.globalCompositeOperation = "lighter";
    (["rgba(255,70,70,0.7)", "rgba(70,255,70,0.7)", "rgba(90,120,255,0.8)"]).forEach((col, ci) => {
      ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(pad, top + bh);
      for (let v = 0; v < 256; v++) ctx.lineTo(pad + (v / 255) * (W - pad - 4), top + bh - Math.min(1, bins[ci][v] / max) * bh);
      ctx.lineTo(W - 4, top + bh); ctx.closePath(); ctx.fill();
    });
    ctx.globalCompositeOperation = "source-over";
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    for (const v of [0, 25, 50, 75, 100]) { const x = pad + (v / 100) * (W - pad - 4); ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + bh); ctx.stroke(); }
  }
}
