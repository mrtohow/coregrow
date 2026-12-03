"use client";
import { useState } from "react";
import { X } from "lucide-react";
import { api } from "@/lib/api";
import { Doc, findClip, synchronize, SyncMethod } from "@/lib/cgproj";
import { Button } from "../ui";

const METHODS: [SyncMethod, string, string][] = [
  ["audio", "Audio", "Matches the sound of each clip to the reference (camera mic and external recorder, several cameras)."],
  ["timecode", "Timecode", "Lines up the cameras' recorded timecode."],
  ["start", "Clip start", "Starts every clip where the reference starts."],
  ["end", "Clip end", "Ends every clip where the reference ends."],
];

/**
 * Synchronize (like Premiere Pro): pick a reference clip and how to line up the others.
 * `groups`: one clip id per linked picture/sound group in the selection. The result is one undo step.
 */
export function SyncDialog({ doc, media, groups, primary, onApply, onClose }: {
  doc: Doc; media: Record<string, any>; groups: string[]; primary: string | null;
  onApply: (d: Doc, message: string) => void; onClose: () => void;
}) {
  const [ref, setRef] = useState(primary && groups.includes(primary) ? primary : groups[0]);
  const [method, setMethod] = useState<SyncMethod>("audio");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = (id: string) => {
    const f = findClip(doc, id);
    const m = f?.clip.media_id ? media[f.clip.media_id] : null;
    return `${m?.filename || f?.clip.props?.text || "Clip"} · ${f?.track.name || ""}`;
  };

  async function run() {
    setBusy(true); setError(null);
    try {
      const refMedia = findClip(doc, ref)?.clip.media_id;
      const others = groups.filter((g) => g !== ref);
      const notes: string[] = [];
      let targets: { id: string; offset?: number | null }[] = others.map((id) => ({ id }));
      if (method === "audio" || method === "timecode") {
        if (!refMedia) throw new Error("The reference clip has no media file to synchronize by.");
        const ids = [...new Set(others.map((id) => findClip(doc, id)?.clip.media_id).filter((x): x is string => !!x && x !== refMedia))];
        const res = ids.length ? await api("/media/sync", { method: "POST", json: { reference: refMedia, others: ids, method } }) : { offsets: {} };
        const weak: string[] = [];
        targets = others.map((id) => {
          const mid = findClip(doc, id)?.clip.media_id;
          if (mid === refMedia) return { id, offset: 0 };
          const r = mid ? res.offsets[mid] : null;
          if (!r || r.error) { notes.push(`${label(id)}: ${r?.error ? `${media[mid!]?.filename || "this file"} ${r.error}` : "not a media clip"}`); return { id, offset: null }; }
          if (method === "audio" && r.confidence < 0.3) weak.push(label(id));
          return { id, offset: r.offset };
        });
        if (weak.length) notes.push(`low confidence for ${weak.join(", ")}: check by ear`);
        if (!targets.some((t) => t.offset != null)) throw new Error(notes.join(" · ") || "Nothing could be synchronized.");
      }
      const moved = targets.filter((t) => method === "start" || method === "end" || t.offset != null).length;
      onApply(synchronize(doc, ref, targets, method),
        `Synchronized ${moved} clip${moved === 1 ? "" : "s"} to ${label(ref)} by ${METHODS.find((m) => m[0] === method)![1].toLowerCase()}` +
        (notes.length ? ` · ${notes.join(" · ")}` : "") + " (⌘Z to undo)");
    } catch (e: any) {
      setError(e?.message || "Synchronize failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div role="dialog" aria-label="Synchronize" className="w-[440px] rounded-xl border border-ink-700 bg-ink-900 p-4 text-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">Synchronize {groups.length} clips</h2>
          <button aria-label="Close" onClick={onClose}><X className="h-4 w-4 text-ink-400" /></button>
        </div>
        <label className="mb-1 block text-xs text-ink-300">Reference clip (stays where it is)</label>
        <select aria-label="Reference clip" className="mb-3 w-full rounded-md border border-ink-700 bg-ink-800 px-2 py-1.5 text-xs" value={ref} onChange={(e) => setRef(e.target.value)}>
          {groups.map((id) => <option key={id} value={id}>{label(id)}</option>)}
        </select>
        <div className="mb-1 text-xs text-ink-300">Synchronize point</div>
        <div className="mb-3 space-y-1">
          {METHODS.map(([k, name, help]) => (
            <label key={k} className={`flex cursor-pointer gap-2 rounded-md border px-2 py-1.5 ${method === k ? "border-brand-500 bg-brand-500/10" : "border-ink-700"}`}>
              <input type="radio" name="sync-method" checked={method === k} onChange={() => setMethod(k)} />
              <span><span className="font-medium">{name}</span><span className="block text-[11px] text-ink-400">{help}</span></span>
            </label>
          ))}
        </div>
        {error && <p className="mb-2 text-xs text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={run} disabled={busy}>{busy ? (method === "audio" ? "Listening…" : "Synchronizing…") : "Synchronize"}</Button>
        </div>
      </div>
    </div>
  );
}
