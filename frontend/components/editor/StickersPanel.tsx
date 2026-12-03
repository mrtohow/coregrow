"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { uploadFile } from "@/lib/upload";
import { BADGES, DEFAULT_SHAPE_STYLE, drawSticker, EMOJI, SHAPES, ShapeStyle, StickerSpec, stickerFile, stickerFileName } from "@/lib/stickers";

function Thumb({ spec, size = 40 }: { spec: StickerSpec; size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(spec);
  useEffect(() => { if (ref.current) drawSticker(ref.current, spec); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return <canvas ref={ref} style={{ height: size, width: spec.type === "badge" ? "100%" : size, objectFit: "contain" }} />;
}

/** Stickers, shapes and emoji: click one to add it at the playhead on a graphics track (3s, 30% size). */
export function StickersPanel({ projectId, media, onPlace, onToast }: {
  projectId: string; media: any[]; onPlace: (m: any) => void; onToast: (s: string) => void;
}) {
  const [style, setStyle] = useState<ShapeStyle>(DEFAULT_SHAPE_STYLE);
  const [busy, setBusy] = useState<string | null>(null);
  const [q, setQ] = useState("");

  async function add(spec: StickerSpec) {
    const name = stickerFileName(spec);
    if (busy) return;
    const have = media.find((m) => m.filename === name && m.status === "ready");
    if (have) { onPlace(have); return; }
    setBusy(name);
    try {
      let m = await uploadFile(await stickerFile(spec), projectId, () => {});
      for (let i = 0; i < 60 && m?.status !== "ready"; i++) {
        if (m?.status === "error" || m?.status === "failed") throw new Error(m.error || "The sticker could not be prepared");
        await new Promise((r) => setTimeout(r, 500));
        m = await api(`/media/${m.id}`);
      }
      if (m?.status !== "ready") throw new Error("The sticker is taking too long to prepare. Try again in a moment.");
      onPlace(m);
    } catch (e: any) {
      onToast(e?.message || "Could not add the sticker");
    } finally {
      setBusy(null);
    }
  }

  const Btn = ({ spec, title, wide }: { spec: StickerSpec; title: string; wide?: boolean }) => (
    <button title={title} disabled={!!busy} onClick={() => add(spec)}
      className={`flex items-center justify-center rounded border border-ink-700 bg-ink-800 p-1 hover:border-brand-400 disabled:opacity-50 ${wide ? "col-span-2" : ""} ${busy === stickerFileName(spec) ? "animate-pulse" : ""}`}>
      <Thumb spec={spec} size={wide ? 30 : 36} />
    </button>
  );

  return (
    <div className="space-y-4 p-3 text-xs">
      <p className="text-[11px] text-ink-400">Click to add at the playhead on a graphics track. Then move, size, rotate, animate with keyframes or add a transition in Effect Controls.</p>

      <div>
        <h4 className="mb-1.5 font-semibold text-ink-100">Call-to-action stickers</h4>
        <div className="grid grid-cols-2 gap-1.5">
          {BADGES.map((b) => <Btn key={b.kind} spec={{ type: "badge", kind: b.kind }} title={b.text} wide={b.text.length > 10} />)}
        </div>
      </div>

      <div>
        <h4 className="mb-1.5 font-semibold text-ink-100">Shapes</h4>
        <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-300">
          <label className="flex items-center gap-1">Colour <input type="color" value={style.fill} onChange={(e) => setStyle({ ...style, fill: e.target.value.toUpperCase() })} /></label>
          <label className="flex items-center gap-1">Outline <input type="color" value={style.stroke} onChange={(e) => setStyle({ ...style, stroke: e.target.value.toUpperCase() })} /></label>
          <select className="rounded bg-ink-800 px-1" value={style.strokeWidth} onChange={(e) => setStyle({ ...style, strokeWidth: Number(e.target.value) })} aria-label="Outline width">
            {[0, 6, 12, 24].map((w) => <option key={w} value={w}>{w ? `${w}px outline` : "No outline"}</option>)}
          </select>
          <label className="flex items-center gap-1"><input type="checkbox" checked={style.filled} onChange={(e) => setStyle({ ...style, filled: e.target.checked })} /> Filled</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={style.shadow} onChange={(e) => setStyle({ ...style, shadow: e.target.checked })} /> Shadow</label>
        </div>
        <div className="grid grid-cols-5 gap-1.5">
          {SHAPES.map((s) => <Btn key={s.kind} spec={{ type: "shape", kind: s.kind, style }} title={s.name} />)}
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <h4 className="font-semibold text-ink-100">Emoji</h4>
          <input className="w-28 rounded bg-ink-800 px-1.5 py-0.5 text-[11px]" placeholder="Paste any emoji" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && q.trim()) add({ type: "emoji", char: Array.from(q.trim()).slice(0, 8).join("") }); }} />
        </div>
        {EMOJI.map((g) => (
          <div key={g.group} className="mb-2">
            <div className="mb-1 text-[10px] uppercase tracking-wide text-ink-400">{g.group}</div>
            <div className="grid grid-cols-8 gap-0.5">
              {g.items.map((ch) => (
                <button key={ch} title={`Add ${ch}`} disabled={!!busy} onClick={() => add({ type: "emoji", char: ch })}
                  className={`rounded p-0.5 text-xl leading-none hover:bg-ink-700 disabled:opacity-50 ${busy === stickerFileName({ type: "emoji", char: ch }) ? "animate-pulse" : ""}`}>{ch}</button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
