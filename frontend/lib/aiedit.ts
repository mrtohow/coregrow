/** AI editor helpers: transcripts on the timeline, pauses, filler words, word captions, beat sync, auto reframe.
 *  Transcripts, pauses, beats and subject positions come from the server in *source* seconds (cached per file);
 *  here they are mapped onto the timeline through each clip's in point and speed. */
import { dur, end, findClip, linkedIds, mergeRanges } from "./cgproj.ts";
import type { Caption, Clip, Doc, Keyframe, Track } from "./cgproj.ts";

export type Word = { w: string; s: number; e: number };
export type Transcript = { language?: string | null; words: Word[]; segments: { s: number; e: number; text: string }[] };
export type TWord = Word & { clip: string; i: number; filler: boolean };

export const FILLERS = new Set(["um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "ahh", "hmm", "hm", "mm", "mhm", "eh"]);
const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
export const isFiller = (w: string) => FILLERS.has(norm(w));

/** Clips that can be mapped 1:1 (no reverse / freeze / speed ramp). */
export const plain = (c: Clip) => !c.props.reverse && !c.props.freeze && !((c.props.ramp?.length ?? 0) >= 2);

/** Tracks whose speech counts: audio tracks that aren't music or sound effects; without any, the video tracks. */
export function dialogueTracks(d: Doc): Track[] {
  const aud = d.tracks.filter((t) => t.kind === "audio" && t.role !== "music" && t.role !== "sfx" && !t.muted && t.clips.length);
  return aud.length ? aud : d.tracks.filter((t) => t.kind === "video" && t.clips.length);
}
/** Music / sound-effect beds: left alone when pauses or words are cut. */
export const bedTracks = (d: Doc) => d.tracks.filter((t) => t.kind === "audio" && (t.role === "music" || t.role === "sfx" || t.duck)).map((t) => t.id);

/** Every media file whose speech is on the timeline. */
export const dialogueMedia = (d: Doc) => [...new Set(dialogueTracks(d).flatMap((t) => t.clips.map((c) => c.media_id).filter(Boolean) as string[]))];

/** Every spoken word on the timeline, in timeline seconds and in order. */
export function timelineWords(d: Doc, transcripts: Record<string, Transcript | undefined>): TWord[] {
  const out: TWord[] = [];
  for (const t of dialogueTracks(d)) for (const c of t.clips) {
    const tr = c.media_id ? transcripts[c.media_id] : undefined;
    if (!tr || !plain(c)) continue;
    const sp = c.props.speed || 1;
    for (const w of tr.words) {
      if (w.s < c.in_point - 0.02 || w.e > c.out_point + 0.02) continue;
      out.push({ w: w.w, s: c.start + Math.max(0, w.s - c.in_point) / sp, e: c.start + Math.min(c.out_point - c.in_point, w.e - c.in_point) / sp,
        clip: c.id, i: 0, filler: isFiller(w.w) });
    }
  }
  out.sort((a, b) => a.s - b.s);
  out.forEach((w, i) => { w.i = i; });
  return out;
}

/** Ranges to remove for filler words, widened a little into the pauses around them. */
export function fillerRanges(words: TWord[], pad = 0.04): [number, number][] {
  return mergeRanges(words.filter((w) => w.filler).map((w) => {
    const prev = words[w.i - 1], next = words[w.i + 1];
    return [Math.max(prev ? prev.e : 0, w.s - pad), Math.min(next ? next.s : w.e + pad, w.e + pad)] as [number, number];
  }));
}

function intersect(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i][0], b[j][0]), e = Math.min(a[i][1], b[j][1]);
    if (e > s) out.push([s, e]);
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return out;
}

/** Pauses on the timeline: quiet on every dialogue track at once. `keep` seconds of air stay at each side. */
export function pauseRanges(d: Doc, silences: Record<string, [number, number][] | undefined>, keep = 0.15, minLen = 0.3): [number, number][] {
  const tracks = dialogueTracks(d);
  const total = Math.max(0, ...d.tracks.flatMap((t) => t.clips.map(end)));
  let common: [number, number][] | null = null;
  for (const t of tracks) {
    const quiet: [number, number][] = [];
    const clips = [...t.clips].sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const c of clips) {
      if (c.start > cursor) quiet.push([cursor, c.start]);  // nothing playing = quiet
      cursor = Math.max(cursor, end(c));
      const sil = c.media_id ? silences[c.media_id] : undefined;
      if (!sil || !plain(c)) continue;
      const sp = c.props.speed || 1;
      for (const [a, b] of sil) {
        const s = Math.max(a, c.in_point), e = Math.min(b, c.out_point);
        if (e > s) quiet.push([c.start + (s - c.in_point) / sp, c.start + (e - c.in_point) / sp]);
      }
    }
    if (cursor < total) quiet.push([cursor, total]);
    const merged = mergeRanges(quiet, 0);
    common = common ? intersect(common, merged) : merged;
  }
  const first = Math.min(...tracks.flatMap((t) => t.clips.map((c) => c.start)), Infinity);
  return (common || [])
    .filter(([a]) => a < total - 0.05)
    // keep a breath each side (none before the very first word or after the last)
    .map(([a, b]) => [a <= first + 0.01 ? a : a + keep, b >= total - 0.01 ? b : b - keep] as [number, number])
    .filter(([a, b]) => b - a >= minLen);
}

/** Group words into short caption lines (break at punctuation, pauses, or after `maxWords`). */
export function captionsFromWords(words: Word[], maxWords = 4, dropFillers = true, maxGap = 0.6, maxLen = 3): Caption[] {
  const caps: Caption[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    caps.push({ start: cur[0].s, end: Math.max(cur[cur.length - 1].e, cur[0].s + 0.2), text: cur.map((w) => w.w).join(" "),
      words: cur.map((w) => ({ s: w.s, e: w.e, w: w.w })) });
    cur = [];
  };
  for (const w of words) {
    if (dropFillers && isFiller(w.w)) continue;
    if (cur.length && (cur.length >= maxWords || w.s - cur[cur.length - 1].e > maxGap || w.e - cur[0].s > maxLen)) flush();
    cur.push(w);
    if (/[.!?,;:]$/.test(w.w)) flush();
  }
  flush();
  for (let i = 0; i + 1 < caps.length; i++) if (caps[i].end > caps[i + 1].start) caps[i].end = Math.max(caps[i].start + 0.05, caps[i + 1].start);
  return caps;
}

// ---------------------------------------------------------------- beat sync
/** Beats of a music clip, in timeline seconds. */
export function clipBeats(c: Clip, beats: number[]): number[] {
  const sp = c.props.speed || 1;
  return beats.filter((b) => b >= c.in_point && b <= c.out_point).map((b) => c.start + (b - c.in_point) / sp);
}

/** Re-time the clips on one picture track so every cut lands on a beat: each clip is shortened to the
 *  longest run of `every` beats it can fill (never lengthened), and the clips close up behind each other. */
export function cutToBeats(d: Doc, trackId: string, beats: number[], every = 2): { doc: Doc; changed: number } {
  const t = d.tracks.find((x) => x.id === trackId);
  if (!t || t.locked || beats.length < 2) return { doc: d, changed: 0 };
  const bs = [...beats].sort((a, b) => a - b);
  const clips = [...t.clips].sort((a, b) => a.start - b.start);
  let out = { ...d, tracks: d.tracks.map((x) => (x.id === trackId ? { ...x, transitions: [] } : x)) };
  let cursor = clips.length ? clips[0].start : 0;
  let changed = 0;
  for (const c of clips) {
    const cur = findClip(out, c.id)!.clip;
    if (!plain(cur)) { cursor = Math.max(cursor, end(cur)); continue; }
    const i0 = bs.findIndex((b) => b >= cursor - 0.02);
    if (i0 < 0) break;
    const startT = i0 >= 0 && Math.abs(bs[i0] - cursor) < 0.05 ? bs[i0] : cursor;
    const maxEnd = startT + dur(cur);
    let endT: number | null = null;
    for (let k = i0 + every; k < bs.length && bs[k] <= maxEnd + 1e-6; k += every) endT = bs[k];
    if (endT === null) endT = [...bs].reverse().find((b) => b > startT + 0.3 && b <= maxEnd + 1e-6) ?? null;
    if (endT === null) { endT = startT + dur(cur); }
    const len = endT - startT, sp = cur.props.speed || 1;
    for (const id of linkedIds(out, c.id)) {
      const p = findClip(out, id)!;
      if (p.track.locked || !plain(p.clip)) continue;
      out = { ...out, tracks: out.tracks.map((x) => x.id !== p.track.id ? x : {
        ...x, clips: x.clips.map((y) => (y.id === id ? { ...y, start: startT, out_point: y.in_point + len * (y.props.speed || sp) } : y)) }) };
    }
    changed++;
    cursor = endT;
  }
  return { doc: out, changed };
}

// ---------------------------------------------------------------- auto reframe
export type SubjectPoint = { t: number; x: number; y: number };

/** Position-X keyframes that keep the subject centred in the current (usually vertical) frame. */
export function reframeKeyframes(d: Doc, c: Clip, m: { width?: number | null; height?: number | null }, pts: SubjectPoint[]): Keyframe[] {
  if (!m.width || !m.height) return [];
  const W = d.timeline.width, H = d.timeline.height;
  const k = (c.props.transform.fit === "fit" ? Math.min(W / m.width, H / m.height) : Math.max(W / m.width, H / m.height)) * c.props.transform.scale;
  const sw = m.width * k, maxOff = (sw - W) / 2;
  if (maxOff < 1) return [];
  const sp = c.props.speed || 1;
  const inside = pts.filter((p) => p.t >= c.in_point - 0.5 && p.t <= c.out_point + 0.5);
  if (!inside.length) return [];
  const raw = inside.map((p) => ({ t: Math.max(0, (p.t - c.in_point) / sp), v: Math.max(-maxOff, Math.min(maxOff, (0.5 - p.x) * sw)) }));
  // smooth the path (3-point average) and drop moves too small to notice, so the frame glides instead of jittering
  const smooth = raw.map((p, i) => ({ t: p.t, v: (raw[Math.max(0, i - 1)].v + p.v + raw[Math.min(raw.length - 1, i + 1)].v) / 3 }));
  const out: Keyframe[] = [];
  for (const p of smooth) {
    if (p.t > dur(c) + 0.01) break;
    if (!out.length || Math.abs(p.v - out[out.length - 1].v) > W * 0.03) out.push({ t: Number(p.t.toFixed(3)), v: Math.round(p.v) });
  }
  return out;
}

