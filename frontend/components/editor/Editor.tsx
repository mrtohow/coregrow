"use client";
import {
  ArrowLeft, BetweenHorizontalStart, Smile, Wand2, Subtitles, FileText, Clapperboard, FileDown, FolderOpen, Maximize2, Palette, Rocket, Captions, Keyboard, Layers, Link2, MousePointer2, SquareSplitHorizontal, Unlink, Clock, Copy, Download, FileUp, History, AudioWaveform, ChevronsRight, ArrowLeftRight, Columns2, Gauge, MoveHorizontal, Hand, Search, Magnet, Pause, Play, Plus, RectangleHorizontal, RectangleVertical, Redo2, Save, Scissors, Square, Sparkles, Trash2, Type, Undo2, Upload, X, ZoomIn, ZoomOut,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_URL, api, useApi } from "@/lib/api";
import { fileKey, filesFromDrop, hasFiles, useUploader } from "@/lib/upload";
import {
  addAdjustment, addMedia, addOverlay, addText, addTrack, AudioMode, end, autoSequence, ClipboardItem, copyClips, deleteClip, Doc, docDuration, dropMedia, dropMediaGroup, syncGroups, closeGap, gapAt,
  allClipIds, CaptionStyle, DEFAULT_CAPTION_STYLE, deleteClips, duplicateClip, fillEnlargement, findClip, linkCandidates, linkClips, linkedIds, splitAllAt, normalise, Orientation, orientationOf, pasteClips, setOrientation, setSequenceSize, splitClip, unlink, addMarker } from "@/lib/cgproj";
import { TaskView, useAgentRun } from "../TaskView";
import { Button, DeleteButton, ErrorBox, Input, Loading, Select, Textarea } from "../ui";
import { timecode } from "@/lib/format";
import { playclock } from "@/lib/playclock";
import { ColorPage } from "./ColorPage";
import { ExportPanel } from "./ExportPanel";
import { StickersPanel } from "./StickersPanel";
import { AIEditPanel, CAPTION_PRESETS } from "./AIEditPanel";
import { TranscriptPanel } from "./TranscriptPanel";
import { dialogueMedia, Transcript } from "@/lib/aiedit";
import { getTranscript } from "@/lib/aiedit-api";
import { EffectsPanel } from "./EffectsPanel";
import { Inspector } from "./Inspector";
import { MediaPanel } from "./MediaPanel";
import { LiveTimecode, Preview } from "./Preview";
import { Gap, Timeline, Tool } from "./Timeline";
import { SyncDialog } from "./SyncDialog";

const HISTORY = 200;
/** Compare documents ignoring the server version counter (undo can bring back an older one). */
const sig = (d: Doc | null) => (d ? JSON.stringify({ ...d, timeline: { ...d.timeline, version: 0 } }) : "");
const recoveryKey = (tid: string) => `cg-recovery:${tid}`;

export function Editor({ projectId }: { projectId: string }) {
  const project = useApi<any>(`/projects/${projectId}`);
  const mediaQ = useApi<any[]>(`/media?project_id=${projectId}`, { poll: (d) => (d?.some((m) => ["uploaded", "analysing"].includes(m.status)) ? 3000 : 20000) });
  // one upload queue for the whole project: drop files or folders on the media panel, preview or timeline
  const uploader = useUploader(projectId, mediaQ.reload);
  const [fileOver, setFileOver] = useState(false);
  const brand = useApi<any[]>("/brand");
  const perf = useApi<any>("/system/performance");
  const [timelineId, setTimelineId] = useState<string | null>(null);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [past, setPast] = useState<Doc[]>([]);
  const [future, setFuture] = useState<Doc[]>([]);
  const [saved, setSaved] = useState<Doc | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // several clips selected at once (box select, ⇧/⌘-click, ⌘A); `selected` is the one Effect Controls shows
  const [selection, setSelection] = useState<string[]>([]);
  // word transcripts per media file (made on demand in the AI edit / Transcript panels, cached on the server)
  const [transcripts, setTranscripts] = useState<Record<string, Transcript | undefined>>({});
  const [selectedTrack, setSelectedTrack] = useState<string | null>(null);
  const [playhead, setPlayhead] = useState(0);
  /** The exact time now: while playing, the editor's playhead lags the clock by up to a quarter second. */
  const liveNow = () => (playclock.isLive() ? playclock.get() : playhead);
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(40);
  // timeline size: track height (slider) and panel height (drag the bar above the tools); remembered on this computer
  const [rowScale, setRowScale] = useState(1);
  const [tlHeight, setTlHeight] = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const tlRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      const r = Number(localStorage.getItem("cg-track-scale")); if (r) setRowScale(r);
      const h = Number(localStorage.getItem("cg-timeline-height")); if (h) setTlHeight(h);
    } catch {}
  }, []);
  const saveScale = (v: number) => { setRowScale(v); try { localStorage.setItem("cg-track-scale", String(v)); } catch {} };
  function dragTimelineEdge(e: React.PointerEvent) {
    const grid = gridRef.current;
    if (!grid) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const box = grid.getBoundingClientRect();
    let last = tlHeight;
    const move = (ev: PointerEvent) => { last = Math.round(Math.min(box.height - 160, Math.max(140, box.bottom - ev.clientY))); setTlHeight(last); };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); try { if (last) localStorage.setItem("cg-timeline-height", String(last)); } catch {} };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  }
  const fitZoom = () => { if (doc && tlRef.current) setZoom(Math.min(400, Math.max(4, (tlRef.current.clientWidth - 176 - 24) / Math.max(1, docDuration(doc))))); };
  const [snapOn, setSnapOn] = useState(true);
  const [tool, setTool] = useState<Tool>("select");
  const [showKeys, setShowKeys] = useState(false);
  const [audioMode, setAudioModeState] = useState<AudioMode>("linked");
  const [clipboard, setClipboard] = useState<ClipboardItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<{ at: Date; auto: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [recovery, setRecovery] = useState<{ doc: Doc; at: number } | null>(null);
  const [importReport, setImportReport] = useState<any | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showSync, setShowSync] = useState(false);
  const [gap, setGap] = useState<Gap | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [panel, setPanel] = useState<PanelId>("media");
  const [page, setPage] = useState<Page>("edit");
  const goPage = (pg: Page) => { setPage(pg); setShowExport(false); try { localStorage.setItem("cg-editor-page", pg); } catch {} };
  useEffect(() => { const v = localStorage.getItem("cg-editor-page") as Page | null; if (v && PAGES.some(([p]) => p === v)) setPage(v); }, []);
  const agent = useAgentRun();
  const dragStart = useRef<Doc | null>(null);
  const versionRef = useRef(0);  // last version the server confirmed
  const savingRef = useRef(false);

  const media = useMemo(() => Object.fromEntries((mediaQ.data || []).map((m) => [m.id, m])), [mediaQ.data]);
  const luts = (brand.data || []).filter((b) => b.kind === "lut");
  const docSig = useMemo(() => sig(doc), [doc]);
  const savedSig = useMemo(() => sig(saved), [saved]);
  const dirty = !!doc && !!saved && docSig !== savedSig;
  const fpsNum = doc ? (() => { const [a, b] = doc.timeline.fps.split("/").map(Number); return b ? a / b : a; })() : 25;
  const autosaveSeconds: number = perf.data?.autosave_seconds ?? 15;

  useEffect(() => {
    const v = localStorage.getItem("cg-audio-mode") as AudioMode | null;
    if (v === "linked" || v === "separate" || v === "video_only") setAudioModeState(v);
  }, []);
  const setAudioMode = (v: AudioMode) => { setAudioModeState(v); localStorage.setItem("cg-audio-mode", v); };

  // choose a timeline
  useEffect(() => {
    if (!project.data || timelineId) return;
    const t = project.data.timelines?.[0];
    if (t) setTimelineId(t.id);
  }, [project.data, timelineId]);

  const load = useCallback(async (id: string) => {
    try {
      const r = await api(`/timelines/${id}`);
      const d = normalise(r.document);
      versionRef.current = d.timeline.version;
      setDoc(d); setSaved(d); setPast([]); setFuture([]); setSelected(null); setSelectedTrack(null); setConflict(false); setSavedAt(null);
      // crash recovery: unsaved edits kept in this browser for this exact server version
      try {
        const raw = localStorage.getItem(recoveryKey(id));
        const rec = raw ? JSON.parse(raw) : null;
        if (rec?.doc?.timeline?.version === d.timeline.version && sig(rec.doc) !== sig(d)) setRecovery({ doc: normalise(rec.doc), at: rec.at });
        else { localStorage.removeItem(recoveryKey(id)); setRecovery(null); }
      } catch { setRecovery(null); }
    } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { if (timelineId) load(timelineId); }, [timelineId, load]);

  const docRef = useRef<Doc | null>(null);
  docRef.current = doc;
  /** commit=false: live preview during a drag; the drag's start state becomes one undo step on commit. */
  const change = useCallback((next: Doc, commit = true) => {
    const cur = docRef.current;
    if (!cur) return;
    if (!commit) {
      if (!dragStart.current) dragStart.current = cur;
      docRef.current = next;
      setDoc(next);
      return;
    }
    const base = dragStart.current || cur;
    dragStart.current = null;
    if (base !== next) {
      setPast((p) => [...p.slice(-HISTORY), base]);
      setFuture([]);
    }
    docRef.current = next;
    setDoc(next);
  }, []);

  const undo = () => { if (!past.length || !doc) return; setFuture((f) => [doc, ...f]); setDoc(past[past.length - 1]); setPast(past.slice(0, -1)); };
  const redo = () => { if (!future.length || !doc) return; setPast((p) => [...p, doc]); setDoc(future[0]); setFuture(future.slice(1)); };

  const save = useCallback(async (reason: "manual" | "autosave" = "manual") => {
    const cur = docRef.current;
    if (!cur || !timelineId || savingRef.current) return;
    savingRef.current = true; setSaving(true);
    if (reason === "manual") setErr(null);
    try {
      const body = { ...cur, timeline: { ...cur.timeline, version: versionRef.current } };
      const r = await api(`/timelines/${timelineId}`, { method: "PUT", json: { document: body, base_version: versionRef.current, reason } });
      const nd = normalise(r.document);
      versionRef.current = nd.timeline.version;
      setSaved(nd);
      // edits made while the request was in flight stay; only the version moves on
      const now = docRef.current!;
      const next = now === cur ? nd : { ...now, timeline: { ...now.timeline, version: nd.timeline.version } };
      docRef.current = next; setDoc(next);
      setSavedAt({ at: new Date(r.saved_at || Date.now()), auto: reason === "autosave" });
      localStorage.removeItem(recoveryKey(timelineId));
    } catch (e: any) {
      if (e.status === 409) { setConflict(true); setErr("This timeline was changed elsewhere (another tab or device). Autosave is paused; your edits are kept in this browser. Reload to get the latest version."); }
      else setErr((reason === "autosave" ? "Autosave failed: " : "") + e.message);
      if (reason === "manual") throw e;
    } finally { savingRef.current = false; setSaving(false); }
  }, [timelineId]);

  // keep unsaved edits in this browser so a crash or closed tab can be recovered
  useEffect(() => {
    if (!timelineId || !doc || recovery) return;
    const h = setTimeout(() => {
      if (dirty) localStorage.setItem(recoveryKey(timelineId), JSON.stringify({ doc: { ...doc, timeline: { ...doc.timeline, version: versionRef.current } }, at: Date.now() }));
      else localStorage.removeItem(recoveryKey(timelineId));
    }, 800);
    return () => clearTimeout(h);
  }, [docSig, dirty, timelineId, recovery]); // eslint-disable-line react-hooks/exhaustive-deps

  // autosave
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!timelineId || conflict || recovery) return;
    const h = setInterval(() => {
      if (dirtyRef.current && !savingRef.current && !dragStart.current) save("autosave").catch(() => {});
    }, Math.max(5, autosaveSeconds) * 1000);
    return () => clearInterval(h);
  }, [timelineId, conflict, recovery, autosaveSeconds, save]);

  useEffect(() => { if (!toast) return; const h = setTimeout(() => setToast(null), 7000); return () => clearTimeout(h); }, [toast]);

  /** Media dropped or added: tracks are created automatically; the first video sets the sequence. */
  const placeMedia = useCallback((mediaId: string, at: number | null, trackId: string | null, newTrack = false) => {
    const m = media[mediaId];
    const cur = docRef.current;
    if (!m || !cur) return;
    if (m.status !== "ready") { setToast(`${m.filename} is still being analysed — add it when it is ready.`); return; }
    const auto = autoSequence(cur, m);
    const next = at === null ? addMedia(auto.doc, m, liveNow(), audioMode)
      : newTrack ? dropMediaGroup(auto.doc, [m], at, { newTrack: true, audio: audioMode })
      : dropMedia(auto.doc, m, at, { trackId: trackId ?? undefined, audio: audioMode });
    change(next);
    const created = next.tracks.length - cur.tracks.length;
    const parts = [];
    if (auto.changed) parts.push(`Sequence set from ${m.filename}: ${m.width}×${m.height} · ${m.fps} fps (change it in the inspector)`);
    if (created > 0) parts.push(`${created} track${created > 1 ? "s" : ""} created`);
    if (m.kind === "video" && !m.audio?.codec) parts.push("this clip has no audio");
    if (parts.length) setToast(parts.join(" · "));
  }, [media, playhead, audioMode, change]);

  /**
   * Files dragged from Finder onto the timeline: they upload into the project and, once each is analysed, go
   * into the sequence where they were dropped (in drop order, on new tracks when dropped below the tracks).
   */
  type Pending = { at: number; trackId: string | null; newTrack: boolean; keys: string[]; got: Record<string, string | null>; names: Record<string, string> };
  const pending = useRef<Pending[]>([]);
  const [pendingTick, setPendingTick] = useState(0);
  const dropFiles = useCallback(async (dt: DataTransfer, at: number, trackId: string | null, newTrack: boolean) => {
    const files = await filesFromDrop(dt);
    if (!files.length) return;
    const g: Pending = { at, trackId, newTrack, keys: files.map(fileKey), got: {}, names: Object.fromEntries(files.map((f) => [fileKey(f), f.name])) };
    pending.current.push(g);
    const n = uploader.send(files, (f, m) => { g.got[fileKey(f)] = m?.id ?? null; setPendingTick((x) => x + 1); });
    setToast(`Uploading ${n} file${n === 1 ? "" : "s"}: ${n === 1 ? "it goes" : "they go"} into the sequence here once ready`);
  }, [uploader]);
  useEffect(() => {
    // place groups in drop order once every file has uploaded and been analysed
    while (pending.current.length) {
      const g = pending.current[0];
      if (!g.keys.every((k) => k in g.got)) return;
      const ids = g.keys.map((k) => g.got[k]).filter((x): x is string => !!x);
      if (ids.some((id) => !media[id] || ["uploaded", "analysing"].includes(media[id].status))) return;
      pending.current.shift();
      const cur = docRef.current;
      if (!cur) continue;
      const ok = ids.map((id) => media[id]).filter((m) => m.status === "ready" && ["video", "image", "audio", "render"].includes(m.kind));
      const bad = g.keys.filter((k) => !g.got[k] || !ok.some((m) => m.id === g.got[k])).map((k) => g.names[k]);
      const firstVideo = ok.find((m) => m.kind === "video");
      const auto = firstVideo ? autoSequence(cur, firstVideo) : { doc: cur, changed: false };
      const next = dropMediaGroup(auto.doc, ok, g.at, { trackId: g.trackId ?? undefined, newTrack: g.newTrack, audio: audioMode });
      if (ok.length) change(next);
      const parts = [];
      if (ok.length) parts.push(`${ok.length} file${ok.length === 1 ? "" : "s"} added to the sequence`);
      if (auto.changed && firstVideo) parts.push(`sequence set from ${firstVideo.filename}: ${firstVideo.width}×${firstVideo.height} · ${firstVideo.fps} fps`);
      const created = next.tracks.length - cur.tracks.length;
      if (ok.length && created > 0) parts.push(`${created} track${created > 1 ? "s" : ""} created`);
      if (bad.length) parts.push(`not added (failed or not video/audio/image): ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ` +${bad.length - 3}` : ""}`);
      setToast(parts.join(" · "));
    }
  }, [media, pendingTick, audioMode, change]);

  const speechKey = doc ? dialogueMedia(doc).join(",") : "";
  useEffect(() => {
    let live = true;
    for (const id of speechKey ? speechKey.split(",") : []) {
      if (id in transcripts) continue;
      getTranscript(id).then((t) => { if (live) setTranscripts((x) => (id in x && x[id] ? x : { ...x, [id]: t || undefined })); });
    }
    return () => { live = false; };
  }, [speechKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const onTranscript = (id: string, t: Transcript) => setTranscripts((x) => ({ ...x, [id]: t }));
  const openTimeline = async (id: string) => {
    if (dirty && !confirm("Discard unsaved changes?")) return;
    await project.reload(); setTimelineId(id);
  };

  const liveSel = doc ? selection.filter((id) => findClip(doc, id)) : [];
  const sel = liveSel.length ? liveSel : selected ? [selected] : [];
  const selectOne = (id: string | null) => { setSelected(id); setSelection(id ? [id] : []); if (id) setGap(null); };
  /** Delete on a selected empty space: close it (everything after it on that track moves up). */
  const deleteGap = () => {
    if (!doc || !gap) return;
    // the timeline may have changed since the click (undo, a drag): use the gap as it is now
    const tr = doc.tracks.find((t) => t.id === gap.trackId);
    const now = tr ? gapAt(tr, (gap.start + gap.end) / 2) : null;
    if (!now) { setGap(null); return; }
    const r = closeGap(doc, gap.trackId, now.start, now.end);
    if (r.error) setToast(`Can't close the gap: ${r.error}`);
    else { change(r.doc); setToast(`Gap closed (${(now.end - now.start).toFixed(2)} s) · ⌘Z to undo`); }
    setGap(null);
  };
  const selectMany = (ids: string[]) => {
    setSelection(ids);
    if (ids.length) setGap(null);
    setSelected(ids.length ? (selected && ids.includes(selected) ? selected : ids[ids.length - 1]) : null);
    if (ids.length) setSelectedTrack(null);
  };

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      // pages: ⇧2 Media, ⇧4 Edit, ⇧6 Color, ⇧8 Deliver (the same keys as DaVinci Resolve)
      const pageKey = ({ Digit2: "media", Digit4: "edit", Digit6: "color", Digit8: "deliver" } as Record<string, Page>)[e.code];
      if (e.shiftKey && !mod && pageKey) { e.preventDefault(); goPage(pageKey); return; }
      // ↑ / ↓: previous / next edit point (on the Color page: previous / next clip)
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && doc) {
        e.preventDefault();
        const pts = Array.from(new Set(doc.tracks.flatMap((t) => (t.kind === "audio" && page === "color" ? [] : t.clips.flatMap((c) => [c.start, end(c)]))))).sort((a, b) => a - b);
        const next = e.key === "ArrowDown" ? pts.find((x) => x > liveNow() + 1e-3) : [...pts].reverse().find((x) => x < liveNow() - 1e-3);
        if (next !== undefined) { setPlaying(false); setPlayhead(next); if (page === "color") setSelected(null); }
        return;
      }
      if (page !== "edit" && !(mod && (k === "z" || k === "s")) && ![" ", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      if (mod && k === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (mod && k === "s") { e.preventDefault(); save().catch(() => {}); }
      else if (mod && k === "a" && doc) { e.preventDefault(); const ids = allClipIds(doc); selectMany(ids); setToast(`${ids.length} clip${ids.length === 1 ? "" : "s"} selected · drag any of them to move them all · Del deletes · Esc clears`); }
      else if (mod && k === "c" && sel.length && doc) { e.preventDefault(); setClipboard(copyClips(doc, sel)); setToast(sel.length > 1 ? `Copied ${sel.length} clips` : "Copied"); }
      else if (mod && k === "x" && sel.length && doc) { e.preventDefault(); setClipboard(copyClips(doc, sel)); change(deleteClips(doc, sel)); selectOne(null); }
      else if (mod && k === "v" && clipboard.length && doc) { e.preventDefault(); change(pasteClips(doc, clipboard, liveNow())); }
      else if (mod && k === "d" && selected && doc) { e.preventDefault(); change(duplicateClip(doc, selected)); }
      else if (mod && k === "l" && selected && doc) { e.preventDefault(); toggleLink(); }
      else if (mod && k === "k" && doc) { e.preventDefault(); cutAtPlayhead(e.shiftKey); }
      else if (mod) return;
      else if (e.key === " ") { e.preventDefault(); setPlaying((p) => !p); }
      else if (!e.shiftKey && !e.altKey && TOOLS.some((x) => x.key === k)) {
        const t = TOOLS.find((x) => x.key === k)!;
        setTool(t.id);
        if (t.id !== "select") setToast(`${t.name}: ${t.hint} (V for selection)`);
      }
      else if (k === "s") { setSnapOn((v) => !v); setToast(`Snapping ${snapOn ? "off" : "on"}`); }
      else if (k === "t" && doc) change(addText(doc, liveNow()));
      else if (k === "m" && doc && !e.shiftKey) { change(addMarker(doc, liveNow())); setToast("Marker added. Double-click it on the ruler to name it"); }
      else if (k === "m" && doc && e.shiftKey) {
        const ms = (doc.markers || []).map((x) => x.t);
        const next = ms.find((x) => x > liveNow() + 1e-3) ?? ms[0];
        if (next !== undefined) { setPlaying(false); setPlayhead(next); }
      }
      else if (k === "=" || k === "+") setZoom((z) => Math.min(400, z * 1.5));
      else if (k === "-") setZoom((z) => Math.max(4, z / 1.5));
      else if (k === "\\") fitZoom();
      else if (k === "?") setShowKeys((v) => !v);
      else if (e.key === "Escape") { setTool("select"); setShowKeys(false); selectOne(null); setGap(null); }
      else if ((e.key === "Delete" || e.key === "Backspace") && gap && !sel.length && doc) deleteGap();
      else if ((e.key === "Delete" || e.key === "Backspace") && sel.length && doc) { change(deleteClips(doc, sel, e.shiftKey || e.altKey)); selectOne(null); }
      else if (e.key === "ArrowLeft") setPlayhead(Math.max(0, liveNow() - (e.shiftKey ? 1 : 1 / fpsNum)));
      else if (e.key === "ArrowRight") setPlayhead(liveNow() + (e.shiftKey ? 1 : 1 / fpsNum));
      else if (e.key === "Home") setPlayhead(0);
      else if (e.key === "End" && doc) setPlayhead(docDuration(doc));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  // warn before leaving with unsaved edits
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (dirty) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);
  // stop at the end
  useEffect(() => { if (doc && playing && playhead > docDuration(doc) + 0.5) setPlaying(false); }, [playhead, playing, doc]);

  /** ⌘K cuts the selected clip (and its linked sound) at the playhead; ⇧⌘K or nothing selected cuts every track. */
  function cutAtPlayhead(all = false) {
    if (!doc) return;
    const t = liveNow();
    if (!all && selected) { const f = findClip(doc, selected); if (f && f.clip.start < t && t < end(f.clip)) { change(splitClip(doc, selected, t)); return; } }
    change(splitAllAt(doc, t));
  }

  /** ⌘L: unlink a linked clip, or re-link picture and sound of the same media that start together. */
  function toggleLink() {
    if (!doc || !selected) return;
    const f = findClip(doc, selected);
    if (!f) return;
    if (f.clip.link) { change(unlink(doc, selected)); setToast("Unlinked — picture and sound now move independently"); return; }
    const { ids, offset } = linkCandidates(doc, selected);
    if (!ids.length) { setToast("Nothing to link: put the video and its own audio on the timeline so they overlap"); return; }
    change(linkClips(doc, [selected, ...ids]));
    setToast(Math.abs(offset) < 1 / fpsNum ? "Linked — picture and sound move together" : `Linked, but out of sync by ${offset > 0 ? "+" : ""}${offset.toFixed(2)}s`);
  }

  if (project.error) return <div className="p-6"><ErrorBox error={project.error} /></div>;
  if (!project.data) return <div className="p-6"><Loading label="Opening project" /></div>;

  async function newTimeline() {
    const r = await api(`/projects/${projectId}/timelines`, { method: "POST", json: { name: `Edit ${(project.data.timelines?.length || 0) + 1}` } });
    await project.reload(); setTimelineId(r.id);
  }
  async function importCg(file: File) {
    if (dirty && !confirm("Open the imported timeline? Your unsaved changes to this one will be discarded.")) return;
    const native = /\.cgproj$/i.test(file.name);
    const fd = new FormData(); fd.append("file", file);
    const res = await fetch(`${API_URL}/projects/${projectId}/${native ? "import-cgproj" : "import-timeline"}`, { method: "POST", body: fd, credentials: "include" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { setErr(typeof body.detail === "string" ? body.detail : "Import failed"); setImportReport(null); return null; }
    setErr(null);
    await project.reload(); setTimelineId(body.id);
    if (!native) {
      setImportReport({ name: file.name, ...body });
      setToast(`Imported ${body.clips} clip(s) from ${file.name}${body.missing?.length ? ` · ${body.missing.length} file(s) not uploaded yet` : ""}`);
    }
    return body;
  }
  function restored(d: Doc) {
    const nd = normalise(d);
    versionRef.current = nd.timeline.version;
    change(nd); setSaved(nd); setConflict(false); setErr(null);
    if (timelineId) localStorage.removeItem(recoveryKey(timelineId));
  }
  const status = saving ? "Saving…" : conflict ? "Conflict" : dirty ? "Unsaved" : savedAt ? `${savedAt.auto ? "Autosaved" : "Saved"} ${savedAt.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "Saved";

  return (
    <div className="relative flex h-full flex-col"
      onDragOver={(e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setFileOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setFileOver(false); }}
      onDrop={async (e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault(); setFileOver(false);
        const n = uploader.send(await filesFromDrop(e.dataTransfer));
        if (n) { setPanel("media"); setToast(`Uploading ${n} file${n === 1 ? "" : "s"} into this project. They appear in Media; drag them onto the timeline when ready.`); }
      }}>
      {fileOver && (
        <div className="pointer-events-none absolute inset-x-0 top-12 z-[60] flex justify-center">
          <div className="rounded-xl border-2 border-dashed border-brand-400 bg-ink-900/95 px-5 py-2 text-center text-xs text-brand-200 shadow-lg">
            Drop on the timeline to put the files in the sequence (below the tracks for new tracks) · anywhere else to upload them to Media
          </div>
        </div>
      )}
      {/* toolbar */}
      <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto whitespace-nowrap border-b border-ink-700 bg-ink-900 px-3 py-1.5">
        <Link href="/video" className="rounded p-1.5 hover:bg-ink-700" aria-label="Back to projects"><ArrowLeft className="h-4 w-4" /></Link>
        <span className="mr-1 max-w-[140px] shrink-0 truncate text-sm font-semibold" title={project.data.name}>{project.data.name}</span>
        <Select className="h-8 !w-auto py-0 text-xs" value={timelineId || ""} aria-label="Timeline" onChange={(e) => {
          if (dirty && !confirm("Discard unsaved changes?")) return;
          setTimelineId(e.target.value);
        }}>
          {project.data.timelines?.map((t: any) => <option key={t.id} value={t.id}>{t.name} · {t.width}×{t.height}</option>)}
        </Select>
        <Button size="sm" variant="ghost" onClick={newTimeline} title="New timeline"><Plus className="h-3.5 w-3.5" /></Button>
        {(project.data.timelines?.length || 0) > 1 && timelineId && (
          <DeleteButton label="Delete this timeline" title="Delete this timeline (the media and other timelines stay)" confirm="Delete timeline?"
            onDelete={async () => {
              const gone = timelineId;
              dirtyRef.current = false;  // nothing left to autosave for this timeline
              await api(`/timelines/${gone}`, { method: "DELETE" });
              localStorage.removeItem(recoveryKey(gone));
              const next = project.data.timelines.find((t: any) => t.id !== gone);
              await project.reload(); if (next) setTimelineId(next.id);
            }} />
        )}
        <div className="mx-1 h-5 w-px bg-ink-700" />
        <Button size="sm" variant="ghost" onClick={undo} disabled={!past.length} title="Undo (⌘Z)"><Undo2 className="h-4 w-4" /></Button>
        <Button size="sm" variant="ghost" onClick={redo} disabled={!future.length} title="Redo (⇧⌘Z)"><Redo2 className="h-4 w-4" /></Button>
        <Button size="sm" variant="ghost" disabled={!selected} onClick={() => doc && selected && change(splitClip(doc, selected, liveNow()))} title="Cut at playhead (⌘K)"><Scissors className="h-4 w-4" /></Button>
        <Button size="sm" variant="ghost" disabled={!selected} onClick={() => doc && selected && change(duplicateClip(doc, selected))} title="Duplicate (⌘D) · copy ⌘C · paste ⌘V"><Copy className="h-4 w-4" /></Button>
        <Button size="sm" variant="ghost" disabled={!sel.length} onClick={() => { if (doc && sel.length) { change(deleteClips(doc, sel)); selectOne(null); } }} title="Delete (Del, ⇧Del ripple)"><Trash2 className="h-4 w-4" /></Button>
        <Button size="sm" variant="ghost" disabled={!doc} onClick={() => doc && change(addText(doc, liveNow()))} title="Add title"><Type className="h-4 w-4" /></Button>
        <Select className="h-8 !w-auto py-0 text-xs" value="" aria-label="Add track" onChange={(e) => {
          const v = e.target.value;
          if (!doc || !v) return;
          change(v === "adjustment_clip" ? addAdjustment(doc, liveNow()) : addTrack(doc, v as any));
        }}>
          <option value="">+ Track</option>
          <option value="video">Video track</option><option value="audio">Audio track</option><option value="text">Text / subtitle track</option>
          <option value="graphics">Graphics / overlay track</option><option value="adjustment">Effects track (adjustment)</option>
          <option value="adjustment_clip">Adjustment layer at playhead</option>
        </Select>
        <Select className="h-8 !w-auto py-0 text-xs" value={audioMode} aria-label="Embedded audio" title="What happens to a video's own audio when you add it"
          onChange={(e) => setAudioMode(e.target.value as AudioMode)}>
          <option value="linked">Audio: attached</option><option value="separate">Audio: separate</option><option value="video_only">Audio: leave out</option>
        </Select>
        {doc && <OrientationSwitch doc={doc} media={media} onChange={change} />}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <span className={`flex items-center gap-1 text-[11px] ${conflict ? "text-red-300" : dirty ? "text-amber-300" : "text-ink-400"}`} title={`Autosave every ${autosaveSeconds}s`} aria-live="polite">
            <Clock className="h-3 w-3" /><span className="hidden xl:inline">{status}</span>
          </span>
          <Button size="sm" variant="ghost" onClick={() => setShowVersions(true)} title="Version history" disabled={!timelineId}><History className="h-4 w-4" /></Button>
          <a className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-ink-200 hover:bg-ink-700" href={timelineId ? `${API_URL}/timelines/${timelineId}/cgproj` : "#"} title="Download .cgproj (backup)"><Download className="h-3.5 w-3.5" /><span className="hidden 2xl:inline"> .cgproj</span></a>
          <label className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs text-ink-200 hover:bg-ink-700" title="Import a timeline: Premiere Pro or DaVinci Resolve (FCP 7 XML, FCPXML, EDL) or a .cgproj backup"><FileUp className="h-3.5 w-3.5" /><span className="hidden xl:inline"> Import</span>
            <input type="file" accept={IMPORT_ACCEPT} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importCg(f); }} /></label>
          <Button size="sm" variant="secondary" loading={saving} disabled={!dirty || conflict} onClick={() => save().catch(() => {})}><Save className="h-3.5 w-3.5" /> Save</Button>
          <Button size="sm" disabled={!doc || !docDuration(doc)} onClick={() => goPage("deliver")} title="Deliver page (⇧8)"><Upload className="h-3.5 w-3.5" /> Export</Button>
        </div>
      </div>
      {err && <div className="px-3 pt-2"><ErrorBox error={err} onRetry={conflict && timelineId ? () => load(timelineId) : () => setErr(null)} /></div>}
      {recovery && (
        <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-amber-700 bg-amber-950/60 px-3 py-2 text-xs text-amber-100">
          <span>Unsaved changes from {new Date(recovery.at).toLocaleString()} were found in this browser (the editor closed before they were saved).</span>
          <Button size="sm" onClick={() => { change(recovery.doc); setRecovery(null); setToast("Recovered — save to keep them"); }}>Recover changes</Button>
          <Button size="sm" variant="ghost" onClick={() => { if (timelineId) localStorage.removeItem(recoveryKey(timelineId)); setRecovery(null); }}>Discard</Button>
        </div>
      )}

      {!timelineId ? (
        <div className="p-6"><Button onClick={newTimeline}>Create a timeline</Button></div>
      ) : !doc ? <div className="p-6"><Loading label="Loading timeline" /></div> : page === "color" ? (
        <ColorPage doc={doc} media={media} luts={luts} playhead={playhead} playing={playing} fps={fpsNum} selected={selected}
          onTime={(t) => setPlayhead(t)} setPlaying={setPlaying} onSelect={setSelected} onChange={change} onLutsChanged={() => brand.reload()} />
      ) : page === "media" ? (
        <div className="grid min-h-0 flex-1 grid-cols-[420px_minmax(0,1fr)]">
          <aside className="min-h-0 overflow-y-auto border-r border-ink-700 bg-ink-900">
            <MediaPanel projectId={projectId} uploader={uploader} media={mediaQ.data || []} onChanged={mediaQ.reload} onAdd={(m) => placeMedia(m.id, null, null)} />
          </aside>
          <div className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto]">
            <section className="flex min-h-0 flex-col bg-ink-950">
              <div className="min-h-0 flex-1"><Preview doc={doc} media={media} playhead={playhead} playing={playing} onTime={setPlayhead} onTogglePlay={() => setPlaying((v) => !v)} fps={fpsNum} /></div>
              <Transport doc={doc} playhead={playhead} playing={playing} fps={fpsNum} onPlay={() => setPlaying(!playing)} onStart={() => setPlayhead(0)} />
            </section>
            <ExchangeCard timelineId={timelineId} report={importReport} onImport={importCg} onClearReport={() => setImportReport(null)} />
          </div>
        </div>
      ) : page === "deliver" ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_520px]">
          <section className="flex min-h-0 flex-col bg-ink-950">
            <div className="min-h-0 flex-1"><Preview doc={doc} media={media} playhead={playhead} playing={playing} onTime={setPlayhead} onTogglePlay={() => setPlaying((v) => !v)} fps={fpsNum} /></div>
            <Transport doc={doc} playhead={playhead} playing={playing} fps={fpsNum} onPlay={() => setPlaying(!playing)} onStart={() => setPlayhead(0)} />
          </section>
          <aside className="min-h-0 border-l border-ink-700">
            <ExportPanel embedded doc={doc} timelineId={timelineId} projectId={projectId} dirty={dirty} onClose={() => goPage("edit")} onSaveFirst={() => save()} />
          </aside>
        </div>
      ) : (
        <div ref={gridRef} className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)_300px]"
          style={{ gridTemplateRows: `minmax(0,1fr) ${tlHeight ? `${tlHeight}px` : "minmax(200px,40%)"}` }}>
          {/* left panel */}
          <aside className="row-span-1 hidden min-h-0 border-r border-ink-700 bg-ink-900 lg:flex">
            {/* tool rail: one icon per panel, like the side bar in Premiere / CapCut */}
            <nav aria-label="Editor panels" className="flex w-[60px] shrink-0 flex-col items-stretch gap-0.5 border-r border-ink-700 bg-ink-950 py-1.5">
              {PANELS.map(({ id, label, icon: Icon, hint }) => (
                <button key={id} onClick={() => setPanel(id)} title={hint} aria-pressed={panel === id}
                  className={`group relative mx-1 flex flex-col items-center gap-0.5 rounded-md py-2 text-[10px] font-medium transition-colors ${panel === id ? "bg-ink-800 text-ink-50" : "text-ink-400 hover:bg-ink-900 hover:text-ink-100"} ${id === "ai" ? "mt-auto" : ""}`}>
                  {panel === id && <span className="absolute -left-1 top-2 bottom-2 w-0.5 rounded bg-brand-400" />}
                  <Icon className={`h-[18px] w-[18px] ${panel === id ? "text-brand-300" : ""}`} />
                  {label}
                </button>
              ))}
            </nav>
            <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-9 shrink-0 items-center border-b border-ink-700 px-3 text-xs font-semibold text-ink-50">
              {PANELS.find((x) => x.id === panel)?.title}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {panel === "media" && <MediaPanel projectId={projectId} uploader={uploader} media={mediaQ.data || []} onChanged={mediaQ.reload} onAdd={(m) => placeMedia(m.id, null, null)} />}
              {panel === "ai" && (
                <AIEditPanel doc={doc} media={media} playhead={playhead} transcripts={transcripts} onTranscript={onTranscript} onChange={change} onToast={setToast}
                  timelineId={timelineId} dirty={dirty} onSave={() => save()} onOpenTimeline={openTimeline}
                  legacy={<div className="space-y-2">
                    <h4 className="text-xs font-semibold text-ink-50">Auto edit from all footage</h4>
                    <p className="text-[10px] text-ink-400">The AI checks every clip (exposure, focus, shake, audio), drops unusable shots and builds a new editable timeline.</p>
                    <AutoEditForm busy={agent.busy} media={mediaQ.data || []} onRun={(params) => agent.run("Auto edit", [{ key: "edit", agent: "video_producer", action: "auto_edit", params }], projectId)} />
                  <Button size="sm" variant="secondary" className="w-full" loading={agent.busy} onClick={() => agent.run("Footage feedback", [{ key: "fb", agent: "video_producer", action: "footage_feedback", params: {} }], projectId)}>Professional feedback report</Button>
                  <ErrorBox error={agent.error} />
                  {agent.taskId && <TaskView taskId={agent.taskId} />}
                  {agent.taskId && <Button size="sm" variant="ghost" onClick={async () => { await project.reload(); if (timelineId) load(timelineId); }}>Refresh timelines</Button>}
                </div>} />
              )}
              {panel === "transcript" && (
                <TranscriptPanel doc={doc} media={media} playhead={playhead} transcripts={transcripts} onTranscript={onTranscript} onChange={change}
                  onSeek={(t) => { setPlaying(false); setPlayhead(t); }} onToast={setToast} />
              )}
              {(panel === "effects" || panel === "text") && <EffectsPanel key={panel} mode={panel} doc={doc} selected={selected} playhead={playhead} onChange={change} onSelect={(id) => { setSelected(id); setSelectedTrack(null); }} onToast={setToast} />}
              {panel === "stickers" && <StickersPanel projectId={projectId} media={mediaQ.data || []} onToast={setToast}
                onPlace={(m) => { const cur = docRef.current; if (cur) { change(addOverlay(cur, m, liveNow())); mediaQ.reload(); } }} />}
              {panel === "captions" && <CaptionsPanel doc={doc} playhead={playhead} onChange={change} />}
            </div>
            </div>
          </aside>
          {/* preview */}
          <section className="relative flex min-h-0 flex-col bg-ink-950">
            <div className="min-h-0 flex-1"><Preview doc={doc} media={media} playhead={playhead} playing={playing} onTime={setPlayhead} onTogglePlay={() => setPlaying((v) => !v)} fps={fpsNum} /></div>
            <div className="flex items-center justify-center gap-3 border-t border-ink-800 bg-ink-900 py-1.5">
              <Button size="sm" variant="ghost" onClick={() => setPlayhead(0)} aria-label="Go to start">|◀</Button>
              <Button size="sm" variant="secondary" onClick={() => setPlaying(!playing)} aria-label={playing ? "Pause" : "Play"}>{playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}</Button>
              <span className="font-mono text-xs text-ink-300"><LiveTimecode playhead={playhead} playing={playing} seconds />s / {docDuration(doc).toFixed(2)}s · {doc.timeline.width}×{doc.timeline.height} · {doc.timeline.fps}</span>
            </div>
            {toast && (
              <div role="status" className="absolute bottom-12 left-1/2 z-40 flex max-w-[90%] -translate-x-1/2 items-center gap-2 rounded-lg border border-ink-600 bg-ink-850 px-3 py-2 text-xs text-ink-100 shadow-lg">
                {toast}<button aria-label="Dismiss" onClick={() => setToast(null)}><X className="h-3 w-3 text-ink-400" /></button>
              </div>
            )}
          </section>
          {/* inspector */}
          <aside className="hidden min-h-0 overflow-y-auto border-l border-ink-700 bg-ink-900 lg:block">
            <Inspector doc={doc} clipId={selected} trackId={selectedTrack} media={media} luts={luts} playhead={playhead} onChange={(d) => change(d)} onSelectTrack={setSelectedTrack} onLutsChanged={() => brand.reload()} />
          </aside>
          {/* timeline */}
          <div className="relative col-span-full flex min-h-0 flex-col border-t border-ink-700">
            <div role="separator" aria-orientation="horizontal" aria-label="Resize timeline" title="Drag to make the timeline taller or shorter"
              onPointerDown={dragTimelineEdge} onDoubleClick={() => { setTlHeight(null); try { localStorage.removeItem("cg-timeline-height"); } catch {} }}
              className="absolute inset-x-0 -top-1.5 z-30 h-3 cursor-row-resize hover:bg-brand-500/30" />
            <TimelineTools tool={tool} setTool={setTool} selectedLinked={!!(selected && doc && findClip(doc, selected)?.clip.link)} hasSelection={!!selected || !!gap}
              snapOn={snapOn} onSnap={() => setSnapOn(!snapOn)} onCut={() => cutAtPlayhead(false)} onCutAll={() => cutAtPlayhead(true)} onLink={toggleLink}
              onRippleDelete={() => { if (gap && !sel.length) deleteGap(); else if (doc && sel.length) { change(deleteClips(doc, sel, true)); selectOne(null); } }}
              onAdjustment={() => doc && change(addAdjustment(doc, liveNow()))} onTitle={() => doc && change(addText(doc, liveNow()))}
              onZoom={(f) => setZoom((z) => Math.min(400, Math.max(4, z * f)))} showKeys={showKeys} setShowKeys={setShowKeys}
              zoom={zoom} setZoom={setZoom} onFit={fitZoom} rowScale={rowScale} setRowScale={saveScale}
              canSync={!!doc && syncGroups(doc, sel).length >= 2} onSync={() => setShowSync(true)} />
            <div ref={tlRef} className="min-h-0 flex-1">
            <Timeline doc={doc} media={media} zoom={zoom} playhead={playhead} playing={playing} selected={selected} selectedTrack={selectedTrack} selection={sel} onSelectMany={selectMany} fpsNum={fpsNum} snapOn={snapOn} rowScale={rowScale}
              tool={tool} onRazor={(id, t) => { if (doc) { change(splitClip(doc, id, t)); setSelected(id); } }}
              onChange={change} onSelect={(id) => { selectOne(id); if (id) setSelectedTrack(null); }}
              onSelectTrack={(id) => { setSelectedTrack(id); selectOne(null); }}
              onSeek={(t) => { setPlaying(false); setPlayhead(t); }} onDropMedia={(id, at, tid, nt) => placeMedia(id, at, tid, nt)}
              onDropFiles={(dt, at, tid, nt) => { setFileOver(false); dropFiles(dt, at, tid, nt); }}
              gap={gap} onSelectGap={setGap} onZoomTo={setZoom} />
            </div>
          </div>
          <div className="col-span-full border-t border-ink-700 p-3 text-xs text-ink-300 lg:hidden">The full editor needs a wider screen. On tablet/mobile you can preview, play and export; use a desktop for detailed editing.</div>
        </div>
      )}
      {doc && <PageBar page={page} onPage={goPage} />}
      {showSync && doc && (
        <SyncDialog doc={doc} media={media} groups={syncGroups(doc, sel)} primary={selected} onClose={() => setShowSync(false)}
          onApply={(d, msg) => { change(d); setShowSync(false); setToast(msg); }} />
      )}
      {showExport && doc && timelineId && (
        <ExportPanel doc={doc} timelineId={timelineId} projectId={projectId} dirty={dirty} onClose={() => setShowExport(false)} onSaveFirst={() => save()} />
      )}
      {showVersions && timelineId && (
        <VersionsPanel timelineId={timelineId} dirty={dirty} onClose={() => setShowVersions(false)} onRestored={(d) => { restored(d); setShowVersions(false); setToast("Version restored (saved as a new version)"); }} />
      )}
    </div>
  );
}

function VersionsPanel({ timelineId, dirty, onClose, onRestored }: { timelineId: string; dirty: boolean; onClose: () => void; onRestored: (d: Doc) => void }) {
  const q = useApi<any[]>(`/timelines/${timelineId}/versions`);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const label: Record<string, string> = { manual: "Saved", autosave: "Autosave", restore: "Restored", import: "Imported", create: "Created" };
  return (
    <div className="fixed inset-0 z-[300] flex justify-end bg-black/50" onClick={onClose}>
      <div role="dialog" aria-label="Version history" className="h-full w-full max-w-sm overflow-y-auto border-l border-ink-700 bg-ink-900 p-4" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between"><h2 className="text-sm font-semibold">Version history</h2><button aria-label="Close" onClick={onClose}><X className="h-4 w-4" /></button></div>
        <p className="mb-3 text-[11px] text-ink-400">Every save and autosave keeps a snapshot on the server. Restoring creates a new version, so nothing is lost. Download a .cgproj for an offline backup.</p>
        {dirty && <p className="mb-3 text-[11px] text-amber-300">You have unsaved changes. Restoring replaces them.</p>}
        <ErrorBox error={err || q.error} />
        {!q.data ? <Loading label="Loading versions" /> : (
          <ul className="space-y-2">
            {q.data.map((v, i) => (
              <li key={v.id} className="rounded-lg border border-ink-700 p-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">v{v.version} · {label[v.reason] || v.reason}{i === 0 && <span className="ml-1 text-emerald-300">(current)</span>}</span>
                  <span className="text-[10px] text-ink-400">{new Date(v.created_at + (String(v.created_at).endsWith("Z") || String(v.created_at).includes("+") ? "" : "Z")).toLocaleString()}</span>
                </div>
                {v.summary && <p className="mt-1 text-[11px] text-ink-400">{typeof v.summary === "string" ? v.summary : `${v.summary.tracks ?? "?"} tracks · ${v.summary.clips ?? "?"} clips · ${Number(v.summary.duration_s ?? 0).toFixed(1)}s`}</p>}
                {i > 0 && <Button size="sm" variant="secondary" className="mt-2" loading={busy === v.id} onClick={async () => {
                  if (dirty && !confirm("Replace your unsaved changes with this version?")) return;
                  setBusy(v.id); setErr(null);
                  try { const r = await api(`/timelines/${timelineId}/versions/${v.id}/restore`, { method: "POST" }); onRestored(r.document); }
                  catch (e: any) { setErr(e.message); } finally { setBusy(null); }
                }}>Restore this version</Button>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function AutoEditForm({ busy, media, onRun }: { busy: boolean; media: any[]; onRun: (p: any) => void }) {
  const [target, setTarget] = useState(30);
  const [style, setStyle] = useState("smooth");
  const [music, setMusic] = useState("");
  const [vertical, setVertical] = useState(true);
  const [square, setSquare] = useState(false);
  return (
    <div className="space-y-2 rounded-lg border border-ink-700 p-3">
      <label className="block">Target length (s)<input type="number" min={5} max={600} className="mt-1 w-full rounded border border-ink-600 bg-ink-900 px-2 py-1" value={target} onChange={(e) => setTarget(Number(e.target.value))} /></label>
      <label className="block">Style<Select className="mt-1 h-8 py-0 text-xs" value={style} onChange={(e) => setStyle(e.target.value)}><option value="smooth">Smooth (crossfades)</option><option value="cuts">Straight cuts</option></Select></label>
      <label className="block">Music (cuts sync to the beat)<Select className="mt-1 h-8 py-0 text-xs" value={music} onChange={(e) => setMusic(e.target.value)}>
        <option value="">No music</option>{media.filter((m) => m.kind === "audio" && m.status === "ready").map((m) => <option key={m.id} value={m.id}>{m.filename}</option>)}
      </Select></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={vertical} onChange={(e) => setVertical(e.target.checked)} /> 9:16 version (Reels / TikTok / Shorts)</label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={square} onChange={(e) => setSquare(e.target.checked)} /> 1:1 version</label>
      <Button size="sm" className="w-full" loading={busy} onClick={() => onRun({ target_seconds: target, style, music_media_id: music || null,
        versions: [vertical && "reels_tiktok_shorts", square && "square_feed"].filter(Boolean) })}><Sparkles className="h-3.5 w-3.5" /> Build AI edit</Button>
    </div>
  );
}

function CaptionsPanel({ doc, playhead, onChange }: { doc: Doc; playhead: number; onChange: (d: Doc) => void }) {
  const [text, setText] = useState("");
  const set = (caps: Doc["captions"]) => onChange({ ...doc, captions: [...caps].sort((a, b) => a.start - b.start) });
  const st = { ...DEFAULT_CAPTION_STYLE, ...(doc.caption_style || {}) };
  const setSt = (patch: Partial<CaptionStyle>) => onChange({ ...doc, caption_style: { ...st, ...patch } });
  return (
    <div className="space-y-3 p-3 text-xs">
      <section className="space-y-2 rounded-lg border border-ink-700 p-2.5">
        <h4 className="text-xs font-semibold text-ink-50">Look</h4>
        <div className="grid grid-cols-5 gap-1">
          {CAPTION_PRESETS.map((p) => (
            <button key={p.id} title={p.hint} onClick={() => setSt({ preset: p.id })}
              className={`rounded border px-1 py-1.5 text-[10px] ${st.preset === p.id ? "border-brand-400 bg-brand-500/15 text-ink-50" : "border-ink-700 text-ink-300 hover:border-ink-500"}`}>{p.name}</button>
          ))}
        </div>
        {st.preset !== "classic" && !doc.captions.some((c) => c.words?.length) && doc.captions.length > 0 &&
          <p className="text-[10px] text-amber-300">Word-by-word looks need captions made from the transcript (AI edit → Auto captions). These captions show as whole lines.</p>}
        <div className="grid grid-cols-2 gap-2 text-[11px] text-ink-300">
          <label>Size<input type="range" min={24} max={140} value={st.size} onChange={(e) => setSt({ size: Number(e.target.value) })} className="w-full" /></label>
          <label>Position<Select value={st.position} onChange={(e) => setSt({ position: e.target.value as CaptionStyle["position"] })} className="h-7 py-0 text-[11px]">
            <option value="bottom">Bottom</option><option value="center">Middle</option><option value="top">Top</option></Select></label>
          <label className="flex items-center gap-1">Text <input type="color" value={st.color} onChange={(e) => setSt({ color: e.target.value.toUpperCase() })} /></label>
          <label className="flex items-center gap-1">Highlight <input type="color" value={st.highlight} onChange={(e) => setSt({ highlight: e.target.value.toUpperCase() })} /></label>
          <label className="flex items-center gap-1">Outline <input type="color" value={st.outline} onChange={(e) => setSt({ outline: e.target.value.toUpperCase() })} /></label>
          {st.preset === "box" && <label className="flex items-center gap-1">Box <input type="color" value={st.box_color} onChange={(e) => setSt({ box_color: e.target.value.toUpperCase() })} /></label>}
          <label className="col-span-2">Font<Input value={st.font} onChange={(e) => setSt({ font: e.target.value.slice(0, 100) || "Inter" })} className="h-7 text-[11px]" /></label>
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={st.uppercase} onChange={(e) => setSt({ uppercase: e.target.checked })} /> CAPITALS</label>
          <label className="flex items-center gap-1.5" title="Draw the captions into the exported video (a separate .srt file is always saved too)">
            <input type="checkbox" checked={doc.export.burn_captions} onChange={(e) => onChange({ ...doc, export: { ...doc.export, burn_captions: e.target.checked } })} /> Burn into video</label>
        </div>
      </section>
      <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Caption text" className="min-h-[60px]" />
      <Button size="sm" disabled={!text.trim()} onClick={() => { set([...doc.captions, { start: Number(playhead.toFixed(2)), end: Number((playhead + 2.5).toFixed(2)), text }]); setText(""); }}>Add at playhead</Button>
      <ul className="space-y-2">
        {doc.captions.map((c, i) => (
          <li key={i} className="rounded border border-ink-700 p-2">
            <div className="mb-1 flex gap-1">
              <input aria-label="Start" type="number" step={0.1} className="w-16 rounded bg-ink-800 px-1" value={c.start} onChange={(e) => set(doc.captions.map((x, j) => (j === i ? { ...x, start: Number(e.target.value) } : x)))} />
              <input aria-label="End" type="number" step={0.1} className="w-16 rounded bg-ink-800 px-1" value={c.end} onChange={(e) => set(doc.captions.map((x, j) => (j === i ? { ...x, end: Number(e.target.value) } : x)))} />
              <button className="ml-auto text-ink-400" aria-label="Delete caption" onClick={() => set(doc.captions.filter((_, j) => j !== i))}><Trash2 className="h-3.5 w-3.5" /></button>
            </div>
            <input aria-label="Caption" className="w-full rounded bg-ink-800 px-1" value={c.text} onChange={(e) => set(doc.captions.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
          </li>
        ))}
      </ul>
    </div>
  );
}


const ORIENTATIONS: [Orientation, string, typeof Square][] = [
  ["horizontal", "Horizontal 16:9 (YouTube, website)", RectangleHorizontal],
  ["vertical", "Vertical 9:16 (TikTok, Reels, Shorts)", RectangleVertical],
  ["square", "Square 1:1 (feed posts)", Square],
];

/** One click between horizontal, vertical and square. Clips fill the new frame; undo reverts. */
function OrientationSwitch({ doc, media, onChange }: { doc: Doc; media: Record<string, any>; onChange: (d: Doc) => void }) {
  const cur = orientationOf(doc);
  let enlarge = 1;
  for (const t of doc.tracks) if (t.kind === "video") for (const c of t.clips) {
    const m = c.media_id ? media[c.media_id] : null;
    if (!m?.width || !m?.height) continue;
    const k = c.props.transform.fit === "fit" ? Math.min(doc.timeline.width / m.width, doc.timeline.height / m.height) : fillEnlargement(doc, m);
    enlarge = Math.max(enlarge, k * c.props.transform.scale);
  }
  // the first video on the timeline: "Match footage" sets the sequence to its size and frame rate
  const firstClip = doc.tracks.filter((t) => t.kind === "video").flatMap((t) => t.clips).filter((c) => c.media_id && media[c.media_id]?.width)
    .sort((a, b) => a.start - b.start)[0];
  const first = firstClip ? media[firstClip.media_id!] : null;
  const matches = first && first.width === doc.timeline.width && first.height === doc.timeline.height && (!first.fps || first.fps === doc.timeline.fps);
  return (
    <div className="flex items-center gap-2">
      <div role="radiogroup" aria-label="Video shape" className="flex h-8 items-center rounded-lg border border-ink-700 bg-ink-850 p-0.5">
        {ORIENTATIONS.map(([o, label, Icon]) => (
          <button key={o} role="radio" aria-checked={cur === o} title={label} aria-label={label}
            onClick={() => onChange(setOrientation(doc, o))}
            className={`flex h-7 items-center gap-1 rounded-md px-2 text-xs ${cur === o ? "bg-brand-600 text-white" : "text-ink-300 hover:bg-ink-700"}`}>
            <Icon className="h-3.5 w-3.5" /><span className="hidden xl:inline">{o === "horizontal" ? "16:9" : o === "vertical" ? "9:16" : "1:1"}</span>
          </button>
        ))}
      </div>
      <span className="hidden text-[11px] text-ink-400 2xl:inline">{doc.timeline.width}×{doc.timeline.height}</span>
      {enlarge > 1.05 && (
        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-300" title="The sequence is bigger than your footage, so the picture is enlarged (softer). The export will say UPSCALED.">
          {enlarge.toFixed(1)}× enlarged
        </span>
      )}
      {first && !matches && (
        <button className="rounded border border-ink-600 px-1.5 py-0.5 text-[11px] text-ink-100 hover:border-brand-400"
          title={`Set the sequence to ${first.width}×${first.height}${first.fps ? ` · ${first.fps} fps` : ""} from ${first.filename}: the picture fits exactly, no enlarging, no black border`}
          onClick={() => { const d = setSequenceSize(doc, first.width, first.height); onChange(first.fps ? { ...d, timeline: { ...d.timeline, fps: first.fps } } : d); }}>
          Match footage
        </button>
      )}
    </div>
  );
}


/** Editing tools and their keys (the same as Premiere Pro). */
const TOOLS: { id: Tool; key: string; name: string; hint: string; icon: typeof Scissors }[] = [
  { id: "select", key: "v", name: "Selection tool", hint: "move, trim and select clips", icon: MousePointer2 },
  { id: "forward", key: "a", name: "Track Select Forward", hint: "click to select every clip from there on (⇧ for one track)", icon: ChevronsRight },
  { id: "ripple", key: "b", name: "Ripple Edit", hint: "drag a clip edge: everything after it moves up, no gaps", icon: ArrowLeftRight },
  { id: "roll", key: "n", name: "Rolling Edit", hint: "drag the cut between two clips: one gets longer, the other shorter", icon: Columns2 },
  { id: "rate", key: "r", name: "Rate Stretch", hint: "drag a clip edge to speed it up or slow it down to fit", icon: Gauge },
  { id: "razor", key: "c", name: "Razor", hint: "click a clip to cut it", icon: Scissors },
  { id: "slip", key: "y", name: "Slip", hint: "drag a clip to show an earlier or later part of it, same place and length", icon: MoveHorizontal },
  { id: "hand", key: "h", name: "Hand", hint: "drag to scroll the timeline", icon: Hand },
  { id: "zoom", key: "z", name: "Zoom", hint: "click to zoom in, ⌥-click to zoom out", icon: Search },
];

const KEYS: [string, string][] = [
  ...TOOLS.map((t) => [t.key.toUpperCase(), `${t.name}: ${t.hint}`] as [string, string]), ["⌘A", "Select every clip"], ["⇧-click / ⌘-click", "Add or remove a clip from the selection"], ["Drag on empty track space", "Draw a box to select clips"], ["Drag the ruler or red playhead", "Scrub (hold ⇧ to snap)"], ["Esc", "Clear the selection"], ["⌘K", "Cut selected clip at playhead"], ["⇧⌘K", "Cut all tracks at playhead"],
  ["⌘L", "Link / unlink video and its audio"], ["⌫", "Delete"], ["⌥⌫ / ⇧⌫", "Ripple delete (close the gap)"], ["Click empty space between clips, then ⌫", "Close that gap"], ["S", "Snapping on/off"],
  ["T", "Add title"], ["M", "Add marker at playhead"], ["⇧M", "Jump to next marker"], ["Space", "Play / pause"], ["⌘F", "Full-screen viewer (Esc to leave)"], ["← →", "One frame (⇧ one second)"], ["Home / End", "Start / end"],
  ["= / -", "Zoom in / out"], ["\\", "Fit the sequence in view"], ["⌘C ⌘X ⌘V", "Copy, cut, paste"], ["⌘D", "Duplicate"], ["⌘Z ⇧⌘Z", "Undo / redo"], ["⌘S", "Save"], ["?", "This list"],
];

/** Premiere-style tool bar right above the tracks. */
function TimelineTools(p: {
  tool: Tool; setTool: (t: Tool) => void; selectedLinked: boolean; hasSelection: boolean; snapOn: boolean;
  onSnap: () => void; onCut: () => void; onCutAll: () => void; onLink: () => void; onRippleDelete: () => void; onAdjustment: () => void;
  onTitle: () => void; onZoom: (f: number) => void; showKeys: boolean; setShowKeys: (v: boolean) => void;
  zoom: number; setZoom: (z: number) => void; onFit: () => void; rowScale: number; setRowScale: (v: number) => void;
  canSync: boolean; onSync: () => void;
}) {
  const B = ({ on, title, onClick, disabled, children }: { on?: boolean; title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) => (
    <button title={title} aria-label={title} aria-pressed={on} disabled={disabled} onClick={onClick}
      className={`flex h-7 items-center gap-1 rounded-md px-2 text-[11px] disabled:opacity-40 ${on ? "bg-brand-600 text-white" : "text-ink-200 hover:bg-ink-700"}`}>{children}</button>
  );
  const Sep = () => <div className="mx-1 h-4 w-px bg-ink-700" />;
  return (
    <div className="relative flex flex-wrap items-center gap-0.5 border-b border-ink-700 bg-ink-900 px-2 py-1">
      {TOOLS.map((t) => (
        <B key={t.id} on={p.tool === t.id} title={`${t.name} (${t.key.toUpperCase()}): ${t.hint}`} onClick={() => p.setTool(t.id)}><t.icon className="h-3.5 w-3.5" /></B>
      ))}
      <Sep />
      <B title="Cut selected clip at playhead (⌘K)" onClick={p.onCut}><SquareSplitHorizontal className="h-3.5 w-3.5" /> Cut</B>
      <B title="Cut all tracks at playhead (⇧⌘K)" onClick={p.onCutAll}><BetweenHorizontalStart className="h-3.5 w-3.5" /> Cut all</B>
      <B title="Ripple delete: remove the clip and close the gap (⌥⌫)" disabled={!p.hasSelection} onClick={p.onRippleDelete}><Trash2 className="h-3.5 w-3.5" /> Ripple</B>
      <Sep />
      <B title={p.selectedLinked ? "Unlink video and audio (⌘L)" : "Link video and its audio (⌘L)"} disabled={!p.hasSelection} onClick={p.onLink}>
        {p.selectedLinked ? <><Unlink className="h-3.5 w-3.5" /> Unlink</> : <><Link2 className="h-3.5 w-3.5" /> Link</>}
      </B>
      <B title="Synchronize: line up the selected clips by their sound, timecode, start or end (select 2 or more)" disabled={!p.canSync} onClick={p.onSync}>
        <AudioWaveform className="h-3.5 w-3.5" /> Synchronize
      </B>
      <Sep />
      <B title="Adjustment layer at playhead: colour, LUT and effects for everything below it" onClick={p.onAdjustment}><Layers className="h-3.5 w-3.5" /> Adjustment</B>
      <B title="Title at playhead (T)" onClick={p.onTitle}><Type className="h-3.5 w-3.5" /> Title</B>
      <Sep />
      <B on={p.snapOn} title="Snapping (S)" onClick={p.onSnap}><Magnet className="h-3.5 w-3.5" /></B>
      <B title="Zoom out (-)" onClick={() => p.onZoom(1 / 1.5)}><ZoomOut className="h-3.5 w-3.5" /></B>
      {/* timeline length: zoom is logarithmic so one slider covers seconds to the whole film */}
      <input type="range" aria-label="Timeline zoom" title="Timeline zoom: drag to stretch or squeeze the timeline" className="w-24"
        min={Math.log(4)} max={Math.log(400)} step={0.01} value={Math.log(p.zoom)} onChange={(e) => p.setZoom(Math.exp(Number(e.target.value)))} />
      <B title="Zoom in (=)" onClick={() => p.onZoom(1.5)}><ZoomIn className="h-3.5 w-3.5" /></B>
      <B title="Fit the whole sequence in view (\)" onClick={p.onFit}><Maximize2 className="h-3.5 w-3.5" /> Fit</B>
      <Sep />
      <span className="px-1 text-[11px] text-ink-300" title="Make every track taller or shorter. Drag a track's bottom edge to size one track.">Track height</span>
      <input type="range" aria-label="Track height" className="w-20" min={0.6} max={2.5} step={0.05} value={p.rowScale}
        onChange={(e) => p.setRowScale(Number(e.target.value))} onDoubleClick={() => p.setRowScale(1)} />
      <div className="ml-auto" />
      <B on={p.showKeys} title="Keyboard shortcuts (?)" onClick={() => p.setShowKeys(!p.showKeys)}><Keyboard className="h-3.5 w-3.5" /> Shortcuts</B>
      {p.showKeys && (
        <div className="absolute bottom-full right-2 z-40 mb-1 w-80 rounded-lg border border-ink-700 bg-ink-900 p-3 text-[11px] shadow-xl">
          <div className="mb-2 font-semibold text-ink-100">Keyboard shortcuts (Premiere-style)</div>
          <table className="w-full"><tbody>{KEYS.map(([k, v]) => <tr key={k}><td className="py-0.5 pr-3 font-mono text-ink-100">{k}</td><td className="text-ink-300">{v}</td></tr>)}</tbody></table>
        </div>
      )}
    </div>
  );
}


type Page = "media" | "edit" | "color" | "deliver";
const PAGES: [Page, string, typeof Palette, string][] = [
  ["media", "Media", FolderOpen, "⇧2"], ["edit", "Edit", Clapperboard, "⇧4"], ["color", "Color", Palette, "⇧6"], ["deliver", "Deliver", Rocket, "⇧8"],
];
const IMPORT_ACCEPT = ".cgproj,.xml,.fcpxml,.edl,.prproj,.drp,application/json,application/xml,text/xml";

/** Page bar along the bottom, one page per stage of the job. */
function PageBar({ page, onPage }: { page: Page; onPage: (p: Page) => void }) {
  return (
    <nav aria-label="Editor pages" className="flex h-11 shrink-0 items-center justify-center gap-1 border-t border-ink-700 bg-ink-900">
      {PAGES.map(([p, label, Icon, key]) => (
        <button key={p} onClick={() => onPage(p)} aria-current={page === p ? "page" : undefined} title={`${label} page (${key})`}
          className={`flex h-9 min-w-[84px] flex-col items-center justify-center rounded-md px-3 text-[10px] ${page === p ? "bg-ink-700 text-brand-300" : "text-ink-400 hover:bg-ink-800 hover:text-ink-100"}`}>
          <Icon className="h-4 w-4" />{label}
        </button>
      ))}
    </nav>
  );
}

function Transport({ doc, playhead, playing, fps, onPlay, onStart }: { doc: Doc; playhead: number; playing: boolean; fps: number; onPlay: () => void; onStart: () => void }) {
  return (
    <div className="flex items-center justify-center gap-3 border-t border-ink-800 bg-ink-900 py-1.5">
      <Button size="sm" variant="ghost" onClick={onStart} aria-label="Go to start">|◀</Button>
      <Button size="sm" variant="secondary" onClick={onPlay} aria-label={playing ? "Pause" : "Play"}>{playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}</Button>
      <span className="font-mono text-xs text-ink-300"><LiveTimecode playhead={playhead} playing={playing} fps={fps} /> / {timecode(docDuration(doc), fps)}</span>
    </div>
  );
}

/** Bring an edit in from Premiere Pro / DaVinci Resolve / Final Cut, or send this one out. */
function ExchangeCard({ timelineId, report, onImport, onClearReport }: { timelineId: string; report: any; onImport: (f: File) => Promise<any>; onClearReport: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid gap-4 border-t border-ink-700 bg-ink-900 p-4 text-xs md:grid-cols-2">
      <div className="space-y-2">
        <div className="text-sm font-semibold text-ink-100">Open an edit from Premiere Pro or DaVinci Resolve</div>
        <ol className="list-decimal space-y-0.5 pl-4 text-ink-300">
          <li>Upload the same video files to this project (left).</li>
          <li><b>Premiere Pro:</b> select the sequence → File → Export → Final Cut Pro XML.<br /><b>DaVinci Resolve:</b> File → Export → Timeline → FCP 7 XML or FCPXML. EDL works too.</li>
          <li>Import that file here. Clips are matched to your uploads by file name.</li>
        </ol>
        <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-white hover:bg-brand-500 ${busy ? "opacity-60" : ""}`}>
          <FileUp className="h-3.5 w-3.5" /> {busy ? "Importing…" : "Import timeline (.xml, .fcpxml, .edl)"}
          <input type="file" accept={IMPORT_ACCEPT} className="hidden" disabled={busy} onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; setBusy(true); try { await onImport(f); } finally { setBusy(false); } }} />
        </label>
        {report && (
          <div role="status" className="rounded-lg border border-ink-700 p-2">
            <div className="flex justify-between"><span className="font-medium text-emerald-300">Imported {report.clips} clip(s) from {report.name}</span><button className="text-ink-400" onClick={onClearReport} aria-label="Dismiss">×</button></div>
            {report.missing?.length > 0 && (
              <div className="mt-1 text-amber-300">Not uploaded yet, so left out: {report.missing.map((m: any) => `${m.file} (${m.clips})`).join(", ")}. Upload them and import the file again.</div>
            )}
            {report.warnings?.map((w: string, i: number) => <div key={i} className="mt-1 text-ink-400">{w}</div>)}
          </div>
        )}
      </div>
      <div className="space-y-2">
        <div className="text-sm font-semibold text-ink-100">Send this edit to Premiere Pro or DaVinci Resolve</div>
        <p className="text-ink-300">The file points at the original videos on this computer, so the other editor opens them directly. Titles, adjustment layers and grades stay in CoreGrow.</p>
        <div className="flex flex-wrap gap-2">
          <a className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 hover:border-brand-400" href={`${API_URL}/timelines/${timelineId}/export?format=xml`}><FileDown className="h-3.5 w-3.5" /> FCP 7 XML (Premiere, Resolve)</a>
          <a className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 hover:border-brand-400" href={`${API_URL}/timelines/${timelineId}/export?format=edl`}><FileDown className="h-3.5 w-3.5" /> EDL (one video track)</a>
        </div>
        <p className="text-ink-400">Premiere: File → Import the .xml. Resolve: File → Import → Timeline. Save first so the latest changes are included.</p>
      </div>
    </div>
  );
}

type PanelId = "media" | "effects" | "text" | "stickers" | "captions" | "transcript" | "ai";
const PANELS: { id: PanelId; label: string; title: string; hint: string; icon: typeof FolderOpen }[] = [
  { id: "media", label: "Media", title: "Media", hint: "Your footage, music and pictures", icon: FolderOpen },
  { id: "effects", label: "Effects", title: "Effects & transitions", hint: "Transitions, colour looks and video effects", icon: Sparkles },
  { id: "text", label: "Text", title: "Text & titles", hint: "Titles, templates, animations and fonts", icon: Type },
  { id: "stickers", label: "Stickers", title: "Stickers, shapes & emoji", hint: "Call-to-action stickers, shapes and emoji", icon: Smile },
  { id: "captions", label: "Captions", title: "Captions", hint: "Subtitles for the whole video and how they look", icon: Subtitles },
  { id: "transcript", label: "Transcript", title: "Transcript · edit by text", hint: "Edit the video by editing its words", icon: FileText },
  { id: "ai", label: "AI edit", title: "AI editor", hint: "Auto edit, footage feedback and AI captions", icon: Wand2 },
];
