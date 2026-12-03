"use client";
import clsx from "clsx";
import {
  ArrowDown, ArrowUp, Circle, Copy, Download, Eye, EyeOff, ImagePlus, Minus, Redo2, Save, Square, SunMedium, Trash2, Type, Undo2, X,
} from "lucide-react";
import { PointerEvent as RPointerEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Slider } from "@/components/editor/Inspector";
import { Button, ErrorBox, Input, Select, Textarea } from "@/components/ui";
import { API_URL, api } from "@/lib/api";
import { FONTS } from "@/lib/cgproj";
import { uploadFile } from "@/lib/upload";

/** A layered design: every layer stays editable and the PNG is only an output. */
export type Spec = {
  width: number; height: number; background?: string; format?: string;
  layers: any[]; effects?: Record<string, any>; refs?: Record<string, string>;
};

const uid = () => Math.random().toString(36).slice(2, 8);
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
const LABEL: Record<string, string> = { text: "Text", rect: "Rectangle", ellipse: "Circle", line: "Line", gradient: "Gradient", image: "Picture" };

// one-click looks for the whole design
const LOOKS: [string, Record<string, any>][] = [
  ["None", {}],
  ["Cinematic", { vignette: 55, contrast: 15, saturation: -10, tint: "#0EA5E9", tint_strength: 6 }],
  ["Warm", { tint: "#F97316", tint_strength: 10, saturation: 10 }],
  ["Cool", { tint: "#3B82F6", tint_strength: 10 }],
  ["Vivid", { saturation: 35, contrast: 15 }],
  ["Retro film", { grain: 45, vignette: 40, saturation: -25, tint: "#D97706", tint_strength: 8 }],
  ["Moody", { brightness: -12, contrast: 20, saturation: -30, vignette: 60 }],
  ["Bright & clean", { brightness: 10, contrast: -5, saturation: 5 }],
];

// one-click text styles
const TEXT_STYLES: [string, Record<string, any>][] = [
  ["Bold outline", { stroke: 4, stroke_color: "#000000", shadow: null, glow: null, box: null, case: "upper" }],
  ["Soft shadow", { stroke: 0, shadow: { on: true, color: "#000000B3", blur: 14, x: 4, y: 6 }, glow: null, box: null }],
  ["Neon glow", { stroke: 0, color: "#FFFFFF", glow: { on: true, color: "#22D3EE", blur: 18 }, shadow: null, box: null }],
  ["Label box", { stroke: 0, box: { on: true, color: "#000000B3", padding: 24, radius: 12 }, shadow: null, glow: null }],
  ["Plain", { stroke: 0, shadow: null, glow: null, box: null, case: null }],
];

function approxBox(l: any, W: number, H: number): [number, number, number, number] | null {
  if (l.type === "text") {
    const size = l.size || 72;
    const maxW = l.max_width || W - 2 * (l.x || 0);
    const lines = Math.max(1, Math.ceil((String(l.text || "").length * size * 0.55) / Math.max(40, maxW))) + (String(l.text || "").match(/\n/g)?.length || 0);
    return [l.x || 0, l.y || 0, maxW, lines * size * (l.line_height || 1.1)];
  }
  if (l.type === "line") return [Math.min(l.x, l.x2), Math.min(l.y, l.y2) - (l.width || 6), Math.abs(l.x2 - l.x) || 6, Math.abs(l.y2 - l.y) + 2 * (l.width || 6)];
  if (l.type === "gradient") return [0, 0, W, H];
  return [l.x || 0, l.y || 0, l.w ?? W, l.h ?? H];
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block space-y-1"><span className="text-[11px] text-ink-400">{label}</span>{children}</label>;
}

/** Colour picker that keeps the transparency part (#RRGGBBAA) and lets you change it. */
function ColorField({ label, value, onChange, alpha = false }: { label: string; value?: string; onChange: (v: string) => void; alpha?: boolean }) {
  const v = (value || "#FFFFFF").toUpperCase();
  const rgb = v.slice(0, 7);
  const a = v.length === 9 ? parseInt(v.slice(7), 16) / 255 : 1;
  const hexA = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, "0").toUpperCase();
  return (
    <div className="space-y-1">
      <span className="text-[11px] text-ink-400">{label}</span>
      <div className="flex items-center gap-2">
        <input type="color" aria-label={label} value={rgb} onChange={(e) => onChange(e.target.value.toUpperCase() + (v.length === 9 ? v.slice(7) : ""))}
          className="h-8 w-10 shrink-0 cursor-pointer rounded border border-ink-700 bg-transparent" />
        <Input className="h-8 font-mono text-xs" value={v} onChange={(e) => /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(e.target.value) && onChange(e.target.value.toUpperCase())} />
      </div>
      {alpha && <Slider label="Opacity" value={Math.round(a * 100)} min={0} max={100} unit="%" reset={100} onChange={(x) => onChange(rgb + (x >= 100 ? "" : hexA(x / 100)))} />}
    </div>
  );
}

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> {label}</label>;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <div className="space-y-2.5 border-b border-ink-700 p-3"><div className="text-[11px] font-semibold uppercase tracking-wider text-ink-400">{title}</div>{children}</div>;
}

/** Font family (grouped, each shown in its own face) and its styles: Regular, Bold, Italic, Light... */
export function FontPicker({ fonts, family, style, onChange }: {
  fonts: { family: string; category: string; styles: string[] }[]; family: string; style: string; onChange: (family: string, style: string | null) => void;
}) {
  const [q, setQ] = useState("");
  const cats = Array.from(new Set(fonts.map((f) => f.category)));
  const cur = fonts.find((f) => f.family === family);
  const shown = q ? fonts.filter((f) => f.family.toLowerCase().includes(q.toLowerCase())) : fonts;
  const face = (st: string) => ({
    fontFamily: `"${family}", sans-serif`,
    fontWeight: /black|heavy|extrabold|ultrabold/i.test(st) ? 900 : /bold|demi/i.test(st) ? 700 : /medium/i.test(st) ? 500 : /light|thin/i.test(st) ? 300 : 400,
    fontStyle: /italic|oblique/i.test(st) ? "italic" : "normal",
  });
  return (
    <div className="space-y-2">
      <span className="text-[11px] text-ink-400">Font ({fonts.length} on this computer)</span>
      <Input className="h-8 text-xs" placeholder="Search fonts…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="max-h-56 overflow-y-auto rounded-lg border border-ink-700">
        {cats.map((c) => {
          const list = shown.filter((f) => f.category === c);
          if (!list.length) return null;
          return (
            <div key={c}>
              <div className="sticky top-0 bg-ink-850 px-2 py-1 text-[10px] uppercase tracking-wider text-ink-400">{c}</div>
              {list.map((f) => (
                <button key={f.family} onClick={() => onChange(f.family, null)} title={f.family}
                  className={clsx("block w-full truncate px-2 py-1 text-left text-[15px]", f.family === family ? "bg-brand-500/15 text-brand-300" : "hover:bg-ink-800")}
                  style={{ fontFamily: `"${f.family}", sans-serif` }}>{f.family}</button>
              ))}
            </div>
          );
        })}
        {!shown.length && <p className="p-2 text-center text-[11px] text-ink-400">No font matches “{q}”.</p>}
      </div>
      {cur && cur.styles.length > 1 && (
        <div className="space-y-1">
          <span className="text-[11px] text-ink-400">Style</span>
          <div className="flex flex-wrap gap-1">
            {cur.styles.map((st) => {
              // with no style chosen the design uses the font's bold face (or the nearest)
              const on = style ? style === st : st === (["Bold", "Semibold", "SemiBold", "Demi Bold", "Medium", "Regular"].find((x) => cur.styles.includes(x)) || cur.styles[0]);
              return (
                <button key={st} onClick={() => onChange(family, st)} style={face(st)}
                  className={clsx("rounded-md border px-2 py-1 text-xs", on ? "border-brand-500 bg-brand-500/15 text-brand-300" : "border-ink-700 hover:bg-ink-800")}>{st}</button>
              );
            })}
          </div>
        </div>
      )}
      <p className="text-[10px] text-ink-400">Install a font on this computer and it appears here under “Your fonts”.</p>
    </div>
  );
}

export function DesignEditor({ item, formats, onClose, onSaved }: {
  item: { id: string | null; title: string; data: { design: Spec } };
  formats: Record<string, { width: number; height: number }>;
  onClose: () => void; onSaved: () => void;
}) {
  const [spec, setSpecRaw] = useState<Spec>(() => {
    const s = clone(item.data.design);
    s.layers = s.layers.map((l: any) => ({ ...l, id: l.id || uid() }));
    return s;
  });
  const [past, setPast] = useState<Spec[]>([]);
  const [future, setFuture] = useState<Spec[]>([]);
  const [sel, setSel] = useState<number | null>(null);
  const [title, setTitle] = useState(item.title || "Design");
  const [preview, setPreview] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [dirty, setDirty] = useState(!item.id);
  // every font on this computer that suits designs, with its styles (Bold, Italic, Light...)
  const [fontList, setFontList] = useState<{ family: string; category: string; styles: string[] }[]>([]);
  useEffect(() => { api("/designs/fonts").then(setFontList).catch(() => setFontList(FONTS.map((f) => ({ family: f, category: "Fonts", styles: [] })))); }, []);
  const imgRef = useRef<HTMLImageElement>(null);
  const idRef = useRef<string | null>(item.id);  // a new design gets its id on first save
  const W = spec.width, H = spec.height;
  const layer = sel != null ? spec.layers[sel] : null;

  // every change goes through here so it can be undone
  const setSpec = useCallback((next: Spec, record = true) => {
    setSpecRaw((cur) => { if (record) { setPast((p) => [...p.slice(-60), cur]); setFuture([]); } return next; });
    setDirty(true);
  }, []);
  const undo = () => { if (!past.length) return; setFuture((f) => [spec, ...f]); setSpecRaw(past[past.length - 1]); setPast((p) => p.slice(0, -1)); };
  const redo = () => { if (!future.length) return; setPast((p) => [...p, spec]); setSpecRaw(future[0]); setFuture((f) => f.slice(1)); };
  const patchLayer = (i: number, patch: Record<string, any>, record = true) =>
    setSpec({ ...spec, layers: spec.layers.map((l, j) => (j === i ? { ...l, ...patch } : l)) }, record);
  const setL = (patch: Record<string, any>) => sel != null && patchLayer(sel, patch);
  const setFx = (patch: Record<string, any>) => setSpec({ ...spec, effects: { ...(spec.effects || {}), ...patch } });

  // live preview: the server's own renderer, so what you see is exactly what you export
  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      setRendering(true);
      try {
        const res = await fetch(`${API_URL}/designs/preview`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ design: spec }) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.detail || "Preview failed");
        const url = URL.createObjectURL(await res.blob());
        if (live) { setPreview((old) => { if (old) URL.revokeObjectURL(old); return url; }); setErr(null); } else URL.revokeObjectURL(url);
      } catch (e: any) { if (live) setErr(e.message); }
      if (live) setRendering(false);
    }, 220);
    return () => { live = false; clearTimeout(t); };
  }, [spec]);

  // drag the selected layer on the picture; click to pick a layer
  const drag = useRef<{ x0: number; y0: number; base: any; moved: boolean; scale: number } | null>(null);
  function toDesign(e: RPointerEvent) {
    const r = imgRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H, scale: W / r.width };
  }
  function down(e: RPointerEvent) {
    if (!imgRef.current) return;
    const p = toDesign(e);
    // pick the top-most layer under the pointer (gradients only by the layer list)
    let pick = sel;
    const hit = [...spec.layers.keys()].reverse().find((i) => {
      const l = spec.layers[i];
      if (l.visible === false || l.locked || l.type === "gradient") return false;
      const b = approxBox(l, W, H);
      return b && p.x >= b[0] && p.x <= b[0] + b[2] && p.y >= b[1] && p.y <= b[1] + b[3];
    });
    if (hit !== undefined && (sel == null || !(() => { const b = approxBox(spec.layers[sel], W, H); return b && p.x >= b[0] && p.x <= b[0] + b[2] && p.y >= b[1] && p.y <= b[1] + b[3]; })())) pick = hit;
    if (hit === undefined) pick = null;
    setSel(pick);
    if (pick == null || spec.layers[pick].type === "gradient") return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x0: e.clientX, y0: e.clientY, base: spec.layers[pick], moved: false, scale: p.scale };
    setPast((ps) => [...ps.slice(-60), spec]); setFuture([]);
  }
  function move(e: RPointerEvent) {
    const d = drag.current;
    if (!d || sel == null) return;
    const dx = Math.round((e.clientX - d.x0) * d.scale), dy = Math.round((e.clientY - d.y0) * d.scale);
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 2) return;
    d.moved = true;
    const b = d.base;
    patchLayer(sel, b.type === "line" ? { x: b.x + dx, y: b.y + dy, x2: b.x2 + dx, y2: b.y2 + dy } : { x: (b.x || 0) + dx, y: (b.y || 0) + dy }, false);
  }
  const up = () => { drag.current = null; };

  // keyboard: undo/redo, delete, nudge
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
      if (mod && e.key.toLowerCase() === "d" && sel != null) { e.preventDefault(); duplicateLayer(sel); return; }
      if (sel == null) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); removeLayer(sel); }
      const step = e.shiftKey ? 10 : 1;
      const nudge = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, number[]>)[e.key];
      if (nudge) {
        e.preventDefault();
        const l = spec.layers[sel];
        setL(l.type === "line" ? { x: l.x + nudge[0], y: l.y + nudge[1], x2: l.x2 + nudge[0], y2: l.y2 + nudge[1] } : { x: (l.x || 0) + nudge[0], y: (l.y || 0) + nudge[1] });
      }
      if (e.key === "Escape") setSel(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---- layer operations
  function addLayer(l: any) {
    const layers = [...spec.layers, { id: uid(), visible: true, ...l }];
    setSpec({ ...spec, layers });
    setSel(layers.length - 1);
  }
  function removeLayer(i: number) {
    const l = spec.layers[i];
    const refs = { ...(spec.refs || {}) };
    if (l.type === "image" && l.ref && !spec.layers.some((x, j) => j !== i && x.ref === l.ref)) delete refs[l.ref];
    setSpec({ ...spec, refs, layers: spec.layers.filter((_, j) => j !== i) });
    setSel(null);
  }
  function duplicateLayer(i: number) {
    const l = clone(spec.layers[i]);
    const layers = [...spec.layers];
    layers.splice(i + 1, 0, { ...l, id: uid(), x: (l.x || 0) + 24, y: (l.y || 0) + 24, ...(l.type === "line" ? { x2: l.x2 + 24, y2: l.y2 + 24 } : {}) });
    setSpec({ ...spec, layers });
    setSel(i + 1);
  }
  function moveLayer(i: number, dir: 1 | -1) {
    const j = i + dir;
    if (j < 0 || j >= spec.layers.length) return;
    const layers = [...spec.layers];
    [layers[i], layers[j]] = [layers[j], layers[i]];
    setSpec({ ...spec, layers });
    setSel(j);
  }
  async function addPicture(f: File, replace?: number) {
    setBusy("Uploading picture…"); setErr(null);
    try {
      const m = await uploadFile(f, null, (p) => setBusy(`Uploading ${Math.round((p.sent / p.total) * 100)}%`));
      if (m.kind && m.kind !== "image") throw new Error("Please choose a picture (JPG, PNG or WebP)");
      const ref = "img_" + m.id.slice(0, 8);
      const refs = { ...(spec.refs || {}), [ref]: m.id };
      if (replace != null) setSpec({ ...spec, refs, layers: spec.layers.map((l, j) => (j === replace ? { ...l, ref } : l)) });
      else {
        const layers = [...spec.layers, { id: uid(), type: "image", ref, x: Math.round(W * 0.25), y: Math.round(H * 0.2), w: Math.round(W * 0.5), h: Math.round(H * 0.6), fit: "contain", visible: true }];
        setSpec({ ...spec, refs, layers });
        setSel(layers.length - 1);
      }
    } catch (e: any) { setErr(e.message); }
    setBusy(null);
  }

  // ---- save / copies
  async function save() {
    setBusy("Saving…"); setErr(null);
    try {
      if (idRef.current) {
        await api(`/designs/${idRef.current}`, { method: "PUT", json: { design: spec } });
        await api(`/content/${idRef.current}`, { method: "PATCH", json: { title } }).catch(() => {});
      } else {
        const d = await api(`/designs/from-spec`, { method: "POST", json: { design: spec, title } });
        idRef.current = d.id;
      }
      setDirty(false);
      onSaved();
    } catch (e: any) { setErr(e.message); }
    setBusy(null);
  }
  async function saveCopy(fmt?: string) {
    let s = clone(spec);
    let name = `${title} (copy)`;
    if (fmt && formats[fmt]) {
      const { width: W2, height: H2 } = formats[fmt];
      const sx = W2 / W, sy = H2 / H, k = Math.min(sx, sy);
      s = { ...s, width: W2, height: H2, format: fmt, layers: s.layers.map((l: any) => {
        const o = { ...l };
        for (const key of ["x", "x2"]) if (o[key] != null) o[key] = Math.round(o[key] * sx);
        for (const key of ["y", "y2"]) if (o[key] != null) o[key] = Math.round(o[key] * sy);
        if (o.type === "image" && o.ref === "background") { o.w = W2; o.h = H2; }
        else { if (o.w != null) o.w = Math.round(o.w * k); if (o.h != null) o.h = Math.round(o.h * k); }
        for (const key of ["size", "max_width", "radius", "width", "stroke_width"]) if (o[key] != null) o[key] = Math.round(o[key] * (key === "max_width" ? sx : k));
        return o;
      }) };
      name = `${title} · ${fmt.replace(/_/g, " ")}`;
    }
    setBusy("Saving copy…"); setErr(null);
    try { await api(`/designs/from-spec`, { method: "POST", json: { design: s, title: name } }); onSaved(); setBusy(`Saved “${name}” to your designs`); setTimeout(() => setBusy(null), 2500); }
    catch (e: any) { setErr(e.message); setBusy(null); }
  }

  const box = layer ? approxBox(layer, W, H) : null;
  const f = layer?.filters || {};
  const setF = (patch: Record<string, any>) => setL({ filters: { ...f, ...patch } });
  const fx = spec.effects || {};

  return (
    <div className="fixed inset-0 z-[300] flex flex-col bg-ink-950">
      {/* top bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-700 bg-ink-900 px-3 py-2">
        <button aria-label="Close editor" title="Close" className="rounded p-1.5 hover:bg-ink-700" onClick={() => { if (!dirty || confirm("Close without saving your changes?")) onClose(); }}><X className="h-4 w-4" /></button>
        <Input className="h-8 w-64" value={title} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} aria-label="Design name" />
        <span className="text-xs text-ink-400">{W}×{H}</span>
        <div className="mx-1 h-5 w-px bg-ink-700" />
        <Button size="sm" variant="ghost" disabled={!past.length} onClick={undo} title="Undo (⌘Z)"><Undo2 className="h-3.5 w-3.5" /></Button>
        <Button size="sm" variant="ghost" disabled={!future.length} onClick={redo} title="Redo (⇧⌘Z)"><Redo2 className="h-3.5 w-3.5" /></Button>
        <div className="mx-1 h-5 w-px bg-ink-700" />
        <Select className="h-8 !w-auto py-0 text-xs" value="" aria-label="Resize to another format" onChange={(e) => e.target.value && saveCopy(e.target.value)}>
          <option value="">Resize copy to…</option>
          {Object.entries(formats).map(([k, v]) => <option key={k} value={k}>{k.replace(/_/g, " ")} — {v.width}×{v.height}</option>)}
        </Select>
        <Button size="sm" variant="ghost" onClick={() => saveCopy()} title="Save a copy as a new design"><Copy className="h-3.5 w-3.5" /> Duplicate</Button>
        {preview && <a className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-ink-200 hover:bg-ink-700" href={preview} download={`${title.replace(/[^\w\- ]+/g, "").trim() || "design"}-preview.png`} title="Download this preview (save first for the full-size PNG)"><Download className="h-3.5 w-3.5" /> Preview PNG</a>}
        <div className="ml-auto flex items-center gap-2">
          {busy && <span className="text-xs text-ink-300">{busy}</span>}
          {dirty && !busy && <span className="text-xs text-amber-300">Unsaved</span>}
          <Button size="sm" onClick={save} loading={busy === "Saving…"}><Save className="h-3.5 w-3.5" /> Save</Button>
        </div>
      </div>
      {err && <div className="border-b border-ink-700 p-2"><ErrorBox error={err} /></div>}

      <div className="grid min-h-0 flex-1 grid-cols-[230px_minmax(0,1fr)_300px]">
        {/* layers */}
        <aside className="flex min-h-0 flex-col border-r border-ink-700 bg-ink-900">
          <div className="grid grid-cols-3 gap-1 border-b border-ink-700 p-2 text-[11px]">
            {[
              ["Text", <Type key="t" className="h-4 w-4" />, () => addLayer({ type: "text", text: "Your text", x: Math.round(W * 0.08), y: Math.round(H * 0.4), size: Math.round(Math.min(W, H) * 0.08), color: "#FFFFFF", font: "Inter", max_width: Math.round(W * 0.84) })],
              ["Box", <Square key="r" className="h-4 w-4" />, () => addLayer({ type: "rect", x: Math.round(W * 0.1), y: Math.round(H * 0.1), w: Math.round(W * 0.3), h: Math.round(H * 0.2), fill: "#1688FF", radius: 16 })],
              ["Circle", <Circle key="c" className="h-4 w-4" />, () => { const s = Math.round(Math.min(W, H) * 0.25); addLayer({ type: "ellipse", x: Math.round(W / 2 - s / 2), y: Math.round(H / 2 - s / 2), w: s, h: s, fill: "#FACC15" }); }],
              ["Line", <Minus key="l" className="h-4 w-4" />, () => addLayer({ type: "line", x: Math.round(W * 0.1), y: Math.round(H * 0.5), x2: Math.round(W * 0.4), y2: Math.round(H * 0.5), width: 8, color: "#FFFFFF" })],
              ["Gradient", <SunMedium key="g" className="h-4 w-4" />, () => addLayer({ type: "gradient", color: "#000000E6", color2: "", direction: "down", from: 0.3 })],
            ].map(([label, icon, fn]) => (
              <button key={label as string} onClick={fn as () => void} className="flex flex-col items-center gap-1 rounded-lg border border-ink-700 py-2 hover:border-brand-500 hover:bg-ink-800">{icon as ReactNode}{label as string}</button>
            ))}
            <label className="flex cursor-pointer flex-col items-center gap-1 rounded-lg border border-ink-700 py-2 hover:border-brand-500 hover:bg-ink-800">
              <ImagePlus className="h-4 w-4" />Picture
              <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { const fl = e.target.files?.[0]; e.target.value = ""; if (fl) addPicture(fl); }} />
            </label>
          </div>
          <div className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wider text-ink-400">Layers <span className="font-normal normal-case">(top first)</span></div>
          <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {[...spec.layers.keys()].reverse().map((i) => {
              const l = spec.layers[i];
              return (
                <li key={l.id || i} onClick={() => setSel(i)}
                  className={clsx("group flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs", sel === i ? "bg-brand-500/15 text-brand-300" : "hover:bg-ink-800")}>
                  <button aria-label={l.visible === false ? "Show layer" : "Hide layer"} onClick={(e) => { e.stopPropagation(); patchLayer(i, { visible: l.visible === false }); }}
                    className="text-ink-400 hover:text-ink-50">{l.visible === false ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}</button>
                  <span className="min-w-0 flex-1 truncate">{l.type === "text" ? `“${l.text || ""}”` : LABEL[l.type] || l.type}{l.id && l.type !== "text" && !/^[a-z0-9]{6}$/.test(l.id) ? ` · ${l.id}` : ""}</span>
                  <span className="hidden items-center gap-0.5 group-hover:flex">
                    <button aria-label="Move up" onClick={(e) => { e.stopPropagation(); moveLayer(i, 1); }}><ArrowUp className="h-3 w-3" /></button>
                    <button aria-label="Move down" onClick={(e) => { e.stopPropagation(); moveLayer(i, -1); }}><ArrowDown className="h-3 w-3" /></button>
                    <button aria-label="Duplicate layer" onClick={(e) => { e.stopPropagation(); duplicateLayer(i); }}><Copy className="h-3 w-3" /></button>
                    <button aria-label="Delete layer" onClick={(e) => { e.stopPropagation(); removeLayer(i); }}><Trash2 className="h-3 w-3 text-red-300" /></button>
                  </span>
                </li>
              );
            })}
            {!spec.layers.length && <li className="p-2 text-center text-[11px] text-ink-400">Empty canvas. Add text, shapes or a picture above.</li>}
          </ul>
          <p className="border-t border-ink-700 p-2 text-[10px] leading-snug text-ink-400">Click the picture to pick a layer, drag to move it. Arrow keys nudge (⇧ for 10 px), ⌘D duplicates, ⌫ deletes, ⌘Z undoes.</p>
        </aside>

        {/* canvas */}
        <section className="relative flex min-h-0 items-center justify-center overflow-hidden p-6" onPointerDown={(e) => { if (e.target === e.currentTarget) setSel(null); }}>
          {preview ? (
            <div className="relative max-h-full max-w-full" style={{ aspectRatio: `${W} / ${H}`, height: W >= H ? undefined : "100%", width: W >= H ? "100%" : undefined }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img ref={imgRef} src={preview} alt="Design preview" draggable={false} onPointerDown={down} onPointerMove={move} onPointerUp={up}
                className={clsx("h-full w-full select-none rounded shadow-2xl", layer && layer.type !== "gradient" ? "cursor-move" : "cursor-pointer")} />
              {box && layer?.type !== "gradient" && (
                <div className="pointer-events-none absolute border-2 border-dashed border-brand-400"
                  style={{ left: `${(box[0] / W) * 100}%`, top: `${(box[1] / H) * 100}%`, width: `${(box[2] / W) * 100}%`, height: `${(box[3] / H) * 100}%` }} />
              )}
            </div>
          ) : <span className="text-sm text-ink-400">Rendering…</span>}
          {rendering && <span className="absolute right-3 top-3 rounded bg-ink-900/80 px-2 py-0.5 text-[10px] text-ink-300">updating…</span>}
        </section>

        {/* properties */}
        <aside className="min-h-0 overflow-y-auto border-l border-ink-700 bg-ink-900 text-sm">
          {layer ? (
            <>
              <div className="flex items-center justify-between border-b border-ink-700 px-3 py-2 text-xs font-semibold">
                {LABEL[layer.type] || layer.type} layer
                <button className="text-[11px] font-normal text-ink-400 hover:text-ink-50" onClick={() => setSel(null)}>Design settings</button>
              </div>
              {layer.type === "text" && (
                <>
                  <Group title="Text">
                    <Textarea value={layer.text || ""} onChange={(e) => setL({ text: e.target.value })} className="min-h-[70px]" />
                    <FontPicker fonts={fontList} family={layer.font || "Inter"} style={layer.font_style || ""}
                      onChange={(font, font_style) => setL({ font, font_style })} />
                    <Slider label="Size" value={layer.size || 72} min={8} max={Math.round(Math.min(W, H) * 0.4)} reset={72} onChange={(v) => setL({ size: v })} />
                    <ColorField label="Colour" value={layer.color} onChange={(v) => setL({ color: v })} alpha />
                    <div className="grid grid-cols-3 gap-1">
                      {["left", "center", "right"].map((a) => <Button key={a} size="sm" variant={(layer.align || "left") === a ? "primary" : "secondary"} onClick={() => setL({ align: a, max_width: layer.max_width || W - 2 * (layer.x || 0) })} className="capitalize">{a}</Button>)}
                    </div>
                    <Toggle label="CAPITAL LETTERS" on={layer.case === "upper"} onChange={(v) => setL({ case: v ? "upper" : null })} />
                    <Slider label="Line spacing" value={layer.line_height || 1.1} min={0.7} max={2.5} step={0.05} reset={1.1} onChange={(v) => setL({ line_height: v })} />
                    <Slider label="Text box width" value={layer.max_width || W - 2 * (layer.x || 0)} min={50} max={W} reset={Math.round(W * 0.84)} unit="px" onChange={(v) => setL({ max_width: v })} />
                  </Group>
                  <Group title="Text styles">
                    <div className="grid grid-cols-2 gap-1.5">
                      {TEXT_STYLES.map(([n, st]) => <Button key={n} size="sm" variant="secondary" onClick={() => setL(st)}>{n}</Button>)}
                    </div>
                    <Slider label="Outline" value={layer.stroke || 0} min={0} max={20} reset={0} unit="px" onChange={(v) => setL({ stroke: v })} />
                    {(layer.stroke || 0) > 0 && <ColorField label="Outline colour" value={layer.stroke_color || "#000000"} onChange={(v) => setL({ stroke_color: v })} />}
                    <Toggle label="Background box" on={!!layer.box?.on} onChange={(v) => setL({ box: v ? { on: true, color: "#000000B3", padding: Math.round((layer.size || 72) * 0.3), radius: 12 } : null })} />
                    {layer.box?.on && <>
                      <ColorField label="Box colour" value={layer.box.color} alpha onChange={(v) => setL({ box: { ...layer.box, color: v } })} />
                      <Slider label="Box padding" value={layer.box.padding ?? 20} min={0} max={120} reset={20} unit="px" onChange={(v) => setL({ box: { ...layer.box, padding: v } })} />
                      <Slider label="Box corners" value={layer.box.radius ?? 12} min={0} max={120} reset={12} unit="px" onChange={(v) => setL({ box: { ...layer.box, radius: v } })} />
                    </>}
                  </Group>
                </>
              )}
              {(layer.type === "rect" || layer.type === "ellipse") && (
                <Group title="Shape">
                  <ColorField label="Fill" value={layer.fill || "#1688FF"} alpha onChange={(v) => setL({ fill: v })} />
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Width"><Input type="number" value={layer.w} onChange={(e) => setL({ w: Number(e.target.value) })} /></Field>
                    <Field label="Height"><Input type="number" value={layer.h} onChange={(e) => setL({ h: Number(e.target.value) })} /></Field>
                  </div>
                  {layer.type === "rect" && <Slider label="Rounded corners" value={layer.radius || 0} min={0} max={Math.round(Math.min(layer.w, layer.h) / 2)} reset={0} unit="px" onChange={(v) => setL({ radius: v })} />}
                  <Slider label="Border" value={layer.stroke_width || 0} min={0} max={40} reset={0} unit="px" onChange={(v) => setL({ stroke_width: v })} />
                  {(layer.stroke_width || 0) > 0 && <ColorField label="Border colour" value={layer.stroke_color || "#FFFFFF"} onChange={(v) => setL({ stroke_color: v })} />}
                </Group>
              )}
              {layer.type === "line" && (
                <Group title="Line">
                  <ColorField label="Colour" value={layer.color} alpha onChange={(v) => setL({ color: v })} />
                  <Slider label="Thickness" value={layer.width || 6} min={1} max={60} reset={6} unit="px" onChange={(v) => setL({ width: v })} />
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="End X"><Input type="number" value={layer.x2} onChange={(e) => setL({ x2: Number(e.target.value) })} /></Field>
                    <Field label="End Y"><Input type="number" value={layer.y2} onChange={(e) => setL({ y2: Number(e.target.value) })} /></Field>
                  </div>
                </Group>
              )}
              {layer.type === "gradient" && (
                <Group title="Gradient">
                  <ColorField label="Colour" value={layer.color} alpha onChange={(v) => setL({ color: v })} />
                  <Toggle label="Second colour (otherwise fades to clear)" on={!!layer.color2} onChange={(v) => setL({ color2: v ? "#1688FF" : "" })} />
                  {layer.color2 && <ColorField label="Second colour" value={layer.color2} alpha onChange={(v) => setL({ color2: v })} />}
                  <Field label="Direction">
                    <Select value={layer.direction || "down"} onChange={(e) => setL({ direction: e.target.value })}>
                      <option value="down">Top → bottom</option><option value="up">Bottom → top</option><option value="right">Left → right</option><option value="left">Right → left</option>
                    </Select>
                  </Field>
                  <Slider label="Starts at" value={Math.round((layer.from ?? 0.4) * 100)} min={0} max={95} unit="%" reset={40} onChange={(v) => setL({ from: v / 100 })} />
                </Group>
              )}
              {layer.type === "image" && (
                <>
                  <Group title="Picture">
                    <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-ink-600 px-3 py-2 text-xs text-ink-300 hover:border-brand-500">
                      <ImagePlus className="h-4 w-4" /> Replace picture
                      <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { const fl = e.target.files?.[0]; e.target.value = ""; if (fl && sel != null) addPicture(fl, sel); }} />
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Width"><Input type="number" value={layer.w ?? W} onChange={(e) => setL({ w: Number(e.target.value) })} /></Field>
                      <Field label="Height"><Input type="number" value={layer.h ?? H} onChange={(e) => setL({ h: Number(e.target.value) })} /></Field>
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {[["cover", "Fill box"], ["contain", "Fit inside"]].map(([k, n]) => <Button key={k} size="sm" variant={(layer.fit || "cover") === k ? "primary" : "secondary"} onClick={() => setL({ fit: k })}>{n}</Button>)}
                    </div>
                    <Button size="sm" variant="secondary" className="w-full" onClick={() => setL({ x: 0, y: 0, w: W, h: H, fit: "cover" })}>Make it the full background</Button>
                    <Slider label="Rounded corners" value={layer.radius || 0} min={0} max={400} reset={0} unit="px" onChange={(v) => setL({ radius: v })} />
                    <Toggle label="Circle crop" on={layer.shape === "circle"} onChange={(v) => setL({ shape: v ? "circle" : null })} />
                    <Toggle label="Flip horizontally" on={!!layer.flip} onChange={(v) => setL({ flip: v })} />
                  </Group>
                  <Group title="Skin & portrait">
                    <Slider label="Soft skin" value={f.soft_skin || 0} min={0} max={100} onChange={(v) => setF({ soft_skin: v })} />
                    <Slider label="Skin retouch (spots & blemishes)" value={f.retouch || 0} min={0} max={100} onChange={(v) => setF({ retouch: v })} />
                    <div className="grid grid-cols-3 gap-1">
                      {[["Natural", 25, 30], ["Smooth", 50, 55], ["Glamour", 80, 80]].map(([n, soft, ret]) => (
                        <Button key={n as string} size="sm" variant="secondary" onClick={() => setF({ soft_skin: soft, retouch: ret })}>{n}</Button>
                      ))}
                    </div>
                    <p className="text-[10px] text-ink-400">Works on skin tones only; eyes, brows, lips and hair stay sharp. Strong settings on big pictures take a moment to update.</p>
                  </Group>
                  <Group title="Picture effects">
                    <Slider label="Brightness" value={f.brightness || 0} min={-100} max={100} onChange={(v) => setF({ brightness: v })} />
                    <Slider label="Contrast" value={f.contrast || 0} min={-100} max={100} onChange={(v) => setF({ contrast: v })} />
                    <Slider label="Saturation" value={f.saturation || 0} min={-100} max={100} onChange={(v) => setF({ saturation: v })} />
                    <Slider label="Sharpness" value={f.sharpness || 0} min={-100} max={200} onChange={(v) => setF({ sharpness: v })} />
                    <Slider label="Blur" value={f.blur || 0} min={0} max={40} unit="px" onChange={(v) => setF({ blur: v })} />
                    <div className="flex flex-wrap gap-3">
                      <Toggle label="Black & white" on={!!f.grayscale} onChange={(v) => setF({ grayscale: v })} />
                      <Toggle label="Sepia" on={!!f.sepia} onChange={(v) => setF({ sepia: v })} />
                      <Toggle label="Invert" on={!!f.invert} onChange={(v) => setF({ invert: v })} />
                    </div>
                  </Group>
                </>
              )}
              <Group title="Position">
                {layer.type !== "gradient" && (
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="X"><Input type="number" value={layer.x || 0} onChange={(e) => setL({ x: Number(e.target.value) })} /></Field>
                    <Field label="Y"><Input type="number" value={layer.y || 0} onChange={(e) => setL({ y: Number(e.target.value) })} /></Field>
                  </div>
                )}
                {layer.type !== "gradient" && box && (
                  <div className="grid grid-cols-3 gap-1">
                    <Button size="sm" variant="secondary" onClick={() => setL({ x: Math.round((W - box[2]) / 2) })}>Centre ↔</Button>
                    <Button size="sm" variant="secondary" onClick={() => setL({ y: Math.round((H - box[3]) / 2) })}>Centre ↕</Button>
                    <Button size="sm" variant="secondary" onClick={() => setL({ x: Math.round((W - box[2]) / 2), y: Math.round((H - box[3]) / 2) })}>Middle</Button>
                  </div>
                )}
                <Slider label="Rotation" value={layer.rotation || 0} min={-180} max={180} unit="°" onChange={(v) => setL({ rotation: v })} />
                <Slider label="Opacity" value={Math.round((layer.opacity ?? 1) * 100)} min={0} max={100} unit="%" reset={100} onChange={(v) => setL({ opacity: v / 100 })} />
              </Group>
              {layer.type !== "gradient" && (
                <Group title="Shadow & glow">
                  <Toggle label="Drop shadow" on={!!layer.shadow?.on} onChange={(v) => setL({ shadow: v ? { on: true, color: "#000000B3", blur: 12, x: 6, y: 8 } : null })} />
                  {layer.shadow?.on && <>
                    <ColorField label="Shadow colour" value={layer.shadow.color} alpha onChange={(v) => setL({ shadow: { ...layer.shadow, color: v } })} />
                    <Slider label="Softness" value={layer.shadow.blur ?? 12} min={0} max={60} reset={12} onChange={(v) => setL({ shadow: { ...layer.shadow, blur: v } })} />
                    <Slider label="Offset X" value={layer.shadow.x ?? 6} min={-60} max={60} reset={6} onChange={(v) => setL({ shadow: { ...layer.shadow, x: v } })} />
                    <Slider label="Offset Y" value={layer.shadow.y ?? 8} min={-60} max={60} reset={8} onChange={(v) => setL({ shadow: { ...layer.shadow, y: v } })} />
                  </>}
                  <Toggle label="Glow" on={!!layer.glow?.on} onChange={(v) => setL({ glow: v ? { on: true, color: "#22D3EE", blur: 16 } : null })} />
                  {layer.glow?.on && <>
                    <ColorField label="Glow colour" value={layer.glow.color} onChange={(v) => setL({ glow: { ...layer.glow, color: v } })} />
                    <Slider label="Glow size" value={layer.glow.blur ?? 16} min={2} max={60} reset={16} onChange={(v) => setL({ glow: { ...layer.glow, blur: v } })} />
                  </>}
                </Group>
              )}
              <div className="flex gap-2 p-3">
                <Button size="sm" variant="secondary" onClick={() => sel != null && duplicateLayer(sel)}><Copy className="h-3.5 w-3.5" /> Duplicate</Button>
                <Button size="sm" variant="ghost" onClick={() => sel != null && removeLayer(sel)}><Trash2 className="h-3.5 w-3.5 text-red-300" /> Delete layer</Button>
              </div>
            </>
          ) : (
            <>
              <div className="border-b border-ink-700 px-3 py-2 text-xs font-semibold">Design settings</div>
              <Group title="Canvas">
                <ColorField label="Background colour" value={spec.background || "#0B0F17"} onChange={(v) => setSpec({ ...spec, background: v })} />
              </Group>
              <Group title="Looks">
                <div className="grid grid-cols-2 gap-1.5">
                  {LOOKS.map(([n, look]) => (
                    <Button key={n} size="sm" variant="secondary" onClick={() => setSpec({ ...spec, effects: { ...look, border_width: fx.border_width, border_color: fx.border_color } })}>{n}</Button>
                  ))}
                </div>
              </Group>
              <Group title="Effects">
                <Slider label="Brightness" value={fx.brightness || 0} min={-100} max={100} onChange={(v) => setFx({ brightness: v })} />
                <Slider label="Contrast" value={fx.contrast || 0} min={-100} max={100} onChange={(v) => setFx({ contrast: v })} />
                <Slider label="Saturation" value={fx.saturation || 0} min={-100} max={100} onChange={(v) => setFx({ saturation: v })} />
                <Slider label="Vignette" value={fx.vignette || 0} min={0} max={100} onChange={(v) => setFx({ vignette: v })} />
                <Slider label="Film grain" value={fx.grain || 0} min={0} max={100} onChange={(v) => setFx({ grain: v })} />
                <ColorField label="Colour tint" value={fx.tint || "#F97316"} onChange={(v) => setFx({ tint: v })} />
                <Slider label="Tint strength" value={fx.tint_strength || 0} min={0} max={60} onChange={(v) => setFx({ tint_strength: v })} />
              </Group>
              <Group title="Frame">
                <Slider label="Border" value={fx.border_width || 0} min={0} max={80} unit="px" onChange={(v) => setFx({ border_width: v })} />
                {(fx.border_width || 0) > 0 && <ColorField label="Border colour" value={fx.border_color || "#FFFFFF"} onChange={(v) => setFx({ border_color: v })} />}
              </Group>
              <p className="p-3 text-[11px] text-ink-400">Pick a layer on the left or click it in the picture to change it.</p>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
