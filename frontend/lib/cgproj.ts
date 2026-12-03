// CoreGrow native project format (.cgproj v2) — mirrors backend/app/services/cgproj.py.
// Pure, immutable editing operations used by the Video Editor (unit tested in tests/).

export type Keyframe = { t: number; v: number };
/** One colour wheel: colour push (r, g, b) and master ring (y), each -1..1. */
export type Wheel = { r: number; g: number; b: number; y: number };
export type WheelName = "lift" | "gamma" | "gain" | "offset";
export type Wheels = Record<WheelName, Wheel>;
export type Grade = {
  input_profile?: string | null; exposure: number; temperature: number; tint: number; contrast: number;
  saturation: number; highlights: number; shadows: number; skin_tone: number; gamma: number; lut_id?: string | null;
  wheels: Wheels;
};
export const neutralWheel = (): Wheel => ({ r: 0, g: 0, b: 0, y: 0 });
export const neutralWheels = (): Wheels => ({ lift: neutralWheel(), gamma: neutralWheel(), gain: neutralWheel(), offset: neutralWheel() });

/** Per channel (lift, gain, exponent, offset): out = clip(clip(in·(gain−lift)+lift)^exponent + offset).
 *  Same maths as backend color.wheel_channels, so the preview matches the export. Null when neutral. */
export function wheelChannels(w: Wheels | undefined): Record<"r" | "g" | "b", [number, number, number, number]> | null {
  if (!w) return null;
  const names: WheelName[] = ["lift", "gamma", "gain", "offset"];
  if (!names.some((n) => (["r", "g", "b", "y"] as const).some((k) => Math.abs(w[n]?.[k] || 0) > 1e-4))) return null;
  const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
  const out: any = {};
  for (const ch of ["r", "g", "b"] as const) {
    const amt = (n: WheelName) => (w[n]?.y || 0) + (w[n]?.[ch] || 0);
    out[ch] = [clamp(0.5 * amt("lift"), -1, 1), clamp(1 + amt("gain"), 0, 4), Math.pow(2, -clamp(amt("gamma"), -2, 2)), clamp(0.5 * amt("offset"), -1, 1)];
  }
  return out;
}

/** Wheel puck position (x right, y up, inside the unit circle) <-> colour push, using Rec.709 colour-difference axes. */
export function puckToRgb(x: number, y: number): { r: number; g: number; b: number } {
  const k = 0.5;  // full puck = a strong push
  const cb = x * k, cr = y * k;
  const r = 1.5748 * cr, g = -0.1873 * cb - 0.4681 * cr, b = 1.8556 * cb;
  const c = (v: number) => Math.min(1, Math.max(-1, Number(v.toFixed(4))));
  return { r: c(r), g: c(g), b: c(b) };
}
export function rgbToPuck(w: Wheel): { x: number; y: number } {
  const k = 0.5;
  return { x: w.b / 1.8556 / k, y: w.r / 1.5748 / k };
}
/** How a clip sits in the sequence frame: fit = whole picture (bars), fill = cover the frame (crops), stretch = cover by distorting. */
export type Fit = "fit" | "fill" | "stretch";
export type Mask = { shape: "rectangle" | "ellipse"; x: number; y: number; w: number; h: number; feather: number; invert: boolean };
export type ClipProps = {
  opacity: number; volume: number; fade_in: number; fade_out: number;
  gain_db: number; eq: { low: number; mid: number; high: number }; noise_reduction: number; speed: number; mask: Mask | null;
  transform: { x: number; y: number; scale: number; rotation?: number; fit: Fit };
  grade: Grade; keyframes: Record<string, Keyframe[]>; text?: string | null;
  style: TitleStyle;
  label?: string | null;
  /** hold the frame at in_point for the clip's length */
  freeze?: boolean;
  /** play backwards */
  reverse?: boolean;
  /** speed ramp (2+ points); replaces `speed` when set */
  ramp?: RampPoint[];
};
/** One point of a speed ramp: `at` = fraction (0..1) of the clip's source range played so far. */
export type RampPoint = { at: number; speed: number };
/** A title's look and animation (see lib/titles.ts). Older projects may lack the newer fields. */
export type TitleStyle = {
  font: string; font_style?: string | null; size: number; color: string; box: boolean; box_color: string; box_radius: number;
  position: "top" | "center" | "bottom" | "lower_third"; align: "left" | "center" | "right"; uppercase: boolean;
  stroke: number; stroke_color: string; shadow: boolean; glow: boolean; glow_color: string;
  sub?: string | null; sub_color?: string | null; sub_scale: number; sub_font_style?: string | null;
  anim_in: "none" | "fade" | "slide_up" | "slide_down" | "slide_left" | "slide_right" | "pop" | "zoom_out" | "typewriter";
  anim_out: "none" | "fade" | "slide_up" | "slide_down" | "slide_left" | "slide_right" | "pop" | "zoom_out";
  anim_duration: number;
};
export type Effect = { type: string; params: Record<string, any>; enabled: boolean };
export type Clip = { id: string; media_id: string | null; start: number; in_point: number; out_point: number; link?: string | null; props: ClipProps; effects: Effect[] };
export type Transition = { from_clip: string; to_clip: string; type: string; duration: number };
export type TrackKind = "video" | "audio" | "text" | "graphics" | "adjustment";
export type Track = {
  id: string; kind: TrackKind; name: string; muted: boolean; locked: boolean; hidden?: boolean; solo?: boolean;
  group?: string | null; volume: number; role?: "" | "dialogue" | "music" | "sfx"; duck?: boolean; duck_amount_db?: number;
  clips: Clip[]; transitions: Transition[];
};
export type CaptionWord = { s: number; e: number; w: string };
export type Caption = { start: number; end: number; text: string; words?: CaptionWord[] };
export type CaptionPreset = "classic" | "highlight" | "word" | "box" | "karaoke";
export type CaptionStyle = {
  preset: CaptionPreset; font: string; size: number; color: string; highlight: string; outline: string; box_color: string;
  position: "bottom" | "center" | "top"; uppercase: boolean;
};
export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  preset: "classic", font: "Inter", size: 56, color: "#FFFFFF", highlight: "#FACC15", outline: "#000000", box_color: "#000000",
  position: "bottom", uppercase: false,
};
export type ExportSettings = {
  resolution: string; width?: number | null; height?: number | null; aspect: string; fps?: string | null; codec: "h264" | "hevc" | "prores";
  prores_profile: string; quality: string; bitrate_mbps?: number | null; audio_codec: string; audio_bitrate_kbps: number;
  allow_upscale: boolean; burn_captions: boolean; gpu?: boolean | null;
  /** even out the final mix: YouTube/social -14, podcast -16, broadcast -23 LUFS */
  loudness?: "off" | "youtube" | "podcast" | "broadcast";
};
export type Doc = {
  format: "cgproj"; format_version: number; project: Record<string, any>;
  timeline: { name: string; width: number; height: number; fps: string; color_space: string; version: number };
  tracks: Track[]; captions: Caption[]; export: ExportSettings; media: Record<string, any>;
  caption_style?: CaptionStyle;
  markers?: Marker[];
};
export type Marker = { t: number; label: string; color: string };
export type MediaLike = { id: string; kind: string; duration_s?: number | null; audio?: any; width?: number | null; height?: number | null; fps?: string | null; filename?: string };
export type AudioMode = "linked" | "separate" | "video_only";

export const uid = () =>
  (globalThis.crypto?.randomUUID?.() ?? "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)));

export const VISUAL: TrackKind[] = ["video", "graphics"];
export const ramped = (c: Clip) => (c.props?.ramp?.length ?? 0) >= 2 && !c.props?.freeze;
const RAMP_SUBSTEPS = 8;
const smoothstep = (u: number) => u * u * (3 - 2 * u);
/** A speed ramp as constant-speed steps [srcStart, srcEnd, speed] in source seconds from in_point.
 *  Must match backend cgproj.ramp_steps exactly, so the timeline and the export agree on lengths. */
export function rampSteps(ramp: RampPoint[], srcLen: number): [number, number, number][] {
  const pts = [...ramp].sort((a, b) => a.at - b.at);
  const out: [number, number, number][] = [];
  const add = (f0: number, f1: number, v: number) => { if (f1 - f0 > 1e-9) out.push([f0 * srcLen, f1 * srcLen, v]); };
  add(0, pts[0].at, pts[0].speed);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    if (Math.abs(a.speed - b.speed) < 1e-9) { add(a.at, b.at, a.speed); continue; }
    for (let k = 0; k < RAMP_SUBSTEPS; k++) {
      const v = a.speed + (b.speed - a.speed) * smoothstep((k + 0.5) / RAMP_SUBSTEPS);
      add(a.at + (b.at - a.at) * (k / RAMP_SUBSTEPS), a.at + (b.at - a.at) * ((k + 1) / RAMP_SUBSTEPS), v);
    }
  }
  add(pts[pts.length - 1].at, 1, pts[pts.length - 1].speed);
  return out;
}
const stepsOf = (c: Clip) => rampSteps(c.props.ramp!, c.out_point - c.in_point);
/** Length on the timeline (source length ÷ speed, or summed over a speed ramp). */
export const dur = (c: Clip) => (ramped(c) ? stepsOf(c).reduce((s, [a, b, v]) => s + (b - a) / v, 0) : (c.out_point - c.in_point) / (c.props?.speed || 1));
/** Source seconds per timeline second (the average over a ramp). */
export const speedOf = (c: Clip) => (ramped(c) ? (c.out_point - c.in_point) / dur(c) : c.props?.speed || 1);
/** Source seconds played `rel` timeline seconds into the clip, and the speed at that moment. */
export function srcAt(c: Clip, rel: number): { src: number; speed: number } {
  if (!ramped(c)) return { src: rel * (c.props?.speed || 1), speed: c.props?.speed || 1 };
  let o = 0;
  const steps = stepsOf(c);
  for (const [a, b, v] of steps) {
    const d = (b - a) / v;
    if (rel <= o + d) return { src: a + Math.max(0, rel - o) * v, speed: v };
    o += d;
  }
  const last = steps[steps.length - 1];
  return { src: last[1], speed: last[2] };
}
export const end = (c: Clip) => c.start + dur(c);
export const docDuration = (d: Doc) => Math.max(0, ...d.tracks.flatMap((t) => t.clips.map(end)));
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

export function defaultProps(): ClipProps {
  return {
    opacity: 1, volume: 1, fade_in: 0, fade_out: 0, gain_db: 0, eq: { low: 0, mid: 0, high: 0 }, noise_reduction: 0, speed: 1, mask: null,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, fit: "fit" },
    freeze: false, reverse: false,
    grade: { exposure: 0, temperature: 0, tint: 0, contrast: 0, saturation: 0, highlights: 0, shadows: 0, skin_tone: 0, gamma: 1, input_profile: null, lut_id: null, wheels: neutralWheels() },
    keyframes: {}, text: null, style: { font: "Inter", font_style: null, size: 64, color: "#FFFFFF", box: false, box_color: "#000000AA", box_radius: 12, position: "lower_third",
      align: "center", uppercase: false, stroke: 0, stroke_color: "#000000", shadow: true, glow: false, glow_color: "#22D3EE", sub: null, sub_color: null,
      sub_scale: 0.5, sub_font_style: null, anim_in: "none", anim_out: "none", anim_duration: 0.5 }, label: null,
  };
}

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

function mapTrack(d: Doc, trackId: string, fn: (t: Track) => Track): Doc {
  return { ...d, tracks: d.tracks.map((t) => (t.id === trackId ? fn(t) : t)) };
}

/** Tracks a clip of `kind` may live on (video and graphics are interchangeable picture tracks). */
export function compatible(trackKind: TrackKind, clipKind: TrackKind): boolean {
  return trackKind === clipKind || (VISUAL.includes(trackKind) && VISUAL.includes(clipKind));
}

/** Earliest gap on a track at or after `at` that fits `length` seconds. */
export function findSlot(t: Track, at: number, length: number, ignore?: string | string[]): number {
  const ign = Array.isArray(ignore) ? ignore : ignore ? [ignore] : [];
  const clips = t.clips.filter((c) => !ign.includes(c.id)).sort((a, b) => a.start - b.start);
  let pos = Math.max(0, at);
  for (const c of clips) {
    if (pos + length <= c.start + 1e-6) return pos;
    if (pos < end(c)) pos = end(c);
  }
  return pos;
}

export function fits(t: Track, start: number, length: number, ignore?: string | string[]): boolean {
  const ign = Array.isArray(ignore) ? ignore : ignore ? [ignore] : [];
  const allowed = (id: string) => t.transitions.filter((x) => x.from_clip === id || x.to_clip === id).reduce((m, x) => Math.max(m, x.duration), 0);
  return start >= 0 && t.clips.every((c) => ign.includes(c.id) || start + length <= c.start + allowed(c.id) + 1e-6 || start >= end(c) - allowed(c.id) - 1e-6);
}

// --------------------------------------------------------------------------- tracks
const PREFIX: Record<TrackKind, string> = { video: "V", audio: "A", text: "T", graphics: "G", adjustment: "FX" };

export function newTrack(d: Doc, kind: TrackKind, name?: string): Track {
  const n = d.tracks.filter((t) => t.kind === kind).length + 1;
  return { id: uid(), kind, name: name || `${PREFIX[kind]}${n}`, muted: false, locked: false, hidden: false, solo: false, group: null,
    volume: 1, role: "", duck: false, duck_amount_db: 12, clips: [], transitions: [] };
}

/** Add a track. Picture/text/adjustment tracks go on top of the picture stack; audio tracks go last. */
export function addTrack(d: Doc, kind: TrackKind, name?: string): Doc {
  const t = newTrack(d, kind, name);
  if (kind === "audio") return { ...d, tracks: [...d.tracks, t] };
  const firstAudio = d.tracks.findIndex((x) => x.kind === "audio");
  const at = firstAudio < 0 ? d.tracks.length : firstAudio;
  return { ...d, tracks: [...d.tracks.slice(0, at), t, ...d.tracks.slice(at)] };
}

function addTrackGetId(d: Doc, kind: TrackKind): [Doc, string] {
  const nd = addTrack(d, kind);
  const fresh = nd.tracks.find((t) => !d.tracks.some((o) => o.id === t.id))!;
  return [nd, fresh.id];
}

export function ensureTrack(d: Doc, kind: TrackKind): [Doc, string] {
  const t = d.tracks.find((x) => x.kind === kind);
  if (t) return [d, t.id];
  return addTrackGetId(d, kind);
}

/** First unlocked compatible track with room at exactly `at`, else a brand-new track. */
function trackWithRoom(d: Doc, kind: TrackKind, at: number, length: number, prefer?: string): [Doc, string] {
  const order = [...d.tracks].sort((a, b) => (a.id === prefer ? -1 : b.id === prefer ? 1 : 0));
  for (const t of order) {
    if (compatible(t.kind, kind) && !t.locked && fits(t, at, length)) return [d, t.id];
  }
  return addTrackGetId(d, kind);
}

export function updateTrack(d: Doc, trackId: string, patch: Partial<Track>): Doc {
  return mapTrack(d, trackId, (t) => ({ ...t, ...patch }));
}

/** Apply a change to every track in a group (or just the one track when it has no group). */
export function updateGroup(d: Doc, trackId: string, patch: Partial<Track>): Doc {
  const t = d.tracks.find((x) => x.id === trackId);
  if (!t) return d;
  if (!t.group) return updateTrack(d, trackId, patch);
  return { ...d, tracks: d.tracks.map((x) => (x.group === t.group ? { ...x, ...patch } : x)) };
}

export function moveTrack(d: Doc, trackId: string, dir: -1 | 1): Doc {
  const i = d.tracks.findIndex((t) => t.id === trackId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= d.tracks.length) return d;
  const tracks = [...d.tracks];
  [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
  return { ...d, tracks };
}

export function removeTrack(d: Doc, trackId: string): Doc {
  const t = d.tracks.find((x) => x.id === trackId);
  if (!t || t.clips.length) return d; // never silently delete clips
  return { ...d, tracks: d.tracks.filter((x) => x.id !== trackId) };
}

// --------------------------------------------------------------------------- media
function mediaLength(m: MediaLike) {
  return m.kind === "image" ? 5 : Math.max(0.1, m.duration_s || 5);
}
export const hasAudio = (m: MediaLike) => m.kind === "audio" || ((m.kind === "video" || m.kind === "render") && !!m.audio?.codec);

/**
 * Drop media onto the timeline (drag and drop). Tracks are created automatically:
 * - video/image: onto the target track if it has room at `at`, else the first picture track that does,
 *   else a new video track. Embedded audio is placed on an audio track at the *same* start (sync):
 *   "linked" moves/trims with the picture, "separate" is independent, "video_only" leaves it out.
 * - audio file: onto the target audio track if it has room, else a new audio track.
 */
export function dropMedia(d: Doc, m: MediaLike, at: number, opts: { trackId?: string; audio?: AudioMode } = {}): Doc {
  let doc = clone(d);
  const length = mediaLength(m);
  const start = Math.max(0, at);
  const target = doc.tracks.find((t) => t.id === opts.trackId);
  if (m.kind === "audio") {
    let tid: string;
    if (target && target.kind === "audio" && !target.locked && fits(target, start, length)) tid = target.id;
    else [doc, tid] = addTrackGetId(doc, "audio");
    return mapTrack(doc, tid, (t) => ({ ...t, clips: [...t.clips, mkClip(m.id, start, length)] }));
  }
  if (!["video", "image", "render"].includes(m.kind)) return d;
  let vt: string;
  const prefer = target && VISUAL.includes(target.kind) ? target.id : undefined;
  [doc, vt] = trackWithRoom(doc, "video", start, length, prefer);
  const mode = opts.audio || "linked";
  const link = hasAudio(m) && mode === "linked" ? uid() : null;
  doc = mapTrack(doc, vt, (t) => ({ ...t, clips: [...t.clips, { ...mkClip(m.id, start, length), link }] }));
  if (hasAudio(m) && mode !== "video_only") {
    let at2: string;
    [doc, at2] = trackWithRoom(doc, "audio", start, length);
    doc = mapTrack(doc, at2, (t) => ({ ...t, clips: [...t.clips, { ...mkClip(m.id, start, length), link }] }));
  }
  return doc;
}

/**
 * Several files dropped at once (e.g. from Finder onto the timeline): one after another from `at`, pictures
 * on one picture track with their sound on one audio track, sound files on one audio track. With `newTrack`
 * (dropped below the tracks) they always get fresh tracks; otherwise the track under the pointer when it has
 * room, else the first with room, else a new one.
 */
export function dropMediaGroup(d: Doc, ms: MediaLike[], at: number, opts: { trackId?: string; audio?: AudioMode; newTrack?: boolean } = {}): Doc {
  if (!ms.length) return d;
  if (ms.length === 1 && !opts.newTrack) return dropMedia(d, ms[0], at, opts);
  let doc = clone(d);
  const start = Math.max(0, at);
  const target = doc.tracks.find((t) => t.id === opts.trackId);
  const mode = opts.audio || "linked";
  const pick = (kind: TrackKind, length: number, preferOk: boolean): string => {
    let id: string;
    if (opts.newTrack) [doc, id] = addTrackGetId(doc, kind);
    else [doc, id] = trackWithRoom(doc, kind, start, length, preferOk ? target?.id : undefined);
    return id;
  };
  const pics = ms.filter((m) => ["video", "image", "render"].includes(m.kind));
  const sounds = ms.filter((m) => m.kind === "audio");
  if (pics.length) {
    const total = pics.reduce((n, m) => n + mediaLength(m), 0);
    const vt = pick("video", total, !!target && VISUAL.includes(target.kind));
    const at2 = mode !== "video_only" && pics.some(hasAudio) ? pick("audio", total, target?.kind === "audio") : null;
    let t = start;
    for (const m of pics) {
      const len = mediaLength(m);
      const link = at2 && hasAudio(m) && mode === "linked" ? uid() : null;
      doc = mapTrack(doc, vt, (tr) => ({ ...tr, clips: [...tr.clips, { ...mkClip(m.id, t, len), link }] }));
      if (at2 && hasAudio(m)) doc = mapTrack(doc, at2, (tr) => ({ ...tr, clips: [...tr.clips, { ...mkClip(m.id, t, len), link }] }));
      t += len;
    }
  }
  if (sounds.length) {
    const total = sounds.reduce((n, m) => n + mediaLength(m), 0);
    const tid = pick("audio", total, target?.kind === "audio");
    let t = start;
    for (const m of sounds) {
      const len = mediaLength(m);
      doc = mapTrack(doc, tid, (tr) => ({ ...tr, clips: [...tr.clips, mkClip(m.id, t, len)] }));
      t += len;
    }
  }
  return doc;
}

// ---------------------------------------------------------------- synchronize (like Premiere Pro)
export type SyncMethod = "audio" | "timecode" | "start" | "end";

/**
 * Move clips so they line up with a reference clip. Audio/timecode: `offset` is "reference source time −
 * this clip's source time" for the same moment (from the server). Start/end: line up the clip starts or ends.
 * Linked picture and sound move together. A clip that no longer fits on its track moves to a free track of
 * the same kind (a new one if needed). Nothing may start before 0: everything involved moves later instead.
 */
export function synchronize(d: Doc, refId: string, targets: { id: string; offset?: number | null }[], method: SyncMethod): Doc {
  const ref = findClip(d, refId);
  if (!ref) return d;
  const refGroup = new Set(linkedIds(d, refId));
  const r = ref.clip;
  const moves = new Map<string, number>();
  for (const tgt of targets) {
    const f = findClip(d, tgt.id);
    if (!f || refGroup.has(tgt.id)) continue;
    const o = f.clip;
    let ns: number;
    if (method === "start") ns = r.start;
    else if (method === "end") ns = end(r) - dur(o);
    else if (tgt.offset == null || !Number.isFinite(tgt.offset)) continue;
    else ns = r.start + (o.in_point + tgt.offset - r.in_point) / (speedOf(r) || 1);
    for (const id of linkedIds(d, tgt.id)) if (!refGroup.has(id)) moves.set(id, ns - o.start);
  }
  for (const id of [...moves.keys()]) if (findClip(d, id)!.track.locked) moves.delete(id);
  if (!moves.size) return d;
  let first = Infinity;
  for (const [id, dl] of moves) first = Math.min(first, findClip(d, id)!.clip.start + dl);
  if (first < 0) {
    for (const id of moves.keys()) moves.set(id, moves.get(id)! - first);
    for (const id of refGroup) if (!findClip(d, id)!.track.locked) moves.set(id, -first);
  }
  let doc = clone(d);
  const out: { kind: TrackKind; home: string; clip: Clip }[] = [];
  doc = { ...doc, tracks: doc.tracks.map((t) => ({
    ...t,
    clips: t.clips.filter((c) => { if (!moves.has(c.id)) return true; out.push({ kind: t.kind, home: t.id, clip: { ...c, start: c.start + moves.get(c.id)! } }); return false; }),
    // a transition stays only if both of its clips stay together
    transitions: t.transitions.filter((x) => moves.get(x.from_clip) === moves.get(x.to_clip)),
  })) };
  for (const m of out) {
    const home = doc.tracks.find((t) => t.id === m.home)!;
    let tid = m.home;
    if (!fits(home, m.clip.start, dur(m.clip))) [doc, tid] = trackWithRoom(doc, m.kind, m.clip.start, dur(m.clip));
    doc = mapTrack(doc, tid, (tr) => ({ ...tr, clips: [...tr.clips, m.clip].sort((a, b) => a.start - b.start) }));
  }
  return doc;
}

/** One clip per linked group among `ids` (the picture when there is one), for Synchronize. */
export function syncGroups(d: Doc, ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id) || !findClip(d, id)) continue;
    const g = linkedIds(d, id);
    g.forEach((x) => seen.add(x));
    out.push(g.find((x) => findClip(d, x)!.track.kind !== "audio") || id);
  }
  return out;
}

function mkClip(mediaId: string, start: number, length: number): Clip {
  // new footage covers the whole sequence frame (no black bars); switch a clip to Fit in the Inspector to see all of it
  const props = defaultProps();
  return { id: uid(), media_id: mediaId, start, in_point: 0, out_point: length, link: null, props: { ...props, transform: { ...props.transform, fit: "fill" } }, effects: [] };
}

/** Insert at the playhead from the media panel's + button: next free slot on the first track (V1/A1). */
export function addMedia(d: Doc, m: MediaLike, at: number, audio: AudioMode = "linked"): Doc {
  let doc = clone(d);
  const length = mediaLength(m);
  if (m.kind === "audio") {
    let tid: string;
    [doc, tid] = ensureTrack(doc, "audio");
    const s = findSlot(doc.tracks.find((t) => t.id === tid)!, at, length);
    return mapTrack(doc, tid, (t) => ({ ...t, clips: [...t.clips, mkClip(m.id, s, length)] }));
  }
  if (!["video", "image", "render"].includes(m.kind)) return d;
  let vt: string;
  [doc, vt] = ensureTrack(doc, "video");
  let start = findSlot(doc.tracks.find((t) => t.id === vt)!, at, length);
  const withAudio = hasAudio(m) && audio !== "video_only";
  if (withAudio) {
    const a = doc.tracks.find((t) => t.kind === "audio");
    // keep picture and sound in sync: find a start free on both tracks
    for (let i = 0; i < 1000 && a && !fits(a, start, length); i++) {
      start = findSlot(doc.tracks.find((t) => t.id === vt)!, Math.max(start + 0.001, findSlot(a, start, length)), length);
    }
  }
  const link = withAudio && audio === "linked" ? uid() : null;
  doc = mapTrack(doc, vt, (t) => ({ ...t, clips: [...t.clips, { ...mkClip(m.id, start, length), link }] }));
  if (withAudio) {
    let at2: string;
    [doc, at2] = ensureTrack(doc, "audio");
    doc = mapTrack(doc, at2, (t) => ({ ...t, clips: [...t.clips, { ...mkClip(m.id, start, length), link }] }));
  }
  return doc;
}

/** First video added to an empty timeline sets the sequence (resolution + exact frame rate). */
export function autoSequence(d: Doc, m: MediaLike): { doc: Doc; changed: boolean } {
  // the first video sets the sequence: titles, adjustment layers and audio already on the timeline don't count
  const empty = d.tracks.every((t) => t.clips.every((c) => !c.media_id || t.kind === "audio"));
  if (!empty || m.kind !== "video" || !m.width || !m.height || !m.fps) return { doc: d, changed: false };
  const same = d.timeline.width === m.width && d.timeline.height === m.height && d.timeline.fps === m.fps;
  if (same) return { doc: d, changed: false };
  const r = m.width / m.height;
  const aspect = Math.abs(r - 16 / 9) < 0.02 ? "16:9" : Math.abs(r - 9 / 16) < 0.02 ? "9:16" : Math.abs(r - 1) < 0.02 ? "1:1" : d.export.aspect;
  return { doc: { ...d, timeline: { ...d.timeline, width: m.width, height: m.height, fps: m.fps }, export: { ...d.export, aspect } }, changed: true };
}

export function addText(d: Doc, at: number, text = "New title", style: Partial<ClipProps["style"]> = {}, length = 3): Doc {
  let [doc, tid] = ensureTrack(clone(d), "text");
  const track = doc.tracks.find((t) => t.id === tid)!;
  const start = findSlot(track, at, length);
  const props = defaultProps();
  return mapTrack(doc, tid, (t) => ({ ...t, clips: [...t.clips, { id: uid(), media_id: null, start, in_point: 0, out_point: length, link: null, props: { ...props, text, style: { ...props.style, ...style } }, effects: [] }] }));
}

/** Title fonts that exist on both macOS and Windows (the export finds the same font file). */
export const FONTS = ["Inter", "Arial", "Arial Black", "Helvetica", "Verdana", "Trebuchet MS", "Georgia", "Times New Roman", "Courier New", "Impact"];

/** Put a transition of `type` between a clip and the next one, replacing any transition already there. */
export function setTransition(d: Doc, clipId: string, type: string, duration: number): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  const had = f.track.transitions.some((x) => x.from_clip === clipId);
  const cleared = had ? toggleTransition(d, clipId) : d;
  return toggleTransition(cleared, clipId, type, duration);
}

/** An adjustment-layer clip: its grade/effects apply to every track below it for its duration. */
export function addAdjustment(d: Doc, at: number, length = 5): Doc {
  let [doc, tid] = ensureTrack(clone(d), "adjustment");
  const track = doc.tracks.find((t) => t.id === tid)!;
  const start = findSlot(track, at, length);
  return mapTrack(doc, tid, (t) => ({ ...t, clips: [...t.clips, { id: uid(), media_id: null, start, in_point: 0, out_point: length, link: null, props: { ...defaultProps(), label: "Adjustment" }, effects: [] }] }));
}

// --------------------------------------------------------------------------- clips
export function findClip(d: Doc, clipId: string): { track: Track; clip: Clip } | null {
  for (const t of d.tracks) for (const c of t.clips) if (c.id === clipId) return { track: t, clip: c };
  return null;
}

/** The clip plus every clip linked to it (its own audio/video). */
export function linkedIds(d: Doc, clipId: string): string[] {
  const f = findClip(d, clipId);
  if (!f || !f.clip.link) return [clipId];
  return d.tracks.flatMap((t) => t.clips.filter((c) => c.link === f.clip.link).map((c) => c.id));
}

export function updateClip(d: Doc, clipId: string, fn: (c: Clip) => Clip): Doc {
  return { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === clipId ? fn(c) : c)) })) };
}

export function unlink(d: Doc, clipId: string): Doc {
  const ids = linkedIds(d, clipId);
  return { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (ids.includes(c.id) ? { ...c, link: null } : c)) })) };
}

/** Link clips (e.g. re-attach audio to its picture). They then move and trim together. */
export function linkClips(d: Doc, ids: string[]): Doc {
  if (ids.length < 2) return d;
  const link = uid();
  return { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (ids.includes(c.id) ? { ...c, link } : c)) })) };
}

/** Move a clip in time (and optionally to another compatible track). Linked clips move by the same amount. Refuses overlaps. */
export function moveClip(d: Doc, clipId: string, start: number, toTrackId?: string): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  const target = d.tracks.find((t) => t.id === (toTrackId || f.track.id));
  if (!target || !compatible(target.kind, f.track.kind) || target.locked || f.track.locked) return d;
  const s = Math.max(0, start);
  const delta = s - f.clip.start;
  const group = linkedIds(d, clipId);
  // every linked partner must fit at its shifted position on its own track
  for (const id of group) {
    if (id === clipId) continue;
    const p = findClip(d, id)!;
    if (p.track.locked || p.clip.start + delta < 0 || !fits(p.track, p.clip.start + delta, dur(p.clip), group)) return d;
  }
  if (!fits(target, s, dur(f.clip), group)) return d;
  let out: Doc = {
    ...d,
    tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (group.includes(c.id) && c.id !== clipId ? { ...c, start: c.start + delta } : c)) })),
  };
  if (target.id === f.track.id) return updateClip(out, clipId, (c) => ({ ...c, start: s }));
  const moved = { ...f.clip, start: s };
  return {
    ...out,
    tracks: out.tracks.map((t) => t.id === f.track.id
      ? { ...t, clips: t.clips.filter((c) => c.id !== clipId), transitions: t.transitions.filter((x) => x.from_clip !== clipId && x.to_clip !== clipId) }
      : t.id === target.id ? { ...t, clips: [...t.clips, moved] } : t),
  };
}

function trimOne(c: Clip, edge: "in" | "out", delta: number, maxOut?: number | null): Clip {
  const min = 0.1;
  const sp = speedOf(c);
  if (edge === "in") {
    // delta is in timeline seconds; source moves delta × speed
    const dd = Math.max(-c.in_point / sp, Math.min(delta, dur(c) - min));
    const dd2 = Math.max(dd, -c.start);
    return { ...c, in_point: c.in_point + dd2 * sp, start: c.start + dd2 };
  }
  let out = Math.max(c.in_point + min * sp, c.out_point + delta * sp);
  if (c.media_id && maxOut) out = Math.min(out, maxOut);
  return { ...c, out_point: out };
}

/** Trim the left or right edge (linked clips trim together). Respects source bounds (`maxOut` = media duration). */
export function trimClip(d: Doc, clipId: string, edge: "in" | "out", delta: number, maxOut?: number | null): Doc {
  const f = findClip(d, clipId);
  if (!f || f.track.locked) return d;
  const group = linkedIds(d, clipId);
  const next = trimOne(f.clip, edge, delta, maxOut);
  const applied = edge === "in" ? next.start - f.clip.start : dur(next) - dur(f.clip);
  let out = d;
  for (const id of group) {
    const p = findClip(out, id)!;
    if (p.track.locked) return d;
    const n = id === clipId ? next : trimOne(p.clip, edge, applied, id === clipId ? maxOut : p.clip.media_id === f.clip.media_id ? maxOut : null);
    if (!fits(p.track, n.start, dur(n), id)) return d;
    out = updateClip(out, id, () => n);
  }
  return out;
}

// ---------------------------------------------------------------- editing tools (like Premiere Pro)
const clean = (t: Track) => {
  const cs = [...t.clips].sort((a, b) => a.start - b.start);
  return cs.every((c, i) => c.start >= -1e-6 && (i === 0 || c.start >= end(cs[i - 1]) - 1e-6 - Math.max(0, ...t.transitions
    .filter((x) => x.from_clip === cs[i - 1].id && x.to_clip === c.id).map((x) => x.duration))));
};
/** Apply clip changes only if no track ends up with clips on top of each other or a locked track changes. */
function commitClips(d: Doc, next: Map<string, Clip>): Doc {
  const out = { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => next.get(c.id) || c) })) };
  for (const t of out.tracks) {
    if (!t.clips.some((c) => next.has(c.id))) continue;
    if (t.locked || !clean(t)) return d;
  }
  return out;
}

/** Track Select Forward (A): every clip from `at` on, on all unlocked tracks (or only `trackId` and linked clips). */
export function selectForward(d: Doc, at: number, trackId?: string | null): string[] {
  const ids = d.tracks.filter((t) => !t.locked && (!trackId || t.id === trackId)).flatMap((t) => t.clips.filter((c) => c.start >= at - 1e-3).map((c) => c.id));
  return trackId ? [...new Set(ids.flatMap((id) => linkedIds(d, id)))] : ids;
}

/** Ripple Edit (B): trim an edge and move everything after it on the track (and their linked clips) so no gap opens. */
export function rippleTrim(d: Doc, clipId: string, edge: "in" | "out", delta: number, maxOut?: number | null): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  const one = trimOne(f.clip, edge, delta, maxOut);
  const change = dur(one) - dur(f.clip);  // + longer, − shorter
  if (Math.abs(change) < 1e-9) return d;
  const next = new Map<string, Clip>();
  const group = linkedIds(d, clipId);
  for (const id of group) {
    const p = findClip(d, id)!;
    const same = p.clip.media_id === f.clip.media_id;
    const n = trimOne(p.clip, edge, edge === "in" ? -change : change, same ? maxOut : null);
    if (Math.abs(dur(n) - dur(p.clip) - change) > 1e-6) return d;  // the linked clip can't change by the same amount
    next.set(id, { ...n, start: p.clip.start });  // the head stays put; the clip gets longer/shorter at its end
  }
  const later = new Set<string>();
  for (const id of group) {
    const p = findClip(d, id)!;
    for (const c of p.track.clips) if (!group.includes(c.id) && c.start >= end(p.clip) - 1e-6) linkedIds(d, c.id).forEach((x) => later.add(x));
  }
  for (const id of later) if (!group.includes(id)) { const c = findClip(d, id)!.clip; next.set(id, { ...c, start: c.start + change }); }
  return commitClips(d, next);
}

/** Rolling Edit (N): move the cut between a clip and the one right next to it; the sequence length stays the same. */
export function rollEdit(d: Doc, clipId: string, edge: "in" | "out", delta: number, maxOutOf: (mediaId: string | null) => number | null | undefined): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  const left = edge === "out" ? f.clip : f.track.clips.find((c) => Math.abs(end(c) - f.clip.start) < 1e-3);
  const right = edge === "in" ? f.clip : f.track.clips.find((c) => Math.abs(c.start - end(f.clip)) < 1e-3);
  if (!left || !right) return trimClip(d, clipId, edge, delta, maxOutOf(f.clip.media_id));
  // how far both sides can go
  const a = dur(trimOne(left, "out", delta, maxOutOf(left.media_id))) - dur(left);
  const b = trimOne(right, "in", a, null).start - right.start;
  if (Math.abs(b) < 1e-9) return d;
  const next = new Map<string, Clip>();
  for (const id of linkedIds(d, left.id)) { const c = findClip(d, id)!.clip; next.set(id, trimOne(c, "out", b, maxOutOf(c.media_id))); }
  for (const id of linkedIds(d, right.id)) { const c = findClip(d, id)!.clip; next.set(id, trimOne(c, "in", b, null)); }
  return commitClips(d, next);
}

/** Rate Stretch (R): drag an edge to change the clip's speed so it fills the new length (the other edge stays put). */
export function rateStretch(d: Doc, clipId: string, edge: "in" | "out", delta: number): Doc {
  const f = findClip(d, clipId);
  if (!f || ramped(f.clip) || f.clip.props.freeze) return d;
  const src = f.clip.out_point - f.clip.in_point;
  const want = Math.max(0.1, dur(f.clip) + (edge === "out" ? delta : -delta));
  const speed = Math.round(Math.min(20, Math.max(0.05, src / want)) * 1000) / 1000;
  const next = new Map<string, Clip>();
  for (const id of linkedIds(d, clipId)) {
    const c = findClip(d, id)!.clip;
    if (ramped(c)) return d;
    const n = { ...c, props: { ...c.props, speed } };
    next.set(id, edge === "in" ? { ...n, start: end(c) - dur(n) } : n);
  }
  return commitClips(d, next);
}

/** Slip (Y): show an earlier or later part of the source without moving or resizing the clip. */
export function slipClip(d: Doc, clipId: string, delta: number, maxOut?: number | null): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  let shift = -delta * speedOf(f.clip);  // drag right: earlier frames, like Premiere
  shift = Math.max(shift, -f.clip.in_point);
  if (f.clip.media_id && maxOut) shift = Math.min(shift, maxOut - f.clip.out_point);
  if (Math.abs(shift) < 1e-9) return d;
  const next = new Map<string, Clip>();
  for (const id of linkedIds(d, clipId)) {
    const c = findClip(d, id)!.clip;
    if (c.in_point + shift < -1e-9) return d;
    next.set(id, { ...c, in_point: c.in_point + shift, out_point: c.out_point + shift });
  }
  return commitClips(d, next);
}

function splitOne(d: Doc, clipId: string, at: number, link: string | null): Doc {
  const f = findClip(d, clipId);
  if (!f || at <= f.clip.start + 0.05 || at >= end(f.clip) - 0.05 || f.track.locked) return d;
  const c = f.clip;
  const used = srcAt(c, at - c.start).src;
  const cut = c.in_point + used;
  let left: Clip = { ...clone(c), out_point: cut, props: { ...clone(c.props), fade_out: 0 } };
  let right: Clip = { ...clone(c), id: uid(), start: at, in_point: cut, link, props: { ...clone(c.props), fade_in: 0 } };
  if (ramped(c)) {  // each half keeps exactly the steps it played, so neither moves nor changes length
    const L = c.out_point - c.in_point;
    const half = (s0: number, s1: number) => stepsOf(c).flatMap(([a, b, v]) => {
      const x0 = Math.max(a, s0), x1 = Math.min(b, s1);
      return x1 - x0 > 1e-9 ? [{ at: (x0 - s0) / (s1 - s0), speed: v }, { at: (x1 - s0) / (s1 - s0), speed: v }] : [];
    });
    left.props.ramp = half(0, used);
    right.props.ramp = half(used, L);
    if (c.props.reverse) {  // played backwards: the first half uses the end of the source
      left = { ...left, in_point: c.out_point - used, out_point: c.out_point };
      right = { ...right, in_point: c.in_point, out_point: c.out_point - used };
    }
  }
  if (ramped(c)) { /* handled above */ } else if (c.props.freeze) {  // both halves hold the same frame
    left = { ...left, in_point: c.in_point, out_point: c.in_point + used };
    right = { ...right, in_point: c.in_point, out_point: c.in_point + (c.out_point - c.in_point - used) };
  } else if (c.props.reverse) {  // played backwards: the first half uses the end of the source
    const rcut = c.out_point - used;
    left = { ...left, in_point: rcut, out_point: c.out_point };
    right = { ...right, in_point: c.in_point, out_point: rcut };
  }
  for (const k of Object.keys(right.props.keyframes)) {
    right.props.keyframes[k] = right.props.keyframes[k].map((p) => ({ ...p, t: p.t - (at - c.start) })).filter((p) => p.t >= 0);
    left.props.keyframes[k] = left.props.keyframes[k].filter((p) => p.t <= at - c.start);
  }
  return mapTrack(d, f.track.id, (t) => ({
    ...t, clips: t.clips.flatMap((x) => (x.id === clipId ? [left, right] : [x])),
    transitions: t.transitions.map((x) => (x.from_clip === clipId ? { ...x, from_clip: right.id } : x)),
  }));
}

/** Split at `at`. Linked clips are split together; the right halves stay linked to each other. */
export function splitClip(d: Doc, clipId: string, at: number): Doc {
  const group = linkedIds(d, clipId);
  const link = group.length > 1 ? uid() : null;
  let out = d;
  for (const id of group) out = splitOne(out, id, at, link);
  return out;
}

/** Delete a clip (and its linked partners). Ripple closes the gap on each affected track. */
export function deleteClip(d: Doc, clipId: string, ripple = false, withLinked = true): Doc {
  const ids = withLinked ? linkedIds(d, clipId) : [clipId];
  let out = d;
  for (const id of ids) {
    const f = findClip(out, id);
    if (!f || f.track.locked) continue;
    const gap = dur(f.clip);
    out = mapTrack(out, f.track.id, (t) => ({
      ...t,
      clips: t.clips.filter((c) => c.id !== id).map((c) => (ripple && c.start > f.clip.start ? { ...c, start: c.start - gap } : c)),
      transitions: t.transitions.filter((x) => x.from_clip !== id && x.to_clip !== id),
    }));
  }
  return out;
}

// --------------------------------------------------------------------------- copy / paste / duplicate
export type ClipboardItem = { kind: TrackKind; trackId: string; offset: number; clip: Clip };

export function copyClips(d: Doc, ids: string[]): ClipboardItem[] {
  const all = [...new Set(ids.flatMap((id) => linkedIds(d, id)))].map((id) => findClip(d, id)).filter(Boolean) as { track: Track; clip: Clip }[];
  if (!all.length) return [];
  const t0 = Math.min(...all.map((x) => x.clip.start));
  return all.map(({ track, clip }) => ({ kind: track.kind, trackId: track.id, offset: clip.start - t0, clip: clone(clip) }));
}

/** Paste at `at`, keeping relative timing. Uses the original tracks when free, otherwise new tracks. */
export function pasteClips(d: Doc, items: ClipboardItem[], at: number): Doc {
  if (!items.length) return d;
  let doc = clone(d);
  const links: Record<string, string> = {};
  const newIds: Record<string, string> = {};
  // all items must land at the same relative offsets: shift `at` until every item fits somewhere
  for (const it of items) {
    const start = Math.max(0, at) + it.offset;
    const c: Clip = { ...clone(it.clip), id: uid(), start, link: it.clip.link ? (links[it.clip.link] ||= uid()) : null };
    newIds[it.clip.id] = c.id;
    let tid: string;
    const orig = doc.tracks.find((t) => t.id === it.trackId);
    if (orig && !orig.locked && fits(orig, start, dur(c))) tid = orig.id;
    else [doc, tid] = trackWithRoom(doc, it.kind, start, dur(c));
    doc = mapTrack(doc, tid, (t) => ({ ...t, clips: [...t.clips, c] }));
  }
  return doc;
}

/** Duplicate a clip (with linked partners) right after itself. */
export function duplicateClip(d: Doc, clipId: string): Doc {
  const items = copyClips(d, [clipId]);
  if (!items.length) return d;
  const last = Math.max(...linkedIds(d, clipId).map((id) => end(findClip(d, id)!.clip)));
  const first = Math.min(...linkedIds(d, clipId).map((id) => findClip(d, id)!.clip.start));
  return pasteClips(d, items, Math.max(last, first));
}

/** Toggle a transition between a clip and the next clip on its track (overlaps them by `duration`). */
/** Every transition: [type, name, what it does]. The export draws them the same way (backend render.py). */
export const TRANSITION_LIST: [string, string, string][] = [
  ["crossfade", "Cross dissolve", "The first clip melts into the next"],
  ["dip_to_black", "Dip to black", "Fades out to black, then in"],
  ["dip_to_white", "Dip to white", "Flashes through white"],
  ["slide_left", "Slide in from right", "The next clip slides in over this one"],
  ["slide_right", "Slide in from left", "The next clip slides in over this one"],
  ["slide_up", "Slide up", "The next clip slides up from below"],
  ["slide_down", "Slide down", "The next clip drops in from above"],
  ["push_left", "Push left", "The next clip pushes this one out to the left"],
  ["push_right", "Push right", "The next clip pushes this one out to the right"],
  ["push_up", "Push up", "The next clip pushes this one up"],
  ["push_down", "Push down", "The next clip pushes this one down"],
  ["wipe_left", "Wipe left", "A hard edge sweeps right to left"],
  ["wipe_right", "Wipe right", "A hard edge sweeps left to right"],
  ["wipe_up", "Wipe up", "A hard edge sweeps upwards"],
  ["wipe_down", "Wipe down", "A hard edge sweeps downwards"],
  ["circle_open", "Circle reveal", "The next clip opens out from the centre"],
  ["zoom_in", "Zoom through", "This clip zooms in as the next one fades up"],
  ["whip_left", "Whip pan left", "Fast blurred pan to the left"],
  ["whip_right", "Whip pan right", "Fast blurred pan to the right"],
];
export const transitionName = (type: string) => TRANSITION_LIST.find((x) => x[0] === type)?.[1] || type.replace(/_/g, " ");
/** All transitions except the dips play the next clip over the end of this one. */
export const overlaps = (type: string) => !type.startsWith("dip_");

export function toggleTransition(d: Doc, clipId: string, type = "crossfade", duration = 0.5): Doc {
  const f = findClip(d, clipId);
  if (!f) return d;
  const sorted = [...f.track.clips].sort((a, b) => a.start - b.start);
  const next = sorted[sorted.findIndex((c) => c.id === clipId) + 1];
  if (!next) return d;
  const existing = f.track.transitions.find((x) => x.from_clip === clipId);
  if (existing) {
    return mapTrack(d, f.track.id, (t) => ({ ...t, transitions: t.transitions.filter((x) => x !== existing),
      clips: overlaps(existing.type) ? t.clips.map((c) => (c.id === next.id ? { ...c, start: c.start + existing.duration } : c)) : t.clips }));
  }
  const gap = next.start - end(f.clip);
  if (gap > 0.05) return d; // only adjacent clips
  const overlap = overlaps(type) ? Math.min(duration, dur(f.clip) / 2, dur(next) / 2) : 0;
  return mapTrack(d, f.track.id, (t) => ({
    ...t, transitions: [...t.transitions, { from_clip: clipId, to_clip: next.id, type, duration: overlaps(type) ? overlap : duration }],
    clips: t.clips.map((c) => (c.id === next.id ? { ...c, start: end(f.clip) - overlap } : c)),
  }));
}

/** Magnetic snapping: snap a time to nearby clip edges / playhead within `tolerance` seconds. */
export function snap(d: Doc, t: number, tolerance: number, ignore?: string | string[], extra: number[] = []): number {
  const ign = Array.isArray(ignore) ? ignore : ignore ? [ignore] : [];
  let best = t, bestD = tolerance;
  for (const tr of d.tracks) for (const c of tr.clips) {
    if (ign.includes(c.id)) continue;
    for (const e of [c.start, end(c)]) { const dd = Math.abs(e - t); if (dd < bestD) { best = e; bestD = dd; } }
  }
  for (const e of [0, ...extra]) { const dd = Math.abs(e - t); if (dd < bestD) { best = e; bestD = dd; } }
  return best;
}

// --------------------------------------------------------------------------- playback helpers
export const trackVisible = (t: Track) => !(t.hidden || (t.muted && t.kind !== "audio"));

export function visualTracks(d: Doc): Track[] {
  const vis = d.tracks.filter((t) => VISUAL.includes(t.kind) && trackVisible(t));
  const solo = vis.filter((t) => t.solo);
  return solo.length ? solo : vis;
}

export function audibleTracks(d: Doc): Track[] {
  const aud = d.tracks.filter((t) => t.kind === "audio" && !t.muted && !t.hidden);
  const solo = aud.filter((t) => t.solo);
  return solo.length ? solo : aud;
}

/** All visible picture clips at time t, bottom to top (picture-in-picture preview). */
export function activeVisuals(d: Doc, t: number): Clip[] {
  return visualTracks(d).flatMap((tr) => tr.clips.filter((c) => t >= c.start && t < end(c)).sort((a, b) => a.start - b.start));
}

/** Active (topmost) visual clip at time t. */
export function activeVisual(d: Doc, t: number): Clip | null {
  const v = activeVisuals(d, t);
  return v.length ? v[v.length - 1] : null;
}

export function activeAudio(d: Doc, t: number): { clip: Clip; track: Track }[] {
  return audibleTracks(d).flatMap((track) => track.clips.filter((c) => t >= c.start && t < end(c)).map((clip) => ({ clip, track })));
}

export function activeAdjustments(d: Doc, t: number): Clip[] {
  return d.tracks.filter((tr) => tr.kind === "adjustment" && trackVisible(tr)).flatMap((tr) => tr.clips.filter((c) => t >= c.start && t < end(c)));
}

export function activeTexts(d: Doc, t: number): Clip[] {
  return d.tracks.filter((tr) => tr.kind === "text" && trackVisible(tr)).flatMap((tr) => tr.clips.filter((c) => t >= c.start && t < end(c)));
}

/** Normalise documents from older versions / the server (fills v2 fields). */
export function normalise(d: Doc): Doc {
  return {
    ...d,
    markers: d.markers || [],
    caption_style: { ...DEFAULT_CAPTION_STYLE, ...(d.caption_style || {}) },
    tracks: d.tracks.map((t) => ({
      hidden: false, solo: false, group: null, role: "", duck: false, duck_amount_db: 12, ...t,
      clips: t.clips.map((c) => {
        const g = c.props?.grade || ({} as Partial<Grade>);
        const w = (g.wheels || {}) as Partial<Wheels>;
        const wheels = Object.fromEntries((["lift", "gamma", "gain", "offset"] as WheelName[]).map((n) => [n, { ...neutralWheel(), ...(w[n] || {}) }])) as Wheels;
        return { link: null, ...c, props: { ...defaultProps(), ...c.props, transform: { ...defaultProps().transform, ...(c.props?.transform || {}) }, grade: { ...defaultProps().grade, ...g, wheels } } };
      }),
    })),
  };
}

// ---------------------------------------------------------------- orientation (horizontal / vertical / square)
export type Orientation = "horizontal" | "vertical" | "square";
const ORIENT_ASPECT: Record<Orientation, string> = { horizontal: "16:9", vertical: "9:16", square: "1:1" };
const even = (n: number) => { const r = Math.round(n); return r % 2 ? r + 1 : r; };

export function orientationOf(d: Doc): Orientation {
  const { width: w, height: h } = d.timeline;
  return w === h ? "square" : w > h ? "horizontal" : "vertical";
}

/** Change the sequence shape, keeping its quality class (720p stays 720p: 1280×720 → 720×1280).
 *  Video clips you haven't repositioned are set to Fill, so they cover the new frame (cropped, centred)
 *  instead of sitting in black bars. The export aspect follows. Undo restores everything. */
export function setOrientation(d: Doc, o: Orientation): Doc {
  if (orientationOf(d) === o && d.export.aspect === ORIENT_ASPECT[o]) return d;
  const short = Math.min(d.timeline.width, d.timeline.height);
  const long = even((short * 16) / 9);
  const [width, height] = o === "horizontal" ? [long, short] : o === "vertical" ? [short, long] : [short, short];
  const untouched = (c: Clip) => c.props.transform.x === 0 && c.props.transform.y === 0 && c.props.transform.scale === 1;
  const tracks = d.tracks.map((t) => t.kind !== "video" ? t : {
    ...t, clips: t.clips.map((c) => c.media_id && untouched(c) && c.props.transform.fit !== "fill"
      ? { ...c, props: { ...c.props, transform: { ...c.props.transform, fit: "fill" as const } } } : c),
  });
  return { ...d, timeline: { ...d.timeline, width, height }, tracks, export: { ...d.export, aspect: ORIENT_ASPECT[o] } };
}

/** Change the sequence resolution (720p / 1080p / 4K, landscape or vertical). When the shape changes,
 *  footage you haven't repositioned is set to Fill so it still covers the frame. */
export function setSequenceSize(d: Doc, width: number, height: number): Doc {
  width = even(width); height = even(height);
  const sameShape = Math.abs(width / height - d.timeline.width / d.timeline.height) < 0.01;
  const o: Orientation = width === height ? "square" : width > height ? "horizontal" : "vertical";
  const aspect = Math.abs(width / height - 16 / 9) < 0.01 || Math.abs(width / height - 9 / 16) < 0.01 || width === height ? ORIENT_ASPECT[o] : d.export.aspect;
  const untouched = (c: Clip) => c.props.transform.x === 0 && c.props.transform.y === 0 && c.props.transform.scale === 1;
  const tracks = sameShape ? d.tracks : d.tracks.map((t) => t.kind !== "video" ? t : {
    ...t, clips: t.clips.map((c) => c.media_id && untouched(c) && c.props.transform.fit === "fit"
      ? { ...c, props: { ...c.props, transform: { ...c.props.transform, fit: "fill" as const } } } : c),
  });
  return { ...d, timeline: { ...d.timeline, width, height }, tracks, export: { ...d.export, aspect } };
}

/** "Frame all clips": put every picture clip (video and image, any track) to fit / fill / stretch,
 *  centred at 100%. Picture-in-picture clips on upper tracks are left alone unless `all` is set. */
export function frameAll(d: Doc, fit: Fit, all = false): Doc {
  const pics = d.tracks.filter((t) => t.kind === "video" || t.kind === "graphics");
  const tracks = d.tracks.map((t) => {
    if (!pics.includes(t)) return t;
    const base = t === pics[0];
    return { ...t, clips: t.clips.map((c) => !c.media_id || (!base && !all && c.props.transform.scale < 1) ? c
      : { ...c, props: { ...c.props, transform: { ...c.props.transform, fit, x: 0, y: 0, scale: 1 } } }) };
  });
  return { ...d, tracks };
}

/** How much a source frame is enlarged to fill the sequence (1 = no enlargement). */
export function fillEnlargement(d: Doc, m: { width?: number | null; height?: number | null }): number {
  if (!m.width || !m.height) return 1;
  return Math.max(d.timeline.width / m.width, d.timeline.height / m.height);
}

// ---------------------------------------------------------------- Premiere-style edits
/** ⇧⌘K "Add edit to all tracks": cut every unlocked track at `t`. */
export function splitAllAt(d: Doc, t: number): Doc {
  let out = d;
  for (let guard = 0; guard < 500; guard++) {
    const hit = out.tracks.filter((tr) => !tr.locked).flatMap((tr) => tr.clips)
      .find((c) => c.start + 1e-3 < t && t < end(c) - 1e-3);
    if (!hit) break;
    out = splitClip(out, hit.id, t);
  }
  return out;
}

/** Clips of the same original on other tracks that could be linked to `clipId` (picture ↔ sound).
 *  Same start first; otherwise any overlapping clip, with the sync offset in seconds. */
export function linkCandidates(d: Doc, clipId: string): { ids: string[]; offset: number } {
  const f = findClip(d, clipId);
  if (!f || !f.clip.media_id) return { ids: [], offset: 0 };
  const others = d.tracks.filter((t) => t.id !== f.track.id).flatMap((t) => t.clips)
    .filter((c) => c.media_id === f.clip.media_id && !c.link);
  const same = others.filter((c) => Math.abs(c.start - f.clip.start) < 1e-3);
  if (same.length) return { ids: same.map((c) => c.id), offset: 0 };
  const overlap = others.filter((c) => c.start < end(f.clip) && f.clip.start < end(c))
    .sort((a, b) => Math.abs(a.start - f.clip.start) - Math.abs(b.start - f.clip.start));
  if (!overlap.length) return { ids: [], offset: 0 };
  const c = overlap[0];
  return { ids: [c.id], offset: (c.start - c.in_point) - (f.clip.start - f.clip.in_point) };
}

// ---------------------------------------------------------------- keyframes, transitions in the preview
/** A keyframed value at `rel` seconds into the clip (straight lines between keyframes, like the export). */
export function kfAt(c: Clip, key: string, rel: number, fallback: number): number {
  const k = [...(c.props.keyframes?.[key] || [])].sort((a, b) => a.t - b.t);
  if (!k.length) return fallback;
  if (rel <= k[0].t) return k[0].v;
  for (let i = 0; i < k.length - 1; i++) {
    if (rel < k[i + 1].t) return k[i].v + (k[i + 1].v - k[i].v) * (rel - k[i].t) / Math.max(k[i + 1].t - k[i].t, 1e-6);
  }
  return k[k.length - 1].v;
}

const clamp01 = (u: number) => Math.min(1, Math.max(0, u));
const smooth = (u: number) => { const x = clamp01(u); return 3 * x * x - 2 * x * x * x; };
const easeOut = (u: number) => 1 - Math.pow(1 - clamp01(u), 3);
const DIRS: Record<string, [number, number]> = { left: [1, 0], right: [-1, 0], up: [0, 1], down: [0, -1] };

/** How transitions change a clip at time t: opacity, movement (fraction of the frame), extra zoom, wipe shape and blur. */
export function transitionLook(track: Track, c: Clip, t: number) {
  let opacity = 1, dx = 0, dy = 0, zoom = 1, blur = 0;
  let clipPath: string | undefined;
  const tin = track.transitions.find((x) => x.to_clip === c.id);
  const tout = track.transitions.find((x) => x.from_clip === c.id);
  if (tin) {
    const u = (t - c.start) / tin.duration;
    const [kind, d] = [tin.type.split("_")[0], tin.type.split("_").slice(1).join("_")];
    if (tin.type === "crossfade" || tin.type === "zoom_in") opacity *= clamp01(u);
    if ((kind === "slide" || kind === "push" || kind === "whip") && DIRS[d]) {
      const e = kind === "slide" ? easeOut(u) : smooth(u);
      dx += DIRS[d][0] * (1 - e); dy += DIRS[d][1] * (1 - e);
    }
    if (kind === "whip" && u < 1) blur = 12;
    const p = clamp01(u) * 100;
    if (u < 1) clipPath = { wipe_left: `inset(0 0 0 ${100 - p}%)`, wipe_right: `inset(0 ${100 - p}% 0 0)`, wipe_up: `inset(${100 - p}% 0 0 0)`,
      wipe_down: `inset(0 0 ${100 - p}% 0)`, circle_open: `circle(${p * 0.71}% at 50% 50%)` }[tin.type];
  }
  if (tout) {
    const u = (t - (end(c) - tout.duration)) / tout.duration;
    const [kind, d] = [tout.type.split("_")[0], tout.type.split("_").slice(1).join("_")];
    if ((kind === "push" || kind === "whip") && DIRS[d]) { dx -= DIRS[d][0] * smooth(u); dy -= DIRS[d][1] * smooth(u); }
    if (kind === "whip" && u > 0) blur = 12;
    if (tout.type === "zoom_in") zoom *= 1 + 0.4 * smooth(u);
  }
  return { opacity, dx, dy, zoom, blur, clipPath };
}

// ---------------------------------------------------------------- freeze frame, reverse, markers
/** Insert a still of the frame under the playhead, `length` seconds long; everything after moves along to make room. */
export function freezeFrame(d: Doc, clipId: string, at: number, length = 2): Doc {
  const f = findClip(d, clipId);
  if (!f || at < f.clip.start - 1e-6 || at > end(f.clip) + 1e-6) return d;
  const rel = srcAt(f.clip, Math.max(0, at - f.clip.start)).src;
  const src = Math.max(f.clip.in_point, Math.min(f.clip.out_point - 0.04, f.clip.props.reverse ? f.clip.out_point - rel : f.clip.in_point + rel));
  let out = at > f.clip.start + 0.02 && at < end(f.clip) - 0.02 ? splitClip(d, clipId, at) : d;
  const shift = (x: number) => (x >= at - 1e-4 ? x + length : x);
  out = {
    ...out,
    tracks: out.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, start: shift(c.start) })) })),
    captions: out.captions.map((c) => (c.start >= at - 1e-4 ? { ...c, start: c.start + length, end: c.end + length } : c)),
    markers: (out.markers || []).map((m) => ({ ...m, t: shift(m.t) })),
  };
  const still: Clip = {
    id: uid(), media_id: f.clip.media_id, start: at, in_point: src, out_point: src + length, link: null, effects: clone(f.clip.effects),
    props: { ...clone(f.clip.props), speed: 1, ramp: [], freeze: true, reverse: false, keyframes: {}, fade_in: 0, fade_out: 0, label: "Freeze frame" },
  };
  return mapTrack(out, f.track.id, (t) => ({ ...t, clips: [...t.clips, still] }));
}

/** Ready-made speed ramps (CapCut-style curves). `at` is how far through the clip's footage. */
export const RAMP_PRESETS: { id: string; name: string; hint: string; ramp: RampPoint[] }[] = [
  { id: "hero", name: "Hero moment", hint: "Normal, slow right down in the middle, back to normal",
    ramp: [{ at: 0, speed: 1 }, { at: 0.35, speed: 1 }, { at: 0.5, speed: 0.25 }, { at: 0.65, speed: 1 }, { at: 1, speed: 1 }] },
  { id: "montage", name: "Montage", hint: "Fast, a slow beat in the middle, fast again",
    ramp: [{ at: 0, speed: 3 }, { at: 0.4, speed: 3 }, { at: 0.5, speed: 0.5 }, { at: 0.6, speed: 3 }, { at: 1, speed: 3 }] },
  { id: "bullet", name: "Bullet time", hint: "Quick in, almost frozen, quick out",
    ramp: [{ at: 0, speed: 2 }, { at: 0.42, speed: 2 }, { at: 0.5, speed: 0.15 }, { at: 0.58, speed: 2 }, { at: 1, speed: 2 }] },
  { id: "flash_in", name: "Flash in", hint: "Starts fast and settles to normal",
    ramp: [{ at: 0, speed: 5 }, { at: 0.4, speed: 1 }, { at: 1, speed: 1 }] },
  { id: "flash_out", name: "Flash out", hint: "Normal, then speeds away at the end",
    ramp: [{ at: 0, speed: 1 }, { at: 0.6, speed: 1 }, { at: 1, speed: 5 }] },
  { id: "slow_end", name: "Slow finish", hint: "Normal, easing into slow motion",
    ramp: [{ at: 0, speed: 1 }, { at: 0.55, speed: 1 }, { at: 1, speed: 0.3 }] },
  { id: "jump", name: "Jump cut", hint: "Bursts of fast forward between normal parts",
    ramp: [{ at: 0, speed: 1 }, { at: 0.25, speed: 1 }, { at: 0.3, speed: 6 }, { at: 0.45, speed: 6 }, { at: 0.5, speed: 1 }, { at: 0.75, speed: 1 }, { at: 0.8, speed: 6 }, { at: 1, speed: 6 }] },
];

/** Set (or clear, with null) a clip's speed ramp, on its linked clips too. Fails if it would run into the next clip. */
export function setRamp(d: Doc, clipId: string, ramp: RampPoint[] | null): Doc {
  let out = d;
  for (const id of linkedIds(d, clipId)) {
    const f = findClip(out, id);
    if (!f || f.track.locked) return d;
    const n: Clip = { ...f.clip, props: { ...f.clip.props, ramp: ramp ? [...ramp].sort((a, b) => a.at - b.at) : [], ...(ramp ? { freeze: false } : {}) } };
    if (!fits(f.track, n.start, dur(n), id)) throw new Error("The ramped clip would run into the next clip. Make room after it first.");
    out = updateClip(out, id, () => n);
  }
  return out;
}

/** Play a clip (and its linked sound) backwards, or forwards again. */
export function setReverse(d: Doc, clipId: string, on: boolean): Doc {
  let out = d;
  for (const id of linkedIds(d, clipId)) out = updateClip(out, id, (c) => ({ ...c, props: { ...c.props, reverse: on } }));
  return out;
}

export const MARKER_COLOURS = ["#FACC15", "#EF4444", "#22C55E", "#3B82F6", "#A855F7"];
export function addMarker(d: Doc, t: number, label = ""): Doc {
  const ms = (d.markers || []).filter((m) => Math.abs(m.t - t) > 0.02);
  return { ...d, markers: [...ms, { t: Math.max(0, Number(t.toFixed(3))), label, color: MARKER_COLOURS[0] }].sort((a, b) => a.t - b.t) };
}
export function updateMarker(d: Doc, i: number, patch: Partial<Marker>): Doc {
  return { ...d, markers: (d.markers || []).map((m, j) => (j === i ? { ...m, ...patch } : m)) };
}
export function removeMarker(d: Doc, i: number): Doc {
  return { ...d, markers: (d.markers || []).filter((_, j) => j !== i) };
}

// ---------------------------------------------------------------- stickers / overlays
/** Put an image (sticker, shape, emoji, logo) on a graphics track at `at`, above the picture, smaller and centred.
 *  Uses the first unlocked graphics track with room, or adds a new one on top. */
export function addOverlay(d: Doc, m: MediaLike, at: number, length = 3, scale = 0.3): Doc {
  let doc = d;
  let t = doc.tracks.find((x) => x.kind === "graphics" && !x.locked && fits(x, at, length));
  if (!t) {
    const nd = addTrack(doc, "graphics", "Stickers");
    t = nd.tracks.find((x) => !doc.tracks.some((o) => o.id === x.id))!;
    doc = nd;
  }
  const clip: Clip = { id: uid(), media_id: m.id, start: Math.max(0, at), in_point: 0, out_point: length, link: null, effects: [],
    props: { ...defaultProps(), transform: { x: 0, y: 0, scale, rotation: 0, fit: "fit" }, label: (m.filename || "Sticker").replace(/\.png$/i, "") } };
  return mapTrack(doc, t.id, (x) => ({ ...x, clips: [...x.clips, clip] }));
}

// ---------------------------------------------------------------- multi-selection
/** Every clip id in the selection plus their linked partners (picture + its own sound). */
export function expandSelection(d: Doc, ids: string[]): string[] {
  return [...new Set(ids.flatMap((id) => linkedIds(d, id)))].filter((id) => findClip(d, id));
}

/** Move several clips by the same amount of time, each staying on its own track. Refused (unchanged) if any would overlap or go before 0. */
export function moveClips(d: Doc, ids: string[], delta: number): Doc {
  const group = expandSelection(d, ids);
  if (!group.length || Math.abs(delta) < 1e-9) return d;
  const found = group.map((id) => findClip(d, id)!);
  // clamp so the earliest clip stops at 0 instead of refusing the whole move
  const minStart = Math.min(...found.map((f) => f.clip.start));
  const dt = Math.max(delta, -minStart);
  for (const f of found) {
    if (f.track.locked) return d;
    if (!fits(f.track, f.clip.start + dt, dur(f.clip), group)) return d;
  }
  return { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (group.includes(c.id) ? { ...c, start: c.start + dt } : c)) })) };
}

/** Delete several clips (with their linked partners). Ripple closes each gap on its track. */
export function deleteClips(d: Doc, ids: string[], ripple = false): Doc {
  // delete from the latest clip backwards so ripple shifts don't disturb clips still to delete
  const group = expandSelection(d, ids).map((id) => findClip(d, id)!).sort((a, b) => b.clip.start - a.clip.start);
  let out = d;
  for (const f of group) if (findClip(out, f.clip.id)) out = deleteClip(out, f.clip.id, ripple, false);
  return out;
}

/** The empty space on a track around time `t` (between two clips, or before the first one); null on a clip
 *  or after the last clip. */
export function gapAt(t: Track, at: number): { start: number; end: number } | null {
  if (at < 0) return null;
  let start = 0;
  for (const c of [...t.clips].sort((a, b) => a.start - b.start)) {
    if (at < c.start) return c.start - start > 1e-6 ? { start, end: c.start } : null;
    start = Math.max(start, end(c));
    if (at < start) return null;  // on a clip
  }
  return null;
}

/**
 * Ripple-delete an empty space (like Premiere Pro: click the gap, press Delete): everything on that track after
 * the gap moves earlier by its length, and so does each clip's linked sound/picture on other tracks. Refused
 * (with the reason) when the track is locked or a linked clip would run into another clip.
 */
export function closeGap(d: Doc, trackId: string, start: number, stop: number): { doc: Doc; error?: string } {
  const track = d.tracks.find((t) => t.id === trackId);
  const len = stop - start;
  if (!track || len <= 1e-6) return { doc: d };
  if (track.locked) return { doc: d, error: `${track.name} is locked` };
  const later = track.clips.filter((c) => c.start >= stop - 1e-6);
  if (!later.length) return { doc: d };
  const moving = new Set(later.flatMap((c) => linkedIds(d, c.id)));
  for (const t of d.tracks) {
    const mine = t.clips.filter((c) => moving.has(c.id));
    if (!mine.length) continue;
    if (t.locked) return { doc: d, error: `${t.name} is locked` };
    const ign = [...moving];
    for (const c of mine) {
      if (c.start - len < -1e-6 || !fits(t, c.start - len, dur(c), ign))
        return { doc: d, error: `the linked clip on ${t.name} has no room to move: unlink it (⌘L) or clear the space on ${t.name} first` };
    }
  }
  return { doc: { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (moving.has(c.id) ? { ...c, start: Math.max(0, c.start - len) } : c)) })) } };
}

/** Ids of every clip on unlocked tracks (⌘A). */
export const allClipIds = (d: Doc) => d.tracks.filter((t) => !t.locked).flatMap((t) => t.clips.map((c) => c.id));

// ---------------------------------------------------------------- cut time ranges (pauses, filler words, edit by text)
/** Merge overlapping / touching [a, b] ranges and drop tiny ones. */
export function mergeRanges(ranges: [number, number][], minLen = 0.02, join = 0.02): [number, number][] {
  const r = ranges.filter(([a, b]) => b - a >= minLen).map(([a, b]) => [Math.max(0, a), b] as [number, number]).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const [a, b] of r) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + join) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Remove timeline time ranges from every track and close the gaps (ripple), keeping picture and sound in sync.
 *  Tracks in `keep` (e.g. a music bed) are left exactly as they are. Locked tracks are not touched.
 *  Captions and markers inside a range go; later ones move up. */
export function cutRanges(d: Doc, ranges: [number, number][], keep: string[] = []): Doc {
  let out = d;
  const touch = (t: Track) => !keep.includes(t.id) && !t.locked;
  for (const [a, b] of mergeRanges(ranges).reverse()) {  // latest first, so earlier times don't move under us
    const len = b - a;
    // split at both edges
    for (const at of [a, b]) {
      for (let guard = 0; guard < 500; guard++) {
        const hit = out.tracks.filter(touch).flatMap((t) => t.clips).find((c) => c.start + 0.05 < at && at < end(c) - 0.05);
        if (!hit) break;
        const next = splitClip(out, hit.id, at);
        if (next === out) break;
        out = next;
      }
    }
    const ids = new Set(out.tracks.filter(touch).flatMap((t) => t.clips).filter((c) => {
      const mid = (c.start + end(c)) / 2;
      return mid > a && mid < b;
    }).map((c) => c.id));
    out = {
      ...out,
      tracks: out.tracks.map((t) => !touch(t) ? t : {
        ...t,
        clips: t.clips.filter((c) => !ids.has(c.id)).map((c) => (c.start >= b - 0.05 ? { ...c, start: Math.max(0, c.start - len) } : c)),
        transitions: t.transitions.filter((x) => !ids.has(x.from_clip) && !ids.has(x.to_clip)),
      }),
      captions: out.captions.flatMap((c) => {
        if (c.end <= a) return [c];
        if (c.start >= b) return [{ ...c, start: c.start - len, end: c.end - len, words: c.words?.map((w) => ({ ...w, s: w.s - len, e: w.e - len })) }];
        const words = (c.words || []).filter((w) => w.e <= a || w.s >= b).map((w) => (w.s >= b ? { ...w, s: w.s - len, e: w.e - len } : w));
        const s0 = c.start < a ? c.start : a, e0 = c.end > b ? c.end - len : a;
        if (e0 - s0 < 0.1 || (c.words?.length && !words.length)) return [];
        return [{ ...c, start: s0, end: e0, ...(c.words?.length ? { words, text: words.map((w) => w.w).join(" ") } : {}) }];
      }),
      markers: (out.markers || []).filter((m) => m.t <= a || m.t >= b).map((m) => (m.t >= b ? { ...m, t: m.t - len } : m)),
    };
  }
  return out;
}
