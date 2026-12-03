import assert from "node:assert/strict";
import { test } from "node:test";
import { addMedia, cutRanges, defaultProps, end, findClip, normalise, type Doc } from "../lib/cgproj.ts";
import { captionsFromWords, cutToBeats, fillerRanges, pauseRanges, reframeKeyframes, timelineWords } from "../lib/aiedit.ts";

const empty = (): Doc => normalise({ timeline: { name: "T", width: 1920, height: 1080, fps: "25/1", version: 1 } as any, tracks: [], captions: [],
  export: { aspect: "16:9" } as any, media: {}, markers: [] } as any);
const talk = { id: "m1", kind: "video", duration_s: 20, width: 1920, height: 1080, audio: { codec: "aac" } };
const W = (w: string, s: number, e: number) => ({ w, s, e });
const tr = { words: [W("Hello", 0.2, 0.6), W("um", 0.7, 0.9), W("everyone.", 1.0, 1.6), W("This", 4.0, 4.3), W("is", 4.4, 4.5), W("great.", 4.6, 5.0)], segments: [] };

test("transcript words map onto the timeline; fillers and pauses become cut ranges", () => {
  let d = addMedia(empty(), talk, 0, "linked");
  const words = timelineWords(d, { m1: tr });
  assert.equal(words.length, 6);
  assert.deepEqual(words.filter((w) => w.filler).map((w) => w.w), ["um"]);
  const f = fillerRanges(words);
  assert.equal(f.length, 1);
  assert.ok(f[0][0] >= 0.6 && f[0][0] < 0.7 && f[0][1] > 0.9 && f[0][1] <= 1.0);
  // a silence in the source (1.9-4.0) becomes a pause range on the timeline, keeping 0.15s each side
  const p = pauseRanges(d, { m1: [[1.95, 3.95]] }, 0.15, 0.3);
  assert.deepEqual(p.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]), [[2.1, 3.8]]);
  // captions: fillers dropped, break at the full stop
  const caps = captionsFromWords(words, 4);
  assert.deepEqual(caps.map((c) => c.text), ["Hello everyone.", "This is great."]);
  assert.equal(caps[0].words!.length, 2);
});

test("cutting ranges keeps picture and sound in sync, moves captions and leaves music alone", () => {
  let d = addMedia(empty(), talk, 0, "linked");
  d = { ...d, tracks: [...d.tracks, { ...d.tracks.find((t) => t.kind === "audio")!, id: "music", name: "Music", role: "music",
    clips: [{ id: "mus", media_id: "song", start: 0, in_point: 0, out_point: 20, link: null, effects: [], props: defaultProps() }] }],
    captions: [{ start: 4.0, end: 5.0, text: "This is great.", words: [{ s: 4.0, e: 4.3, w: "This" }, { s: 4.4, e: 4.5, w: "is" }, { s: 4.6, e: 5.0, w: "great." }] }] };
  const out = cutRanges(d, [[2.1, 3.8], [0.6, 1.1]], ["music"]);
  const v = out.tracks.find((t) => t.kind === "video")!.clips.sort((a, b) => a.start - b.start);
  const a = out.tracks.find((t) => t.kind === "audio" && t.id !== "music")!.clips.sort((x, y) => x.start - y.start);
  assert.equal(v.length, 3);
  assert.deepEqual(v.map((c) => [+c.start.toFixed(3), +c.in_point.toFixed(3)]), a.map((c) => [+c.start.toFixed(3), +c.in_point.toFixed(3)]));
  assert.ok(Math.abs(end(v[2]) - (20 - 1.7 - 0.5)) < 1e-6);  // 2.2s shorter, no gaps
  assert.equal(findClip(out, "mus")!.clip.out_point, 20);  // music untouched
  assert.ok(Math.abs(out.captions[0].start - (4.0 - 2.2)) < 1e-6 && Math.abs(out.captions[0].words![0].s - 1.8) < 1e-6);
});

test("cut to the beat and reframe keyframes", () => {
  let d = addMedia(empty(), { ...talk, id: "a", audio: {} }, 0, "video_only");
  d = addMedia(d, { ...talk, id: "b", audio: {} }, 20, "video_only");
  const vt = d.tracks.find((t) => t.kind === "video")!;
  const beats = Array.from({ length: 60 }, (_, i) => i * 0.5);  // 120 BPM
  const r = cutToBeats(d, vt.id, beats, 4);
  const clips = r.doc.tracks.find((t) => t.id === vt.id)!.clips.sort((x, y) => x.start - y.start);
  assert.equal(r.changed, 2);
  assert.ok(clips.every((c) => Math.abs(((end(c) / 2) % 1)) < 1e-9 || Math.abs((end(c) / 2) % 1 - 1) < 1e-9));  // ends on every 4th beat (2 s)
  assert.ok(Math.abs(clips[1].start - end(clips[0])) < 1e-9);
  // vertical frame: subject on the right third moves the picture left, within the frame
  const vd: Doc = { ...d, timeline: { ...d.timeline, width: 1080, height: 1920 } };
  const c = { ...vd.tracks.find((t) => t.kind === "video")!.clips[0], props: { ...defaultProps(), transform: { x: 0, y: 0, scale: 1, rotation: 0, fit: "fill" as const } } };
  const kf = reframeKeyframes(vd, c, talk, [{ t: 0, x: 0.5, y: 0.5 }, { t: 5, x: 0.7, y: 0.5 }, { t: 10, x: 0.7, y: 0.5 }]);
  assert.ok(kf.length >= 2 && kf[0].v > kf[kf.length - 1].v);
  const sw = 1920 * (1920 / 1080);
  assert.ok(kf[kf.length - 1].v < 0 && kf[kf.length - 1].v >= -(sw - 1080) / 2);
});
