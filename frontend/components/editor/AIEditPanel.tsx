"use client";
import { AudioWaveform, Captions, Crop, Loader2, Music2, Scissors, Sparkles, Wand2 } from "lucide-react";
import { ReactNode, useState } from "react";
import { api } from "@/lib/api";
import { bedTracks, captionsFromWords, clipBeats, cutToBeats, dialogueMedia, fillerRanges, pauseRanges, plain, reframeKeyframes, timelineWords, Transcript } from "@/lib/aiedit";
import { getBeats, getSilences, getSubjectTrack, makeTranscript } from "@/lib/aiedit-api";
import { addMarker, CaptionPreset, cutRanges, DEFAULT_CAPTION_STYLE, Doc, end, setOrientation } from "@/lib/cgproj";
import { Button, Select } from "../ui";

export const LANGUAGES: [string, string][] = [["", "Detect automatically"], ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"],
  ["it", "Italian"], ["pt", "Portuguese"], ["nl", "Dutch"], ["ar", "Arabic"], ["so", "Somali"], ["tr", "Turkish"], ["hi", "Hindi"], ["ur", "Urdu"],
  ["pl", "Polish"], ["ru", "Russian"], ["zh", "Chinese"], ["ja", "Japanese"], ["ko", "Korean"]];

export const CAPTION_PRESETS: { id: CaptionPreset; name: string; hint: string; words: number; upper: boolean; size: number; position: "bottom" | "center" }[] = [
  { id: "highlight", name: "Highlight", hint: "The word being said lights up (TikTok / Reels style)", words: 3, upper: true, size: 72, position: "center" },
  { id: "word", name: "One word", hint: "One big word at a time, popping in", words: 1, upper: true, size: 96, position: "center" },
  { id: "karaoke", name: "Karaoke", hint: "Words fill with colour as they are spoken", words: 5, upper: false, size: 60, position: "bottom" },
  { id: "box", name: "Boxed", hint: "On a dark band, current word highlighted", words: 4, upper: false, size: 56, position: "bottom" },
  { id: "classic", name: "Classic", hint: "Plain subtitles at the bottom", words: 7, upper: false, size: 52, position: "bottom" },
];

function Card({ icon: Icon, title, children, note }: { icon: typeof Wand2; title: string; children: ReactNode; note?: string }) {
  return (
    <section className="rounded-lg border border-ink-700 bg-ink-850/60 p-2.5">
      <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-ink-50"><Icon className="h-3.5 w-3.5 text-brand-300" /> {title}</h4>
      {note && <p className="mb-2 text-[10px] leading-snug text-ink-400">{note}</p>}
      <div className="space-y-2">{children}</div>
    </section>
  );
}

type Props = {
  doc: Doc; media: Record<string, any>; playhead: number; transcripts: Record<string, Transcript | undefined>;
  onTranscript: (mediaId: string, t: Transcript) => void; onChange: (d: Doc) => void; onToast: (s: string) => void;
  timelineId: string | null; dirty: boolean; onSave: () => Promise<any>; onOpenTimeline: (id: string) => Promise<void>;
  /** the older auto-edit / feedback tools */
  legacy?: ReactNode;
};

export function AIEditPanel({ doc, media, transcripts, onTranscript, onChange, onToast, timelineId, dirty, onSave, onOpenTimeline, legacy }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lang, setLang] = useState("");
  const [pause, setPause] = useState({ db: -35, min: 0.5, keep: 0.15 });
  const [found, setFound] = useState<[number, number][] | null>(null);
  const [capPreset, setCapPreset] = useState<CaptionPreset>("highlight");
  const [hl, setHl] = useState({ count: 3, max: 60, vertical: true, captions: true });
  const [hlResult, setHlResult] = useState<any[] | null>(null);
  const [music, setMusic] = useState<string>("");
  const [every, setEvery] = useState(2);

  const ids = dialogueMedia(doc).filter((id) => media[id] && (media[id].kind === "audio" || media[id].audio?.codec));
  const missing = ids.filter((id) => !transcripts[id]);
  const words = timelineWords(doc, transcripts);
  const fillers = fillerRanges(words);
  const keep = bedTracks(doc);
  const audioClips = doc.tracks.filter((t) => t.kind === "audio").flatMap((t) => t.clips.map((c) => ({ c, t })));
  const musicClip = audioClips.find((x) => x.c.id === music) || audioClips.find((x) => x.t.role === "music") || null;
  const videoTrack = doc.tracks.find((t) => t.kind === "video" && t.clips.length);

  async function run(name: string, fn: () => Promise<void>) {
    setBusy(name); setErr(null);
    try { await fn(); } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(null); }
  }
  const transcribeAll = () => run("transcribe", async () => {
    for (const id of missing) onTranscript(id, await makeTranscript(id, lang || null));
    onToast(`Transcribed ${missing.length} file${missing.length === 1 ? "" : "s"}`);
  });
  const sum = (r: [number, number][]) => r.reduce((s, [a, b]) => s + b - a, 0);
  const B = ({ id, children, ...p }: any) => (
    <Button size="sm" className="w-full" disabled={!!busy || p.disabled} onClick={p.onClick} variant={p.variant || "secondary"}>
      {busy === id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{children}
    </Button>
  );

  return (
    <div className="space-y-2.5 p-3 text-xs">
      {/* transcript status */}
      <Card icon={AudioWaveform} title="Speech" note="Transcribing lets the AI work with words: filler removal, word captions, editing by text and finding the best moments. Each file is transcribed once.">
        {!ids.length ? <p className="text-[11px] text-ink-400">Add clips with speech to the timeline first.</p> : missing.length ? (
          <>
            <label className="block text-[11px] text-ink-300">Language
              <Select value={lang} onChange={(e) => setLang(e.target.value)} className="mt-0.5 h-7 py-0 text-xs">{LANGUAGES.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</Select>
            </label>
            <B id="transcribe" variant="primary" onClick={transcribeAll}>Transcribe {missing.length} file{missing.length === 1 ? "" : "s"}</B>
          </>
        ) : <p className="text-[11px] text-emerald-300">✓ {words.length} words transcribed · {words.filter((w) => w.filler).length} filler words</p>}
      </Card>

      <Card icon={Scissors} title="Remove pauses" note="Cuts the quiet gaps out of speech on every track at once, so picture and sound stay in sync. Music tracks are left alone. Works without AI.">
        <div className="grid grid-cols-3 gap-1 text-[10px] text-ink-300">
          <label>Room<Select value={pause.db} onChange={(e) => { setPause({ ...pause, db: Number(e.target.value) }); setFound(null); }} className="h-7 py-0 text-[11px]">
            <option value={-45}>Very quiet</option><option value={-35}>Normal</option><option value={-28}>Noisy</option></Select></label>
          <label>Pauses over<Select value={pause.min} onChange={(e) => { setPause({ ...pause, min: Number(e.target.value) }); setFound(null); }} className="h-7 py-0 text-[11px]">
            {[0.3, 0.5, 0.75, 1, 1.5, 2].map((v) => <option key={v} value={v}>{v}s</option>)}</Select></label>
          <label>Keep<Select value={pause.keep} onChange={(e) => { setPause({ ...pause, keep: Number(e.target.value) }); setFound(null); }} className="h-7 py-0 text-[11px]">
            {[0.05, 0.1, 0.15, 0.25, 0.4].map((v) => <option key={v} value={v}>{v}s air</option>)}</Select></label>
        </div>
        {found === null ? (
          <B id="pauses" disabled={!ids.length} onClick={() => run("pauses", async () => {
            const sil: Record<string, [number, number][]> = {};
            for (const id of ids) sil[id] = await getSilences(id, pause.db, pause.min);
            setFound(pauseRanges(doc, sil, pause.keep, Math.max(0.1, pause.min - 2 * pause.keep)));
          })}>Find pauses</B>
        ) : found.length ? (
          <B id="cut-pauses" variant="primary" onClick={() => { onChange(cutRanges(doc, found, keep)); onToast(`Removed ${found.length} pauses (${sum(found).toFixed(1)}s). ⌘Z to undo`); setFound(null); }}>
            Remove {found.length} pauses · saves {sum(found).toFixed(1)}s
          </B>
        ) : <p className="text-[11px] text-ink-400">No pauses that long. Try a shorter length or a noisier room setting.</p>}
      </Card>

      <Card icon={Sparkles} title="Remove filler words" note="Cuts “um”, “uh”, “er”, “hmm” and the like. Check the Transcript panel to see each one before removing.">
        <B id="fillers" variant={fillers.length ? "primary" : "secondary"} disabled={!fillers.length}
          onClick={() => { onChange(cutRanges(doc, fillers, keep)); onToast(`Removed ${fillers.length} filler words. ⌘Z to undo`); }}>
          {missing.length ? "Transcribe first" : fillers.length ? `Remove ${fillers.length} filler words · ${sum(fillers).toFixed(1)}s` : "No filler words found"}
        </B>
      </Card>

      <Card icon={Captions} title="Auto captions" note="Captions from the transcript, timed to each word. Change the look any time in the Captions panel.">
        <div className="grid grid-cols-5 gap-1">
          {CAPTION_PRESETS.map((p) => (
            <button key={p.id} title={p.hint} onClick={() => setCapPreset(p.id)}
              className={`rounded border px-1 py-1.5 text-[10px] ${capPreset === p.id ? "border-brand-400 bg-brand-500/15 text-ink-50" : "border-ink-700 text-ink-300 hover:border-ink-500"}`}>{p.name}</button>
          ))}
        </div>
        <B id="captions" variant="primary" disabled={!words.length} onClick={() => {
          const p = CAPTION_PRESETS.find((x) => x.id === capPreset)!;
          const caps = captionsFromWords(words, p.words);
          onChange({ ...doc, captions: caps, caption_style: { ...DEFAULT_CAPTION_STYLE, ...(doc.caption_style || {}), preset: p.id, uppercase: p.upper, size: p.size, position: p.position },
            export: { ...doc.export, burn_captions: true } });
          onToast(`${caps.length} captions added and set to be burned into the export`);
        }}>{words.length ? `Create captions${doc.captions.length ? " (replaces the current ones)" : ""}` : "Transcribe first"}</B>
      </Card>

      <Card icon={Wand2} title="Best moments → Shorts" note="The AI reads the transcript, picks the strongest self-contained moments and makes each one its own timeline, ready for Shorts, Reels and TikTok.">
        <div className="grid grid-cols-2 gap-1 text-[10px] text-ink-300">
          <label>How many<Select value={hl.count} onChange={(e) => setHl({ ...hl, count: Number(e.target.value) })} className="h-7 py-0 text-[11px]">
            {[1, 2, 3, 5, 8].map((v) => <option key={v} value={v}>{v}</option>)}</Select></label>
          <label>Up to<Select value={hl.max} onChange={(e) => setHl({ ...hl, max: Number(e.target.value) })} className="h-7 py-0 text-[11px]">
            {[30, 45, 60, 90, 180].map((v) => <option key={v} value={v}>{v}s</option>)}</Select></label>
        </div>
        <label className="flex items-center gap-1.5 text-[11px]"><input type="checkbox" checked={hl.vertical} onChange={(e) => setHl({ ...hl, vertical: e.target.checked })} /> Vertical 9:16</label>
        <label className="flex items-center gap-1.5 text-[11px]"><input type="checkbox" checked={hl.captions} onChange={(e) => setHl({ ...hl, captions: e.target.checked })} /> Word-by-word captions</label>
        <B id="highlights" variant="primary" disabled={!timelineId || !ids.length} onClick={() => run("highlights", async () => {
          if (dirty) await onSave();
          const r = await api<{ highlights: any[] }>(`/timelines/${timelineId}/highlights`, { method: "POST",
            json: { count: hl.count, min_s: Math.min(15, hl.max / 2), max_s: hl.max, vertical: hl.vertical, captions: hl.captions, language: lang || null } });
          setHlResult(r.highlights);
        })}>{busy === "highlights" ? "Reading the video…" : "Find the best moments"}</B>
        {hlResult && (
          <ul className="space-y-1.5">
            {hlResult.map((h) => (
              <li key={h.timeline_id} className="rounded border border-ink-700 p-1.5">
                <div className="flex items-start justify-between gap-1">
                  <span className="font-medium text-ink-50">{h.title}</span>
                  <span className="shrink-0 rounded bg-brand-500/20 px-1 text-[10px] text-brand-200">{h.score}/10 · {(h.end - h.start).toFixed(0)}s</span>
                </div>
                <p className="mt-0.5 text-[10px] italic text-ink-300">“{h.hook}”</p>
                <button className="mt-1 text-[11px] text-brand-300 hover:underline" onClick={() => onOpenTimeline(h.timeline_id)}>Open this timeline →</button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card icon={Music2} title="Beat sync" note="Finds the beat in your music. Add markers on every beat, or re-time the clips on your main video track so each cut lands on a beat. Works without AI.">
        {!audioClips.length ? <p className="text-[11px] text-ink-400">Add a music track first.</p> : (
          <>
            <Select value={musicClip?.c.id || ""} onChange={(e) => setMusic(e.target.value)} className="h-7 py-0 text-[11px]" aria-label="Music clip">
              {audioClips.map(({ c, t }) => <option key={c.id} value={c.id}>{t.name}: {media[c.media_id || ""]?.filename || "clip"} at {c.start.toFixed(1)}s</option>)}
            </Select>
            <div className="grid grid-cols-2 gap-1">
              <B id="beat-markers" onClick={() => run("beat-markers", async () => {
                const c = musicClip!.c;
                const b = clipBeats(c, (await getBeats(c.media_id!)).beats);
                if (!b.length) throw new Error("No steady beat found in this clip");
                let d = doc;
                for (const t of b) d = addMarker(d, t);
                onChange(d);
                onToast(`${b.length} beat markers added. Clips snap to them`);
              })}>Add beat markers</B>
              <div className="flex gap-1">
                <Select value={every} onChange={(e) => setEvery(Number(e.target.value))} className="h-8 !w-16 py-0 text-[11px]" aria-label="Cut every">
                  {[1, 2, 4, 8].map((v) => <option key={v} value={v}>{v} beat{v > 1 ? "s" : ""}</option>)}
                </Select>
                <B id="beat-cut" disabled={!videoTrack} onClick={() => run("beat-cut", async () => {
                  const c = musicClip!.c;
                  const res = await getBeats(c.media_id!);
                  const b = clipBeats(c, res.beats);
                  if (b.length < 2) throw new Error("No steady beat found in this clip");
                  const r = cutToBeats(doc, videoTrack!.id, b, every);
                  onChange(r.doc);
                  onToast(`${r.changed} clips cut to the beat${res.bpm ? ` (${res.bpm} BPM)` : ""}. ⌘Z to undo`);
                })}>Cut to beat</B>
              </div>
            </div>
          </>
        )}
      </Card>

      <Card icon={Crop} title="Auto reframe to vertical" note="Switches the sequence to 9:16 and moves each video clip so the person speaking stays in the frame. The AI looks at about one frame per second.">
        <B id="reframe" disabled={!videoTrack} onClick={() => run("reframe", async () => {
          let d = setOrientation(doc, "vertical");
          let n = 0;
          const clips = d.tracks.filter((t) => t.kind === "video" && !t.locked).flatMap((t) => t.clips).filter((c) => c.media_id && plain(c) && media[c.media_id]?.kind === "video");
          const points: Record<string, any> = {};
          for (const c of clips) {
            points[c.media_id!] ||= await getSubjectTrack(c.media_id!);
            const kf = reframeKeyframes(d, c, media[c.media_id!], points[c.media_id!]);
            if (!kf.length) continue;
            d = { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((x) => x.id !== c.id ? x : {
              ...x, props: { ...x.props, transform: { ...x.props.transform, x: kf[0].v }, keyframes: { ...x.props.keyframes, x: kf } } }) })) };
            n++;
          }
          onChange(d);
          onToast(`Vertical 9:16 · ${n} clip${n === 1 ? "" : "s"} follow the subject (Position X keyframes). ⌘Z to undo`);
        })}>{busy === "reframe" ? "Following the subject…" : "Reframe to 9:16"}</B>
      </Card>

      {err && <p className="rounded border border-red-500/40 bg-red-500/10 p-2 text-[11px] text-red-200">{err}</p>}
      {legacy && <div className="border-t border-ink-700 pt-2.5">{legacy}</div>}
      <p className="text-[10px] text-ink-500">Timeline length now: {Math.max(0, ...doc.tracks.flatMap((t) => t.clips.map(end))).toFixed(1)}s · every change can be undone with ⌘Z</p>
    </div>
  );
}
