"use client";
import { Loader2, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { bedTracks, dialogueMedia, timelineWords, Transcript, TWord } from "@/lib/aiedit";
import { makeTranscript } from "@/lib/aiedit-api";
import { cutRanges, Doc } from "@/lib/cgproj";
import { Button, Select } from "../ui";
import { LANGUAGES } from "./AIEditPanel";

const PAUSE = 0.6;  // gaps longer than this show as a pause chip

/** Edit by text: the timeline's speech as words. Click a word to jump there; select words (drag, or click then
 *  ⇧-click) and press Delete to cut them out of the video. */
export function TranscriptPanel({ doc, media, playhead, transcripts, onTranscript, onChange, onSeek, onToast }: {
  doc: Doc; media: Record<string, any>; playhead: number; transcripts: Record<string, Transcript | undefined>;
  onTranscript: (mediaId: string, t: Transcript) => void; onChange: (d: Doc) => void; onSeek: (t: number) => void; onToast: (s: string) => void;
}) {
  const words = useMemo(() => timelineWords(doc, transcripts), [doc, transcripts]);
  const [sel, setSel] = useState<[number, number] | null>(null);  // word index range (inclusive)
  const [anchor, setAnchor] = useState<number | null>(null);
  const dragging = useRef(false);
  const [q, setQ] = useState("");
  const [lang, setLang] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const ids = dialogueMedia(doc).filter((id) => media[id] && (media[id].kind === "audio" || media[id].audio?.codec));
  const missing = ids.filter((id) => !transcripts[id]);
  const current = words.findIndex((w) => playhead >= w.s && playhead < (words[w.i + 1]?.s ?? w.e));
  const lo = sel ? Math.min(sel[0], sel[1]) : -1, hi = sel ? Math.max(sel[0], sel[1]) : -1;
  const matches = q.trim() ? words.filter((w) => w.w.toLowerCase().includes(q.trim().toLowerCase())).map((w) => w.i) : [];

  // keep the spoken word in view while playing
  useEffect(() => {
    if (current < 0 || dragging.current) return;
    box.current?.querySelector<HTMLElement>(`[data-w="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  /** The time span to cut for words lo..hi: from the first word to the next word (the pause after goes too, up to 1s). */
  function span(a: number, b: number): [number, number] {
    const first = words[a], last = words[b], next = words[b + 1], prev = words[a - 1];
    const s = prev && first.s - prev.e > 1 ? first.s - 0.1 : first.s;
    const e = next ? (next.s - last.e > 1 ? last.e + 0.15 : next.s) : last.e + 0.1;
    return [Math.max(0, s), e];
  }
  function del() {
    if (lo < 0) return;
    const n = hi - lo + 1;
    onChange(cutRanges(doc, [span(lo, hi)], bedTracks(doc)));
    onToast(`Cut ${n} word${n === 1 ? "" : "s"} from the video. ⌘Z to undo`);
    setSel(null); setAnchor(null);
  }
  function delPause(w: TWord) {
    const next = words[w.i + 1];
    if (!next) return;
    onChange(cutRanges(doc, [[w.e + 0.15, next.s - 0.15]], bedTracks(doc)));
    onToast(`Pause shortened by ${(next.s - w.e - 0.3).toFixed(1)}s`);
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (lo < 0 || !(e.key === "Delete" || e.key === "Backspace")) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      e.preventDefault(); e.stopImmediatePropagation(); del();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  async function transcribe() {
    setBusy(true); setErr(null);
    try { for (const id of missing) onTranscript(id, await makeTranscript(id, lang || null)); }
    catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  }

  if (!ids.length) return <p className="p-3 text-xs text-ink-400">Add clips with speech to the timeline, then transcribe them here to edit the video by editing its words.</p>;

  return (
    <div className="flex h-full flex-col text-xs">
      <div className="space-y-2 border-b border-ink-700 p-2.5">
        {missing.length > 0 && (
          <div className="space-y-1.5 rounded border border-brand-500/40 bg-brand-500/10 p-2">
            <p className="text-[11px] text-ink-200">{missing.length} file{missing.length === 1 ? " isn't" : "s aren't"} transcribed yet.</p>
            <div className="flex gap-1">
              <Select value={lang} onChange={(e) => setLang(e.target.value)} className="h-7 py-0 text-[11px]" aria-label="Language">{LANGUAGES.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</Select>
              <Button size="sm" onClick={transcribe} disabled={busy}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Transcribe</Button>
            </div>
          </div>
        )}
        {err && <p className="text-[11px] text-red-300">{err}</p>}
        <div className="flex items-center gap-1 rounded bg-ink-800 px-2">
          <Search className="h-3.5 w-3.5 text-ink-400" />
          <input className="h-7 flex-1 bg-transparent text-xs outline-none" placeholder="Find a word" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && matches.length) { const nxt = matches.find((i) => words[i].s > playhead + 0.01) ?? matches[0]; onSeek(words[nxt].s); setSel([nxt, nxt]); } }} />
          {q && <span className="text-[10px] text-ink-400">{matches.length}</span>}
        </div>
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] text-ink-400">{sel ? `${hi - lo + 1} word${hi === lo ? "" : "s"} selected` : "Click a word to jump · drag to select"}</span>
          <Button size="sm" variant="secondary" disabled={!sel} onClick={del} title="Cut the selected words out of the video (Delete)"><Trash2 className="h-3.5 w-3.5" /> Delete</Button>
        </div>
      </div>
      <div ref={box} className="min-h-0 flex-1 select-none overflow-y-auto p-3 text-[13px] leading-7 text-ink-200"
        onPointerUp={() => { dragging.current = false; }} onPointerLeave={() => { dragging.current = false; }}>
        {!words.length && !missing.length && <p className="text-ink-400">No speech found on the timeline.</p>}
        {words.map((w) => {
          const next = words[w.i + 1];
          const gap = next ? next.s - w.e : 0;
          const inSel = w.i >= lo && w.i <= hi;
          return (
            <span key={w.i}>
              <span data-w={w.i}
                className={`cursor-pointer rounded px-0.5 ${inSel ? "bg-brand-500/40 text-white" : w.i === current ? "bg-amber-400/30 text-white" : "hover:bg-ink-700"}
                  ${w.filler ? "text-amber-300 underline decoration-dotted underline-offset-4" : ""} ${matches.includes(w.i) && !inSel ? "outline outline-1 outline-brand-300" : ""}`}
                title={`${w.s.toFixed(2)}s${w.filler ? " · filler word" : ""}`}
                onPointerDown={(e) => {
                  if (e.shiftKey && anchor !== null) { setSel([anchor, w.i]); return; }
                  dragging.current = true; setAnchor(w.i); setSel([w.i, w.i]); onSeek(w.s);
                }}
                onPointerEnter={() => { if (dragging.current && anchor !== null) setSel([anchor, w.i]); }}>{w.w}</span>
              {gap > PAUSE && (
                <button className="mx-1 rounded bg-ink-800 px-1 align-middle text-[10px] text-ink-400 hover:bg-red-500/20 hover:text-red-200"
                  title="A pause: click to shorten it to a short breath" onClick={() => delPause(w)}>⏸ {gap.toFixed(1)}s</button>
              )}{" "}
            </span>
          );
        })}
      </div>
    </div>
  );
}
