import assert from "node:assert/strict";
import { test } from "node:test";
import { addMedia, dropMedia, dropMediaGroup, end, findClip, normalise, synchronize, syncGroups, type Doc } from "../lib/cgproj.ts";
import { pickSource } from "../lib/proxies.ts";

const empty = (): Doc => normalise({ timeline: { name: "T", width: 1920, height: 1080, fps: "25/1", version: 1 } as any, tracks: [], captions: [],
  export: { aspect: "16:9" } as any, media: {}, markers: [] } as any);
const vid = (id: string, s: number) => ({ id, kind: "video", duration_s: s, width: 1920, height: 1080, audio: { codec: "aac" } });
const wav = (id: string, s: number) => ({ id, kind: "audio", duration_s: s });
const clipsOf = (d: Doc, kind: string) => d.tracks.filter((t) => t.kind === kind).map((t) => t.clips.map((c) => [c.media_id, c.start]));

test("files dropped below the tracks go one after another onto new tracks", () => {
  let d = addMedia(empty(), vid("a", 10), 0);
  d = dropMediaGroup(d, [vid("b", 4), vid("c", 6)], 2, { newTrack: true });
  assert.deepEqual(clipsOf(d, "video"), [[["a", 0]], [["b", 2], ["c", 6]]]);
  assert.deepEqual(clipsOf(d, "audio"), [[["a", 0]], [["b", 2], ["c", 6]]]);
  // picture and its own sound stay linked
  const v = d.tracks[1].clips[0], a = d.tracks.filter((t) => t.kind === "audio")[1].clips[0];
  assert.ok(v.link && v.link === a.link);
  // dropped on V1 where there is no room: a new track instead of overwriting
  const e = dropMediaGroup(d, [vid("x", 3), wav("s", 5)], 1, { trackId: d.tracks[0].id });
  assert.equal(e.tracks.filter((t) => t.kind === "video").length, 3);
  assert.ok(e.tracks.some((t) => t.kind === "audio" && t.clips.length === 1 && t.clips[0].media_id === "s" && t.clips[0].start === 1));
});

test("synchronize by audio offset lines up the same moment and moves linked sound too", () => {
  // camera on V1/A1 from 0; recorder on A2 from 0; the recorder's second 0 is the camera's second 2.5
  let d = addMedia(empty(), vid("cam", 20), 0);
  d = dropMediaGroup(d, [wav("rec", 15)], 0, { newTrack: true });
  const cam = d.tracks[0].clips[0].id;
  const rec = d.tracks.find((t) => t.kind === "audio" && t.clips[0].media_id === "rec")!.clips[0].id;
  const s = synchronize(d, cam, [{ id: rec, offset: 2.5 }], "audio");
  assert.equal(findClip(s, rec)!.clip.start, 2.5);
  assert.equal(findClip(s, cam)!.clip.start, 0);
  // the other way round would start before 0: everything moves later instead
  const back = synchronize(d, rec, [{ id: cam, offset: -2.5 }], "audio");
  assert.equal(findClip(back, cam)!.clip.start, 0);
  assert.equal(findClip(back, rec)!.clip.start, 2.5);
  // the camera's linked sound moved with its picture
  const camAudio = back.tracks.find((t) => t.kind === "audio" && t.clips.some((c) => c.media_id === "cam"))!.clips[0];
  assert.equal(camAudio.start, 0);
});

test("synchronize by start/end, and a clip with no room moves to a free track", () => {
  let d = addMedia(empty(), vid("a", 10), 0);
  d = addMedia(d, vid("b", 4), 10);  // V1: a [0-10], b [10-14]
  d = dropMediaGroup(d, [vid("c", 4)], 20, { newTrack: true });
  const [a, b] = d.tracks[0].clips.map((c) => c.id);
  const c = d.tracks[1].clips[0].id;
  const s = synchronize(d, a, [{ id: c }], "start");
  assert.equal(findClip(s, c)!.clip.start, 0);
  const e = synchronize(d, a, [{ id: c }], "end");
  assert.equal(end(findClip(e, c)!.clip), 10);
  // b synced to a's start can't stay on V1 (a is there): it goes to a free picture track
  const f = synchronize(d, a, [{ id: b }], "start");
  const fb = findClip(f, b)!;
  assert.equal(fb.clip.start, 0);
  assert.notEqual(fb.track.id, d.tracks[0].id);
  // one clip per linked group
  assert.deepEqual(syncGroups(d, [a, ...d.tracks.filter((t) => t.kind === "audio")[0].clips.map((x) => x.id), c]).length, 3);
});

test("Toggle Proxies picks the file the monitor plays", () => {
  const ok = { proxy_url: "P", original_url: "O", original_playable: true };
  const log = { proxy_url: "P", original_url: "O", original_playable: false };
  assert.deepEqual(pickSource(ok, true), { src: "P", proxy: true });
  assert.deepEqual(pickSource(ok, false), { src: "O", proxy: false });
  assert.deepEqual(pickSource(log, false), { src: "P", proxy: true, why: "cant_play" });
  assert.deepEqual(pickSource(ok, false, true), { src: "P", proxy: true, why: "cant_play" });  // original failed here
  assert.deepEqual(pickSource({ proxy_url: null, original_url: "O", original_playable: true }, true), { src: "O", proxy: false, why: "proxy_not_ready" });
});

test("click an empty space between clips and Delete closes it (linked sound moves too)", async () => {
  const { gapAt, closeGap } = await import("../lib/cgproj.ts");
  let d = addMedia(empty(), vid("a", 4), 0);
  d = dropMedia(d, vid("b", 3), 10, { trackId: d.tracks[0].id });  // V1: a [0-4], gap [4-10], b [10-13]
  const v1 = d.tracks[0];
  assert.deepEqual(gapAt(v1, 6), { start: 4, end: 10 });
  assert.equal(gapAt(v1, 2), null);   // on a clip
  assert.equal(gapAt(v1, 20), null);  // after the last clip
  const r = closeGap(d, v1.id, 4, 10);
  assert.equal(r.error, undefined);
  const b = r.doc.tracks[0].clips.find((c) => c.media_id === "b")!;
  assert.equal(b.start, 4);
  const bSound = r.doc.tracks.find((t) => t.kind === "audio")!.clips.find((c) => c.media_id === "b")!;
  assert.equal(bSound.start, 4);  // still in sync
  // the linked sound has no room (something sits in the gap on A1): refused, nothing changes
  const blocked = dropMedia(d, wav("m", 2), 6, { trackId: d.tracks.find((t) => t.kind === "audio")!.id });
  const x = closeGap(blocked, v1.id, 4, 10);
  assert.ok(x.error && /no room/.test(x.error));
  assert.equal(x.doc, blocked);
});

test("editing tools: ripple, rolling, rate stretch, slip, track select forward", async () => {
  const { rippleTrim, rollEdit, rateStretch, slipClip, selectForward, dur: len } = await import("../lib/cgproj.ts");
  // V1/A1: a [0-4] then b [4-7], each linked to its own sound; sources are 10 s long
  let d = addMedia(empty(), vid("a", 4), 0);
  d = dropMedia(d, vid("b", 3), 4, { trackId: d.tracks[0].id });
  const v = (x: Doc) => x.tracks[0].clips.map((c) => [c.media_id, +c.start.toFixed(3), +len(c).toFixed(3)]);
  const a1 = (x: Doc) => x.tracks.find((t) => t.kind === "audio")!.clips.map((c) => [c.media_id, +c.start.toFixed(3), +len(c).toFixed(3)]);
  const base = d;
  const A = base.tracks[0].clips[0].id, B = base.tracks[0].clips[1].id;
  // Ripple: shorten a by 1 s at its end → b moves up, sound too
  let r = rippleTrim(base, A, "out", -1, 10);
  assert.deepEqual(v(r), [["a", 0, 3], ["b", 3, 3]]);
  assert.deepEqual(a1(r), [["a", 0, 3], ["b", 3, 3]]);
  // Ripple at the head: a stays at 0, loses its first second, b moves up
  r = rippleTrim(base, A, "in", 1, 10);
  assert.deepEqual(v(r), [["a", 0, 3], ["b", 3, 3]]);
  assert.equal(r.tracks[0].clips[0].in_point, 1);
  // Rolling: move the cut 1 s later → a longer, b shorter, total the same
  r = rollEdit(base, A, "out", 1, () => 10);
  assert.deepEqual(v(r), [["a", 0, 5], ["b", 5, 2]]);
  assert.equal(r.tracks[0].clips[1].in_point, 1);
  // Rate stretch: drag b's end 3 s later → 6 s long at half speed
  r = rateStretch(base, B, "out", 3);
  assert.deepEqual(v(r), [["a", 0, 4], ["b", 4, 6]]);
  assert.equal(r.tracks[0].clips[1].props.speed, 0.5);
  assert.equal(rateStretch(base, A, "out", 1), base);  // would run into b: refused
  // Slip: drag b left 2 s → shows 2 s later in the source, same place and length
  r = slipClip(base, B, -2, 10);
  assert.deepEqual(v(r), v(base));
  assert.deepEqual([r.tracks[0].clips[1].in_point, r.tracks[0].clips[1].out_point], [2, 5]);
  assert.equal(slipClip(base, B, 1, 10), base);  // already at the start of its source
  // Track select forward
  assert.equal(selectForward(base, 4).length, 2);  // b and its sound
  assert.equal(selectForward(base, 0).length, 4);
});
