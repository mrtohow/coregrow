"use client";
import clsx from "clsx";
import { Eye, EyeOff, Link2, Lock, Unlock, Volume2, VolumeX } from "lucide-react";
import { DragEvent, PointerEvent as RPointerEvent, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { Clip, Doc, dur, end, expandSelection, gapAt, linkedIds, moveClip, moveClips, rateStretch, rippleTrim, rollEdit, selectForward, slipClip, snap, speedOf, Track, trimClip, updateGroup, MARKER_COLOURS, removeMarker, updateMarker } from "@/lib/cgproj";
import { tc } from "@/lib/format";
import { useLivePlayhead } from "@/lib/playclock";

export const MEDIA_MIME = "application/x-coregrow-media";
const HEAD = 176;
const ROW: Record<Track["kind"], number> = { video: 58, graphics: 48, audio: 56, text: 34, adjustment: 34 };
const COLOR: Record<Track["kind"], string> = {
  video: "bg-brand-600/80 border-brand-400", graphics: "bg-sky-700/80 border-sky-300", audio: "bg-emerald-800/80 border-emerald-400",
  text: "bg-violet-700/70 border-violet-400", adjustment: "bg-amber-700/60 border-amber-300",
};
const KIND_LABEL: Record<Track["kind"], string> = { video: "Video", graphics: "Graphics", audio: "Audio", text: "Titles", adjustment: "Adjust" };

// ---- waveform cache (peaks are 0-255 at `rate` per second of source)
const waves: Record<string, Promise<{ rate: number; peaks: number[] } | null>> = {};
function loadWave(id: string) {
  waves[id] ||= api<{ rate: number; peaks: number[] }>(`/media/${id}/waveform`).catch(() => null);
  return waves[id];
}

function Waveform({ clip, mediaId, width, height }: { clip: Clip; mediaId: string; width: number; height: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [data, setData] = useState<{ rate: number; peaks: number[] } | null>(null);
  useEffect(() => { let live = true; loadWave(mediaId).then((d) => live && setData(d)); return () => { live = false; }; }, [mediaId]);
  useEffect(() => {
    const cv = ref.current;
    if (!cv || !data) return;
    const w = Math.max(1, Math.min(4000, Math.round(width)));
    cv.width = w; cv.height = height;
    const ctx = cv.getContext("2d")!;
    ctx.clearRect(0, 0, w, height);
    const { rate, peaks } = data;
    const max = Math.max(8, ...peaks);  // normalise so quiet recordings are still visible
    const vol = Math.min(2, clip.props.volume * Math.pow(10, (clip.props.gain_db || 0) / 20));
    ctx.fillStyle = "rgba(167, 243, 208, 0.85)";
    const src0 = clip.in_point, srcLen = clip.out_point - clip.in_point;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((src0 + (x / w) * srcLen) * rate);
      const b = Math.max(a + 1, Math.floor((src0 + ((x + 1) / w) * srcLen) * rate));
      let p = 0;
      for (let i = a; i < b && i < peaks.length; i++) p = Math.max(p, peaks[i]);
      const h = Math.min(1, (p / max) * vol) * (height / 2 - 1);
      ctx.fillRect(x, height / 2 - h, 1, Math.max(1, h * 2));
    }
  }, [data, width, height, clip.in_point, clip.out_point, clip.props.volume, clip.props.gain_db]);
  return <canvas ref={ref} className="pointer-events-none absolute inset-x-0 bottom-0" style={{ height, width: "100%" }} />;
}

export type Gap = { trackId: string; start: number; end: number };
/** Editing tools, with Premiere Pro's keys: V select, A track select forward, B ripple, N rolling, R rate stretch,
 *  Y slip, C razor, H hand, Z zoom. */
export type Tool = "select" | "forward" | "ripple" | "roll" | "rate" | "slip" | "razor" | "hand" | "zoom";
const CURSOR: Record<Tool, string> = { select: "cursor-grab active:cursor-grabbing", forward: "cursor-e-resize", ripple: "cursor-pointer", roll: "cursor-pointer",
  rate: "cursor-pointer", slip: "cursor-ew-resize", razor: "cursor-crosshair", hand: "cursor-grab active:cursor-grabbing", zoom: "cursor-zoom-in" };
const EDGE_TOOLS: Tool[] = ["select", "ripple", "roll", "rate"];
const EDGE_TITLE: Record<string, string> = { select: "Drag to trim", ripple: "Ripple edit: trim and move everything after it",
  roll: "Rolling edit: move the cut between this clip and the next", rate: "Rate stretch: drag to change the speed" };
type Props = {
  doc: Doc; media: Record<string, any>; zoom: number; playhead: number; playing?: boolean; selected: string | null; selectedTrack: string | null;
  /** every selected clip (box select, ⇧/⌘-click, ⌘A); `selected` is the one shown in Effect Controls */
  selection: string[]; onSelectMany: (ids: string[]) => void;
  fpsNum: number; snapOn: boolean; tool?: Tool; onRazor?: (clipId: string, t: number) => void;
  onChange: (d: Doc, commit?: boolean) => void; onSelect: (id: string | null) => void; onSelectTrack: (id: string | null) => void;
  onSeek: (t: number) => void; onDropMedia: (mediaId: string, at: number, trackId: string | null, newTrack?: boolean) => void;
  /** files dragged in from Finder/Explorer: uploaded, then placed at `at` (on new tracks when `newTrack`) */
  onDropFiles?: (dt: DataTransfer, at: number, trackId: string | null, newTrack: boolean) => void;
  /** the empty space clicked on a track (Delete closes it) */
  gap?: Gap | null; onSelectGap?: (g: Gap | null) => void;
  /** Zoom tool: the new zoom level */
  onZoomTo?: (z: number) => void;
  /** track height multiplier (the Track height slider) */
  rowScale?: number;
};

// heights you drag on single tracks, remembered on this computer
const HKEY = "cg-track-heights";
const loadHeights = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(HKEY) || "{}"); } catch { return {}; } };

export function Timeline({ doc, media, zoom, playhead, playing = false, selected, selectedTrack, selection, onSelectMany, fpsNum, snapOn, tool = "select", onRazor, onChange, onSelect, onSelectTrack, onSeek, onDropMedia, onDropFiles, gap = null, onSelectGap, onZoomTo, rowScale = 1 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const total = Math.max(30, ...doc.tracks.flatMap((t) => t.clips.map(end))) + 10;
  const width = total * zoom;
  const drag = useRef<{ id: string; mode: "move" | "in" | "out" | "slip"; x0: number; base: Doc; start0: number; group?: string[]; tool: Tool } | null>(null);
  // Hand tool: drag to scroll; Zoom tool: keep the clicked time under the pointer
  const pan = useRef<{ x0: number; y0: number; l0: number; t0: number } | null>(null);
  const zoomAnchor = useRef<{ t: number; x: number } | null>(null);
  useLayoutEffect(() => {
    const a = zoomAnchor.current, el = ref.current;
    if (!a || !el) return;
    zoomAnchor.current = null;
    el.scrollLeft = Math.max(0, HEAD + a.t * zoom - a.x);
  }, [zoom]);
  /** Hand, zoom and track-select-forward work anywhere on the tracks, before anything else sees the click. */
  function toolDown(e: RPointerEvent) {
    if (e.button !== 0 || !ref.current) return;
    const el = ref.current;
    if ((e.target as HTMLElement).closest("button,input,select,[data-head]")) return;
    if (tool === "hand") {
      e.stopPropagation(); e.preventDefault();
      el.setPointerCapture(e.pointerId);
      pan.current = { x0: e.clientX, y0: e.clientY, l0: el.scrollLeft, t0: el.scrollTop };
    } else if (tool === "zoom" && onZoomTo) {
      e.stopPropagation(); e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAnchor.current = { t: timeAt(e.clientX), x: e.clientX - r.left };
      onZoomTo(Math.min(400, Math.max(4, zoom * (e.altKey ? 1 / 1.5 : 1.5))));
    } else if (tool === "forward") {
      const lane = (e.target as HTMLElement).closest("[data-lane]") as HTMLElement | null;
      if (!lane) return;
      e.stopPropagation(); e.preventDefault();
      const clipEl = (e.target as HTMLElement).closest("[data-clip]") as HTMLElement | null;
      const c = clipEl ? doc.tracks.flatMap((t) => t.clips).find((x) => x.id === clipEl.dataset.clip) : null;
      const at = c ? c.start : timeAt(e.clientX);
      onSelectGap?.(null);
      const ids = selectForward(doc, at, e.shiftKey ? lane.dataset.lane : null);
      onSelectMany(ids);
      // and drag them all straight away, like Premiere
      const lead = c && ids.includes(c.id) ? c : doc.tracks.flatMap((t) => t.clips).filter((x) => ids.includes(x.id)).sort((x, y) => x.start - y.start)[0];
      if (lead) {
        el.setPointerCapture(e.pointerId);
        drag.current = { id: lead.id, mode: "move", x0: e.clientX, base: doc, start0: lead.start, group: ids, tool };
      }
    }
  }
  // dragging the playhead (ruler or the red line) and drawing a selection box on empty track space
  const scrub = useRef(false);
  const box = useRef<{ x0: number; y0: number; add: string[]; moved: boolean; trackId?: string } | null>(null);
  const [boxRect, setBoxRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const contentXY = (e: { clientX: number; clientY: number }) => {
    const r = ref.current!.getBoundingClientRect();
    return { x: e.clientX - r.left + ref.current!.scrollLeft, y: e.clientY - r.top + ref.current!.scrollTop };
  };
  function startScrub(e: RPointerEvent) {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    scrub.current = true;
    onSeek(snapScrub(timeAt(e.clientX), e.shiftKey));
  }
  // ⇧ while scrubbing snaps the playhead to clip edges and markers
  const snapScrub = (t: number, on: boolean) => (on ? snap(doc, t, 10 / zoom, undefined, (doc.markers || []).map((m) => m.t)) : t);
  function startBox(e: RPointerEvent, trackId?: string) {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const add = e.shiftKey || e.metaKey || e.ctrlKey ? selection : [];
    const p0 = contentXY(e);
    box.current = { x0: p0.x, y0: p0.y, add, moved: false, trackId };
  }
  function moveBox(e: RPointerEvent) {
    const b = box.current;
    if (!b) return false;
    const p = contentXY(e);
    if (!b.moved && Math.hypot(p.x - b.x0, p.y - b.y0) < 4) return true;
    b.moved = true;
    const rect = { x: Math.min(p.x, b.x0), y: Math.min(p.y, b.y0), w: Math.abs(p.x - b.x0), h: Math.abs(p.y - b.y0) };
    setBoxRect(rect);
    // hit-test against the clips on screen
    const cr = ref.current!.getBoundingClientRect();
    const sx = ref.current!.scrollLeft, sy = ref.current!.scrollTop;
    const hits: string[] = [];
    ref.current!.querySelectorAll<HTMLElement>("[data-clip]").forEach((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left - cr.left + sx, y = r.top - cr.top + sy;
      if (x < rect.x + rect.w && x + r.width > rect.x && y < rect.y + rect.h && y + r.height > rect.y) hits.push(el.dataset.clip!);
    });
    onSelectMany([...new Set([...b.add, ...hits])]);
    return true;
  }
  function endBox(e: RPointerEvent) {
    const b = box.current;
    if (!b) return false;
    box.current = null;
    setBoxRect(null);
    if (!b.moved) {  // a plain click on empty space: move the playhead there and clear the selection
      const t = timeAt(e.clientX);
      if (!b.add.length) onSelect(null);
      // between two clips: select that empty space, so Delete closes it (like Premiere Pro)
      const tr = b.trackId ? doc.tracks.find((x) => x.id === b.trackId) : null;
      const g = tr && !tr.locked && tool === "select" ? gapAt(tr, t) : null;
      onSelectGap?.(g && tr ? { trackId: tr.id, ...g } : null);
      onSeek(t);
    } else onSelectGap?.(null);
    return true;
  }
  const [dropAt, setDropAt] = useState<{ t: number; track: string | null; newTrack?: boolean } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [markerEdit, setMarkerEdit] = useState<number | null>(null);
  const linkedSel = selected ? linkedIds(doc, selected) : [];
  const [heights, setHeights] = useState<Record<string, number>>({});
  useEffect(() => setHeights(loadHeights()), []);
  const rowH = (t: Track) => Math.round((heights[t.id] || ROW[t.kind]) * rowScale);
  const resize = useRef<{ id: string; y0: number; h0: number } | null>(null);
  function startResize(e: RPointerEvent, t: Track) {
    e.stopPropagation();
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    resize.current = { id: t.id, y0: e.clientY, h0: heights[t.id] || ROW[t.kind] };
  }
  function moveResize(e: RPointerEvent) {
    const r = resize.current;
    if (!r) return false;
    const h = Math.min(240, Math.max(24, r.h0 + (e.clientY - r.y0) / rowScale));
    setHeights((x) => ({ ...x, [r.id]: Math.round(h) }));
    return true;
  }
  function endResize() {
    if (!resize.current) return false;
    resize.current = null;
    setHeights((x) => { try { localStorage.setItem(HKEY, JSON.stringify(x)); } catch {} return x; });
    return true;
  }
  // like Premiere: picture tracks on top (highest layer first), sound tracks underneath (A1 first)
  const visualTracks = doc.tracks.filter((t) => t.kind !== "audio").reverse();
  const audioTracks = doc.tracks.filter((t) => t.kind === "audio");

  const timeAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, (clientX - r.left + ref.current!.scrollLeft - HEAD) / zoom);
  };
  const snapT = (t: number, ignore?: string | string[]) => (snapOn ? snap(doc, t, 8 / zoom, ignore, [playhead]) : t);

  function onPointerDown(e: RPointerEvent, id: string, mode: "move" | "in" | "out" | "slip", start0: number) {
    e.stopPropagation();
    if (mode === "move" && (tool === "ripple" || tool === "roll" || tool === "rate")) { onSelect(id); return; }  // these tools work on the edges
    if (mode === "move" && (e.shiftKey || e.metaKey || e.ctrlKey)) {  // add to / remove from the selection
      const ids = linkedIds(doc, id);
      onSelectMany(selection.includes(id) ? selection.filter((x) => !ids.includes(x)) : [...selection, id]);
      return;
    }
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const group = mode === "move" && selection.length > 1 && selection.includes(id) ? selection : undefined;
    if (group) onSelectMany(group); else onSelect(id);
    drag.current = { id, mode, x0: e.clientX, base: doc, start0, group: mode === "slip" ? undefined : group, tool };
  }
  function onPointerMove(e: RPointerEvent) {
    if (moveResize(e)) return;
    if (pan.current && ref.current) {
      ref.current.scrollLeft = pan.current.l0 - (e.clientX - pan.current.x0);
      ref.current.scrollTop = pan.current.t0 - (e.clientY - pan.current.y0);
      return;
    }
    if (scrub.current) { onSeek(snapScrub(timeAt(e.clientX), e.shiftKey)); return; }
    if (moveBox(e)) return;
    const d = drag.current;
    if (!d) return;
    const dt = (e.clientX - d.x0) / zoom;
    if (d.group) {  // several clips: all move by the same time, each on its own track
      const ign = expandSelection(d.base, d.group);
      const raw = d.start0 + dt;
      const s = snapOn ? snap(d.base, raw, 8 / zoom, ign, [playhead, ...(d.base.markers || []).map((x) => x.t)]) : raw;
      onChange(moveClips(d.base, d.group, s - d.start0), false);
      return;
    }
    if (d.mode === "move") {
      const raw = d.start0 + dt;
      const s = snapOn ? snap(d.base, raw, 8 / zoom, linkedIds(d.base, d.id), [playhead, ...(d.base.markers || []).map((x) => x.t)]) : raw;
      const el = document.elementsFromPoint(e.clientX, e.clientY).find((x) => (x as HTMLElement).dataset?.lane) as HTMLElement | undefined;
      onChange(moveClip(d.base, d.id, s, el?.dataset.lane), false);
    } else {
      const f = d.base.tracks.flatMap((t) => t.clips).find((c) => c.id === d.id)!;
      const maxOf = (mid: string | null) => { const m = mid ? media[mid] : null; return m?.kind === "image" ? null : m?.duration_s; };
      const maxOut = f.props.freeze ? null : maxOf(f.media_id);
      if (d.mode === "slip") { onChange(slipClip(d.base, d.id, dt, maxOut), false); return; }
      const edge = d.mode as "in" | "out";
      if (d.tool === "ripple") onChange(rippleTrim(d.base, d.id, edge, dt, maxOut), false);
      else if (d.tool === "roll") onChange(rollEdit(d.base, d.id, edge, dt, maxOf), false);
      else if (d.tool === "rate") onChange(rateStretch(d.base, d.id, edge, dt), false);
      else onChange(trimClip(d.base, d.id, edge, dt, maxOut), false);
    }
  }
  function onPointerUp(e: RPointerEvent) {
    if (endResize()) return;
    if (pan.current) { pan.current = null; return; }
    if (scrub.current) { scrub.current = false; return; }
    if (endBox(e)) return;
    if (drag.current) onChange(doc, true);
    drag.current = null;
  }

  // ---- drag & drop from the media panel
  const isFiles = (e: DragEvent) => !!onDropFiles && Array.from(e.dataTransfer.types).includes("Files");
  const accepts = (e: DragEvent) => Array.from(e.dataTransfer.types).includes(MEDIA_MIME) || isFiles(e);
  function laneDragOver(e: DragEvent, trackId: string | null, newTrack = false) {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();  // the editor's "upload to Media" banner is for drops outside the timeline
    e.dataTransfer.dropEffect = "copy";
    setDropAt({ t: snapT(timeAt(e.clientX)), track: trackId, newTrack });
  }
  function laneDrop(e: DragEvent, trackId: string | null, newTrack = false) {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropAt(null);
    const at = snapT(timeAt(e.clientX));
    if (isFiles(e)) { onDropFiles!(e.dataTransfer, at, trackId, newTrack); return; }
    const id = e.dataTransfer.getData(MEDIA_MIME);
    if (id) onDropMedia(id, at, trackId, newTrack);
  }

  const setTrack = (t: Track, patch: Partial<Track>) => onChange(updateGroup(doc, t.id, patch), true);

  const ticks = [];
  const step = zoom > 120 ? 1 : zoom > 40 ? 5 : zoom > 15 ? 10 : 30;
  for (let s = 0; s <= total; s += step) ticks.push(s);
  const anySolo = (k: "audio" | "visual") => doc.tracks.some((t) => t.solo && (k === "audio" ? t.kind === "audio" : t.kind !== "audio"));

  return (
    <div ref={ref} className="relative h-full select-none overflow-auto bg-ink-950" onPointerDownCapture={toolDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
      onDragOver={(e) => laneDragOver(e, null)} onDrop={(e) => laneDrop(e, null)} onDragLeave={(e) => { if (e.currentTarget === e.target) setDropAt(null); }}>
      <div style={{ width: width + HEAD }} className="relative min-h-full">
        {/* ruler */}
        <div className="sticky top-0 z-20 flex h-7 border-b border-ink-700 bg-ink-900" onPointerDown={startScrub}
          title="Click or drag to move the playhead (hold ⇧ to snap to clip edges and markers)">
          <div className="sticky left-0 z-10 shrink-0 border-r border-ink-700 bg-ink-900 px-2 py-1.5 font-mono text-[10px] text-brand-300" style={{ width: HEAD }}><LiveTime playhead={playhead} playing={playing} fps={fpsNum} /></div>
          <div className="relative flex-1 cursor-col-resize">
            {ticks.map((s) => (
              <div key={s} className="absolute top-0 h-full border-l border-ink-600 pl-1 font-mono text-[10px] text-ink-400" style={{ left: s * zoom }}>{tc(s, fpsNum).slice(0, -3)}</div>
            ))}
            {(doc.markers || []).map((mk, i) => (
              <div key={i} className="absolute top-0 z-10 flex h-full items-start" style={{ left: mk.t * zoom - 5 }}
                title={`${mk.label || "Marker"} · ${tc(mk.t, fpsNum)}\nClick: go there · Double-click: name · Right-click: change colour · ⌥-click: delete`}
                onPointerDown={(e) => { e.stopPropagation(); if (e.altKey) onChange(removeMarker(doc, i)); else onSeek(mk.t); }}
                onDoubleClick={(e) => { e.stopPropagation(); setMarkerEdit(i); }}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onChange(updateMarker(doc, i, { color: MARKER_COLOURS[(MARKER_COLOURS.indexOf(mk.color) + 1) % MARKER_COLOURS.length] })); }}>
                <div className="h-3 w-2.5 cursor-pointer rounded-b-sm" style={{ background: mk.color }} />
                {markerEdit === i ? (
                  <input autoFocus defaultValue={mk.label} className="ml-1 h-5 w-28 rounded border border-ink-600 bg-ink-850 px-1 text-[10px]" onPointerDown={(e) => e.stopPropagation()}
                    onBlur={(e) => { onChange(updateMarker(doc, i, { label: e.target.value })); setMarkerEdit(null); }}
                    onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter" || e.key === "Escape") (e.target as HTMLInputElement).blur(); }} />
                ) : mk.label ? <span className="ml-0.5 whitespace-nowrap rounded bg-ink-900/80 px-1 text-[10px]" style={{ color: mk.color }}>{mk.label}</span> : null}
              </div>
            ))}
          </div>
        </div>
        {/* tracks: picture tracks on top (top of the list = top of the picture), a divider, then audio tracks */}
        {[...visualTracks, ...audioTracks].map((t, i) => {
          const firstAudio = t.kind === "audio" && i === visualTracks.length && visualTracks.length > 0;
          const dim = t.hidden || t.muted || (t.kind === "audio" ? anySolo("audio") && !t.solo : anySolo("visual") && !t.solo && t.kind !== "text" && t.kind !== "adjustment");
          return (
            <div key={t.id} className={clsx("relative flex border-b border-ink-800", firstAudio && "border-t-4 border-t-ink-600", selectedTrack === t.id && "bg-ink-900/60")} style={{ height: rowH(t) }}>
              {/* drag the bottom edge of a track to make it taller or shorter */}
              <div title="Drag to resize this track" onPointerDown={(e) => startResize(e, t)}
                className="absolute inset-x-0 -bottom-1 z-20 h-2 cursor-row-resize hover:bg-brand-500/40" />
              <div data-head className={clsx("sticky left-0 z-10 flex shrink-0 flex-col justify-center gap-0.5 border-r border-ink-700 bg-ink-900 px-2 text-[11px]",
                selectedTrack === t.id && "bg-ink-800")} style={{ width: HEAD }} onClick={() => onSelectTrack(t.id)}>
                <div className="flex items-center gap-1">
                  {renaming === t.id ? (
                    <input autoFocus aria-label="Track name" defaultValue={t.name} className="w-20 rounded bg-ink-800 px-1 text-[11px]"
                      onBlur={(e) => { onChange({ ...doc, tracks: doc.tracks.map((x) => (x.id === t.id ? { ...x, name: e.target.value.slice(0, 40) || x.name } : x)) }, true); setRenaming(null); }}
                      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setRenaming(null); }} />
                  ) : (
                    <span className="flex-1 truncate font-medium text-ink-100" title="Double-click to rename" onDoubleClick={() => setRenaming(t.id)}>{t.name}</span>
                  )}
                  <span className="rounded bg-ink-800 px-1 text-[9px] uppercase text-ink-400">{KIND_LABEL[t.kind]}</span>
                </div>
                <div className="flex items-center gap-0.5">
                  {t.kind === "audio" ? (
                    <button aria-label={t.muted ? "Unmute track" : "Mute track"} title="Mute" className={clsx("rounded p-0.5 hover:bg-ink-700", t.muted ? "text-red-300" : "text-ink-300")}
                      onClick={(e) => { e.stopPropagation(); setTrack(t, { muted: !t.muted }); }}>
                      {t.muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                    </button>
                  ) : (
                    <button aria-label={t.hidden ? "Show track" : "Hide track"} title="Hide / show" className={clsx("rounded p-0.5 hover:bg-ink-700", t.hidden ? "text-red-300" : "text-ink-300")}
                      onClick={(e) => { e.stopPropagation(); setTrack(t, { hidden: !t.hidden }); }}>
                      {t.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  )}
                  {(t.kind === "audio" || t.kind === "video" || t.kind === "graphics") && (
                    <button aria-label={t.solo ? "Unsolo track" : "Solo track"} title="Solo" className={clsx("h-5 w-5 rounded text-[10px] font-bold hover:bg-ink-700", t.solo ? "bg-amber-400 text-ink-950" : "text-ink-300")}
                      onClick={(e) => { e.stopPropagation(); setTrack(t, { solo: !t.solo }); }}>S</button>
                  )}
                  <button aria-label={t.locked ? "Unlock track" : "Lock track"} title="Lock" className={clsx("rounded p-0.5 hover:bg-ink-700", t.locked ? "text-amber-300" : "text-ink-300")}
                    onClick={(e) => { e.stopPropagation(); setTrack(t, { locked: !t.locked }); }}>
                    {t.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                  </button>
                  {t.group && <span className="ml-auto truncate rounded bg-brand-900/60 px-1 text-[9px] text-brand-200" title="Group: changes apply to the whole group">{t.group}</span>}
                  {t.kind === "audio" && t.role === "dialogue" && <span className="ml-auto rounded bg-emerald-900 px-1 text-[9px] text-emerald-200">dialogue</span>}
                  {t.kind === "audio" && t.duck && <span className="ml-auto rounded bg-ink-800 px-1 text-[9px] text-ink-300">ducked</span>}
                </div>
              </div>
              <div data-lane={t.id} className={clsx("relative flex-1", dim && "opacity-40", dropAt?.track === t.id && "bg-brand-500/10")}
                onPointerDown={(e) => { if (e.target === e.currentTarget) startBox(e, t.id); }}
                onDragOver={(e) => { e.stopPropagation(); laneDragOver(e, t.id); }} onDrop={(e) => laneDrop(e, t.id)}>
                {gap?.trackId === t.id && (
                  <div className="pointer-events-none absolute top-1 bottom-1 rounded-md border-2 border-dashed border-white/80 bg-white/15"
                    style={{ left: gap.start * zoom, width: (gap.end - gap.start) * zoom }} title="Empty space: press Delete to close it" />
                )}
                {t.clips.map((c) => {
                  const m = c.media_id ? media[c.media_id] : null;
                  const tr = t.transitions.find((x) => x.from_clip === c.id);
                  const w = Math.max(4, dur(c) * zoom);
                  const sp = speedOf(c);
                  return (
                    <div key={c.id} data-lane={t.id} data-clip={c.id}
                      className={clsx("absolute top-1 bottom-1 overflow-hidden rounded-md border text-[10px] text-white shadow", CURSOR[tool], COLOR[t.kind],
                        selected === c.id || selection.includes(c.id) ? "ring-2 ring-white" : linkedSel.includes(c.id) && "ring-1 ring-white/60",
                        selection.length > 1 && selection.includes(c.id) && "brightness-125", t.locked && "cursor-not-allowed opacity-70")}
                      style={{ left: c.start * zoom, width: w }}
                      onPointerDown={(e) => {
                        if (t.locked) return;
                        if (tool === "razor" && onRazor) { e.stopPropagation(); onRazor(c.id, snapT(timeAt(e.clientX))); return; }
                        onPointerDown(e, c.id, tool === "slip" ? "slip" : "move", c.start);
                      }}
                      title={m?.filename || c.props.text || c.props.label || ""}>
                      {VISUAL_KIND(t.kind) && m?.thumbnail_url && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={m.thumbnail_url} alt="" className="pointer-events-none absolute inset-y-0 left-0 h-full opacity-40" />
                      )}
                      {t.kind === "audio" && m && m.has_waveform && <Waveform clip={c} mediaId={m.id} width={w} height={Math.max(8, rowH(t) - 22)} />}
                      <div className="pointer-events-none relative flex items-center gap-1 truncate px-2 pt-0.5 font-medium">
                        {c.link && <Link2 className="h-3 w-3 shrink-0 text-white/80" aria-label="linked" />}
                        {sp !== 1 && <span className="rounded bg-black/40 px-1 text-[9px]">{sp}×</span>}
                        {c.props.mask && <span className="rounded bg-black/40 px-1 text-[9px]">mask</span>}
                        <span className="truncate">{c.props.text || c.props.label || m?.filename || "missing media"}</span>
                      </div>
                      {tr && <div className="pointer-events-none absolute right-0 top-0 h-full bg-gradient-to-r from-transparent to-white/40" style={{ width: tr.duration * zoom }} />}
                      {!t.locked && EDGE_TOOLS.includes(tool) && <>
                        <div className={clsx("absolute inset-y-0 left-0 cursor-ew-resize hover:bg-white/30", tool === "select" ? "w-2" : "w-3 bg-yellow-300/25")} title={EDGE_TITLE[tool]} onPointerDown={(e) => onPointerDown(e, c.id, "in", c.start)} />
                        <div className={clsx("absolute inset-y-0 right-0 cursor-ew-resize hover:bg-white/30", tool === "select" ? "w-2" : "w-3 bg-yellow-300/25")} title={EDGE_TITLE[tool]} onPointerDown={(e) => onPointerDown(e, c.id, "out", c.start)} />
                      </>}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        {/* drop zone: dropping here always creates new tracks */}
        <div className={clsx("flex h-12 border-b border-dashed border-ink-700", dropAt?.newTrack && "bg-brand-500/10")}
          onDragOver={(e) => laneDragOver(e, null, true)} onDrop={(e) => laneDrop(e, null, true)}>
          <div className="sticky left-0 z-10 flex shrink-0 items-center border-r border-ink-700 bg-ink-900 px-2 text-[10px] text-ink-400" style={{ width: HEAD }}>
            {doc.tracks.length ? "Drop here for new tracks" : "Drag media here"}
          </div>
          <div className="flex flex-1 items-center px-3 text-[11px] text-ink-500">{!doc.tracks.length ? "Drag clips from the media panel or video files from Finder — video, audio and title tracks are created automatically." : "Files and clips dropped here always open new tracks"}</div>
        </div>
        {/* captions lane */}
        {doc.captions.length > 0 && (
          <div className="flex h-6 border-b border-ink-800">
            <div className="sticky left-0 z-10 shrink-0 border-r border-ink-700 bg-ink-900 px-2 py-1 text-[11px] text-ink-300" style={{ width: HEAD }}>Captions</div>
            <div className="relative flex-1">
              {doc.captions.map((c, i) => <div key={i} className="absolute top-1 bottom-1 truncate rounded bg-amber-600/60 px-1 text-[9px]" style={{ left: c.start * zoom, width: (c.end - c.start) * zoom }}>{c.text}</div>)}
            </div>
          </div>
        )}
        {/* drop position */}
        {dropAt && <div className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-brand-400" style={{ left: HEAD + dropAt.t * zoom }} />}
        {/* markers: a faint line down through the tracks */}
        {(doc.markers || []).map((mk, i) => (
          <div key={i} className="pointer-events-none absolute top-7 bottom-0 z-20 w-px opacity-40" style={{ left: HEAD + mk.t * zoom, background: mk.color }} />
        ))}
        {/* selection box */}
        {boxRect && <div className="pointer-events-none absolute z-40 rounded-sm border border-brand-300 bg-brand-400/15"
          style={{ left: boxRect.x, top: boxRect.y, width: boxRect.w, height: boxRect.h }} />}
        {/* playhead: drag its head or the line itself */}
        <LiveLine playhead={playhead} playing={playing} zoom={zoom}>
          <div className="pointer-events-auto absolute -left-2 top-0 flex h-7 w-4 cursor-ew-resize justify-center" onPointerDown={startScrub} title="Drag to move the playhead">
            <div className="mt-0.5 h-3.5 w-3 rounded-b-[3px] bg-red-500 shadow" style={{ clipPath: "polygon(0 0,100% 0,100% 60%,50% 100%,0 60%)" }} />
          </div>
          {tool === "select" && <div className="pointer-events-auto absolute -left-[2px] top-7 bottom-0 w-[5px] cursor-ew-resize" onPointerDown={startScrub} />}
        </LiveLine>
      </div>
    </div>
  );
}

/** The red line and the ruler's timecode follow the playback clock every frame on their own, so the rest of
 *  the timeline doesn't redraw while playing. */
function LiveLine({ playhead, playing, zoom, children }: { playhead: number; playing: boolean; zoom: number; children: ReactNode }) {
  const t = useLivePlayhead(playhead, playing);
  return <div className="pointer-events-none absolute top-0 bottom-0 z-30 w-px bg-red-500" style={{ left: HEAD + t * zoom }}>{children}</div>;
}

function LiveTime({ playhead, playing, fps }: { playhead: number; playing: boolean; fps: number }) {
  return <>{tc(useLivePlayhead(playhead, playing), fps)}</>;
}

const VISUAL_KIND = (k: Track["kind"]) => k === "video" || k === "graphics";
