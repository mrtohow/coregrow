import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addMedia, addText, deleteClip, docDuration, end, fillEnlargement, findClip, linkCandidates, linkClips, normalise, splitAllAt, moveClip, orientationOf, setOrientation, snap, splitClip, toggleTransition, trimClip, type Doc,
  frameAll, setSequenceSize, neutralWheels, puckToRgb, rgbToPuck, wheelChannels,
} from "../lib/cgproj.ts";

function empty(): Doc {
  return {
    format: "cgproj", format_version: 1, project: {}, captions: [], media: {},
    timeline: { name: "Main", width: 1920, height: 1080, fps: "25/1", color_space: "rec709", version: 1 },
    tracks: [],
    export: { resolution: "1920x1080", aspect: "16:9", codec: "h264", prores_profile: "hq", quality: "very_high", audio_codec: "aac",
      audio_bitrate_kbps: 320, allow_upscale: false, burn_captions: false },
  };
}
const clipVid = { id: "m1", kind: "video", duration_s: 10, audio: { codec: "aac" } };

test("adding video creates linked audio and places clips without overlap", () => {
  let d = addMedia(empty(), clipVid, 0);
  d = addMedia(d, clipVid, 0); // same position requested -> goes after the first
  const v = d.tracks.find((t) => t.kind === "video")!;
  const a = d.tracks.find((t) => t.kind === "audio")!;
  assert.equal(v.clips.length, 2);
  assert.equal(a.clips.length, 2);
  assert.equal(v.clips[1].start, 10);
  assert.equal(docDuration(d), 20);
});

test("move refuses overlaps; split and trim keep source bounds", () => {
  let d = addMedia(addMedia(empty(), clipVid, 0), clipVid, 0);
  const v = d.tracks.find((t) => t.kind === "video")!;
  const [c1, c2] = v.clips;
  assert.equal(moveClip(d, c2.id, 5), d, "overlap must be refused");
  d = moveClip(d, c2.id, 12);
  assert.equal(findClip(d, c2.id)!.clip.start, 12);
  d = splitClip(d, c1.id, 4);
  const vt = d.tracks.find((t) => t.kind === "video")!;
  assert.equal(vt.clips.length, 3);
  const right = vt.clips.find((c) => c.start === 4)!;
  assert.equal(right.in_point, 4);
  d = trimClip(d, right.id, "out", 100, 10);
  assert.equal(findClip(d, right.id)!.clip.out_point, 10, "cannot trim past the source end");
  d = trimClip(d, right.id, "in", -100);
  assert.ok(findClip(d, right.id)!.clip.in_point >= 0);
});

test("crossfade overlaps adjacent clips and toggles off cleanly", () => {
  let d = addMedia(addMedia(empty(), clipVid, 0), clipVid, 0);
  const [c1, c2] = d.tracks[0].clips;
  d = toggleTransition(d, c1.id, "crossfade", 0.5);
  assert.equal(d.tracks[0].transitions.length, 1);
  assert.equal(findClip(d, c2.id)!.clip.start, 9.5);
  d = toggleTransition(d, c1.id);
  assert.equal(d.tracks[0].transitions.length, 0);
  assert.equal(findClip(d, c2.id)!.clip.start, 10);
});

test("ripple delete closes the gap; snapping finds edges", () => {
  let d = addMedia(addMedia(empty(), clipVid, 0), clipVid, 0);
  const [c1, c2] = d.tracks[0].clips;
  assert.equal(snap(d, 9.93, 0.2, c2.id), 10);
  d = deleteClip(d, c1.id, true);
  assert.equal(findClip(d, c2.id)!.clip.start, 0);
  d = addText(d, 1, "Hello");
  const t = d.tracks.find((x) => x.kind === "text")!;
  assert.equal(t.clips[0].props.text, "Hello");
  assert.equal(end(t.clips[0]), 4);
});

// ---------------------------------------------------------------- v2: drag-and-drop, linked A/V, multi-track
import {
  activeVisuals, autoSequence, copyClips, dropMedia, duplicateClip, linkedIds, pasteClips, unlink, updateGroup, dur,
} from "../lib/cgproj.ts";

const song = { id: "s1", kind: "audio", duration_s: 30 };
const uhd = { id: "u1", kind: "video", duration_s: 8, audio: { codec: "aac" }, width: 3840, height: 2160, fps: "25/1" };

test("dropping a video creates V1 + A1 automatically with linked, synced audio", () => {
  const d = dropMedia(empty(), clipVid, 3);
  const v = d.tracks.filter((t) => t.kind === "video");
  const a = d.tracks.filter((t) => t.kind === "audio");
  assert.equal(v.length, 1); assert.equal(a.length, 1);
  assert.equal(v[0].clips[0].start, 3); assert.equal(a[0].clips[0].start, 3);
  assert.ok(v[0].clips[0].link && v[0].clips[0].link === a[0].clips[0].link);
});

test("dropping where the tracks are busy creates V2/A2 instead of refusing", () => {
  let d = dropMedia(empty(), clipVid, 0);
  d = dropMedia(d, clipVid, 2);
  assert.equal(d.tracks.filter((t) => t.kind === "video").length, 2);
  assert.equal(d.tracks.filter((t) => t.kind === "audio").length, 2);
  assert.deepEqual(d.tracks.map((t) => t.name), ["V1", "V2", "A1", "A2"]);
});

test("embedded audio can be separated or left out", () => {
  const sep = dropMedia(empty(), clipVid, 0, { audio: "separate" });
  assert.equal(sep.tracks.find((t) => t.kind === "audio")!.clips[0].link, null);
  const none = dropMedia(empty(), clipVid, 0, { audio: "video_only" });
  assert.equal(none.tracks.filter((t) => t.kind === "audio").length, 0);
  let d = dropMedia(empty(), clipVid, 0);
  const vid = d.tracks[0].clips[0].id;
  d = unlink(d, vid);
  assert.deepEqual(linkedIds(d, vid), [vid]);
});

test("an audio file creates its own audio track; several tracks play together", () => {
  let d = dropMedia(empty(), clipVid, 0);
  d = dropMedia(d, song, 0);
  const audio = d.tracks.filter((t) => t.kind === "audio");
  assert.equal(audio.length, 2);
  assert.equal(audio[1].clips[0].media_id, "s1");
  d = dropMedia(d, { id: "pip", kind: "video", duration_s: 4 }, 1);
  assert.equal(activeVisuals(d, 2).length, 2, "picture-in-picture: both video tracks active");
});

test("linked clips move, split and delete together", () => {
  let d = dropMedia(empty(), clipVid, 0);
  const v = d.tracks[0].clips[0].id;
  d = moveClip(d, v, 5);
  assert.equal(d.tracks.find((t) => t.kind === "audio")!.clips[0].start, 5);
  d = splitClip(d, v, 8);
  assert.equal(d.tracks.find((t) => t.kind === "audio")!.clips.length, 2);
  const right = d.tracks[0].clips.find((c) => c.start === 8)!;
  assert.equal(linkedIds(d, right.id).length, 2);
  d = deleteClip(d, right.id);
  assert.equal(d.tracks.flatMap((t) => t.clips).length, 2);
});

test("copy/paste and duplicate keep relative timing and create tracks when needed", () => {
  let d = dropMedia(empty(), clipVid, 0);
  const v = d.tracks[0].clips[0].id;
  d = duplicateClip(d, v);
  assert.equal(d.tracks[0].clips.length, 2);
  assert.equal(d.tracks[0].clips[1].start, 10);
  const items = copyClips(d, [v]);
  d = pasteClips(d, items, 5); // busy at 5s -> new tracks
  assert.equal(d.tracks.filter((t) => t.kind === "video").length, 2);
  const pasted = d.tracks[1].clips[0];
  assert.equal(pasted.start, 5);
  assert.equal(linkedIds(d, pasted.id).length, 2, "pasted copy is linked to its own pasted audio");
});

test("speed changes timeline length; first video sets the sequence", () => {
  let d = dropMedia(empty(), clipVid, 0);
  const c = { ...d.tracks[0].clips[0], props: { ...d.tracks[0].clips[0].props, speed: 0.5 } };
  assert.equal(dur(c), 20);
  const r = autoSequence(empty(), uhd);
  assert.ok(r.changed);
  assert.equal(r.doc.timeline.width, 3840); assert.equal(r.doc.timeline.fps, "25/1");
  assert.equal(autoSequence(d, uhd).changed, false, "never changes a timeline that already has clips");
});

test("group changes apply to every track in the group", () => {
  let d = dropMedia(dropMedia(empty(), song, 0), song, 0);
  const [a1, a2] = d.tracks;
  d = { ...d, tracks: d.tracks.map((t) => ({ ...t, group: "Music" })) };
  d = updateGroup(d, a1.id, { muted: true });
  assert.ok(d.tracks.every((t) => t.muted));
  assert.equal(a2.id, d.tracks[1].id);
});


test("switching to vertical keeps the quality class, fills the frame and is reversible", () => {
  let d = addMedia(empty(), { ...clipVid, width: 1920, height: 1080 }, 0);
  d = addText(d, 0);
  const v = setOrientation(d, "vertical");
  assert.equal(orientationOf(v), "vertical");
  assert.deepEqual([v.timeline.width, v.timeline.height], [1080, 1920]);
  assert.equal(v.export.aspect, "9:16");
  const video = v.tracks.find((t) => t.kind === "video")!.clips[0];
  assert.equal(video.props.transform.fit, "fill");
  const title = v.tracks.find((t) => t.kind === "text")!.clips[0];
  assert.equal(title.props.transform.fit, "fit"); // titles are not cropped
  assert.ok(Math.abs(fillEnlargement(v, { width: 1920, height: 1080 }) - 1920 / 1080) < 1e-9);
  const sq = setOrientation(v, "square");
  assert.deepEqual([sq.timeline.width, sq.timeline.height], [1080, 1080]);
  const back = setOrientation(sq, "horizontal");
  assert.deepEqual([back.timeline.width, back.timeline.height], [1920, 1080]);
  assert.equal(back.export.aspect, "16:9");
  // 720p stays 720p; a clip the user repositioned keeps its own framing
  let e = addMedia({ ...empty(), timeline: { ...empty().timeline, width: 1280, height: 720 } }, clipVid, 0);
  const id = e.tracks.find((t) => t.kind === "video")!.clips[0].id;
  e = { ...e, tracks: e.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => c.id === id ? { ...c, props: { ...c.props, transform: { ...c.props.transform, x: 100, fit: "fit" as const } } } : c) })) };
  const ev = setOrientation(e, "vertical");
  assert.deepEqual([ev.timeline.width, ev.timeline.height], [720, 1280]);
  assert.equal(ev.tracks.find((t) => t.kind === "video")!.clips[0].props.transform.fit, "fit");
});


test("cut all tracks at playhead, and unlink / relink video with its own audio", () => {
  let d = addMedia(empty(), clipVid, 0); // V1 + linked A1, 0..10s
  d = addText(d, 2);                     // title 2..5s
  const cut = splitAllAt(d, 3);
  for (const t of cut.tracks) assert.equal(t.clips.length, 2, `${t.kind} cut once`);
  const v = d.tracks.find((t) => t.kind === "video")!.clips[0];
  const u = unlink(d, v.id);
  assert.equal(findClip(u, v.id)!.clip.link, null);
  // moved audio out of sync by 0.5s: still linkable, and the offset is reported
  const a = u.tracks.find((t) => t.kind === "audio")!.clips[0];
  const moved = { ...u, tracks: u.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => c.id === a.id ? { ...c, start: 0.5 } : c) })) };
  const cand = linkCandidates(moved, v.id);
  assert.deepEqual(cand.ids, [a.id]);
  assert.equal(cand.offset, 0.5);
  const re = linkClips(moved, [v.id, ...cand.ids]);
  assert.ok(findClip(re, v.id)!.clip.link && findClip(re, v.id)!.clip.link === findClip(re, a.id)!.clip.link);
});

test("old projects get gamma 1 when opened", () => {
  const d = addMedia(empty(), clipVid, 0);
  const old = { ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => { const { gamma, ...g } = c.props.grade as any; return { ...c, props: { ...c.props, grade: g } }; }) })) };
  const n = normalise(old as any);
  assert.equal(n.tracks[0].clips[0].props.grade.gamma, 1);
});

test("colour wheels: same maths as the export, puck round trip, old projects get neutral wheels", () => {
  assert.equal(wheelChannels(neutralWheels()), null);
  const w = neutralWheels();
  w.lift.y = 0.2; w.gain.r = 0.5; w.gamma.y = 1; w.offset.b = -0.1;
  const ch = wheelChannels(w)!;
  // backend test_wheel_maths_matches_formula checks the same numbers
  assert.deepEqual(ch.r, [0.1, 1.5, 0.5, 0]);
  assert.deepEqual(ch.b.map((v) => Number(v.toFixed(4))), [0.1, 1, 0.5, -0.05]);
  const push = puckToRgb(0.4, -0.3);
  const back = rgbToPuck({ ...push, y: 0 });
  assert.ok(Math.abs(back.x - 0.4) < 1e-3 && Math.abs(back.y + 0.3) < 1e-3);
  assert.ok(push.r < 0 && push.b > 0);  // down-right on the wheel = cooler / bluer
  const d = addMedia(empty(), clipVid, 0);
  const old = normalise({ ...d, tracks: d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, props: { ...c.props, grade: { exposure: 1 } as any } })) })) });
  const g = old.tracks[0].clips[0].props.grade;
  assert.equal(g.exposure, 1);
  assert.deepEqual(g.wheels.gain, { r: 0, g: 0, b: 0, y: 0 });
});

test("new footage fills the sequence; resolution presets keep or refill the frame; frame all", () => {
  let d = addMedia(empty(), clipVid, 0);
  const v = () => d.tracks.find((t) => t.kind === "video")!.clips[0];
  assert.equal(v().props.transform.fit, "fill");
  d = frameAll(d, "fit");
  assert.equal(v().props.transform.fit, "fit");
  d = setSequenceSize(d, 1280, 720);  // same shape: untouched
  assert.deepEqual([d.timeline.width, d.timeline.height, v().props.transform.fit], [1280, 720, "fit"]);
  d = setSequenceSize(d, 1080, 1920);  // landscape -> vertical: refill so there are no black bars
  assert.deepEqual([d.timeline.width, d.timeline.height, v().props.transform.fit, d.export.aspect], [1080, 1920, "fill", "9:16"]);
  d = frameAll(d, "stretch");
  assert.deepEqual(v().props.transform, { x: 0, y: 0, scale: 1, rotation: 0, fit: "stretch" });
  assert.equal(d.tracks.find((t) => t.kind === "audio")!.clips[0].props.transform.fit, "fill");  // audio untouched
});

test("the first video sets the sequence (size, rate, shape) even with titles or audio already there", () => {
  let d = addText(empty(), 0);
  const vert = { id: "v", kind: "video", width: 1080, height: 1920, fps: "30/1", duration_s: 5 };
  const a = autoSequence(d, vert);
  assert.ok(a.changed);
  assert.deepEqual([a.doc.timeline.width, a.doc.timeline.height, a.doc.timeline.fps, a.doc.export.aspect], [1080, 1920, "30/1", "9:16"]);
  d = addMedia(a.doc, vert, 0);
  assert.equal(autoSequence(d, { ...vert, width: 3840, height: 2160 }).changed, false);  // later clips don't change it
});

test("pro tools: new transitions overlap, keyframes interpolate, freeze inserts a still, reverse splits from the end, markers", async () => {
  const { addMarker, freezeFrame, kfAt, removeMarker, setReverse, transitionLook } = await import("../lib/cgproj.ts");
  // two adjacent video clips with a push transition: the second starts early and both move
  let d = addMedia(empty(), clipVid, 0, "video_only");
  d = addMedia(d, clipVid, 10, "video_only");
  const tr = d.tracks.find((t) => t.kind === "video")!;
  const [a, b] = [...tr.clips].sort((x, y) => x.start - y.start);
  d = toggleTransition(d, a.id, "push_left", 1);
  const t2 = d.tracks.find((t) => t.id === tr.id)!;
  const b2 = findClip(d, b.id)!.clip;
  assert.equal(b2.start, 9);
  const mid = 9.5;
  const la = transitionLook(t2, findClip(d, a.id)!.clip, mid), lb = transitionLook(t2, b2, mid);
  assert.ok(la.dx < 0 && lb.dx > 0, "outgoing moves left, incoming arrives from the right");
  assert.equal(transitionLook(t2, b2, 9.0).dx, 1);
  // wipe uses a clip path, dips do not overlap
  const w = toggleTransition(toggleTransition(d, a.id), a.id, "wipe_up", 1);
  assert.match(transitionLook(w.tracks.find((t) => t.id === tr.id)!, findClip(w, b.id)!.clip, 9.5).clipPath || "", /inset\(50/);
  const dip = toggleTransition(toggleTransition(d, a.id), a.id, "dip_to_black", 1);
  assert.equal(findClip(dip, b.id)!.clip.start, 10);

  // keyframes: straight lines between points, held before and after
  const c = { ...a, props: { ...a.props, keyframes: { rotation: [{ t: 1, v: 0 }, { t: 3, v: 90 }] } } };
  assert.equal(kfAt(c, "rotation", 0, 5), 0);
  assert.equal(kfAt(c, "rotation", 2, 5), 45);
  assert.equal(kfAt(c, "rotation", 9, 5), 90);
  assert.equal(kfAt(c, "scale", 2, 1.5), 1.5);

  // freeze frame at 4s: a 2s still, the rest moves along by 2s
  let f = addMedia(empty(), clipVid, 0);
  const v = f.tracks.find((t) => t.kind === "video")!.clips[0];
  f = addMarker(f, 6, "after");
  f = freezeFrame(f, v.id, 4, 2);
  const vids = f.tracks.find((t) => t.kind === "video")!.clips.sort((x, y) => x.start - y.start);
  assert.deepEqual(vids.map((x) => [x.start, !!x.props.freeze]), [[0, false], [4, true], [6, false]]);
  assert.equal(vids[1].in_point, 4);
  assert.equal(docDuration(f), 12);
  assert.equal(f.markers![0].t, 8);
  const auds = f.tracks.find((t) => t.kind === "audio")!.clips.sort((x, y) => x.start - y.start);
  assert.deepEqual(auds.map((x) => x.start), [0, 6], "the sound after the freeze moves too");
  assert.equal(removeMarker(f, 0).markers!.length, 0);

  // reverse: whole linked group; splitting a reversed clip takes the first half from the end of the source
  let r = addMedia(empty(), clipVid, 0);
  const rv = r.tracks.find((t) => t.kind === "video")!.clips[0];
  r = setReverse(r, rv.id, true);
  assert.ok(r.tracks.every((t) => t.clips.every((x) => x.props.reverse)));
  r = splitClip(r, rv.id, 3);
  const parts = r.tracks.find((t) => t.kind === "video")!.clips.sort((x, y) => x.start - y.start);
  assert.deepEqual(parts.map((x) => [x.in_point, x.out_point]), [[7, 10], [0, 7]]);
});

test("speed ramps: lengths match the export, splitting keeps every frame in place, overlays land on a graphics track", async () => {
  const { RAMP_PRESETS, addOverlay, defaultProps, dur, setRamp, srcAt } = await import("../lib/cgproj.ts");
  const mk = (len: number, ramp: any[]) => ({ id: "c", media_id: "m", start: 0, in_point: 0, out_point: len, link: null, effects: [], props: { ...defaultProps(), ramp } }) as any;
  // the same numbers backend/app/services/cgproj.py gives (ClipDoc.duration)
  assert.ok(Math.abs(dur(mk(8, [{ at: 0, speed: 1 }, { at: 0.5, speed: 4 }, { at: 1, speed: 4 }])) - 2.986889229780025) < 1e-9);
  assert.ok(Math.abs(dur(mk(6, RAMP_PRESETS.find((p) => p.id === "hero")!.ramp)) - 7.7764006136040456) < 1e-9);
  assert.equal(dur(mk(8, [{ at: 0.5, speed: 2 }])), 8);  // one point is not a ramp
  // srcAt runs from 0 to the full source length
  const c = mk(8, [{ at: 0, speed: 1 }, { at: 0.5, speed: 4 }, { at: 1, speed: 4 }]);
  assert.equal(srcAt(c, 0).src, 0);
  assert.ok(Math.abs(srcAt(c, dur(c)).src - 8) < 1e-9);
  assert.ok(srcAt(c, 0.1).speed < srcAt(c, dur(c) - 0.1).speed);

  let d = addMedia(empty(), clipVid, 0, "linked");
  const v = d.tracks.find((t) => t.kind === "video")!.clips[0];
  d = setRamp(d, v.id, RAMP_PRESETS.find((p) => p.id === "montage")!.ramp);
  const vv = findClip(d, v.id)!.clip;
  const a = d.tracks.find((t) => t.kind === "audio")!.clips[0];
  assert.ok(Math.abs(dur(a) - dur(vv)) < 1e-9 && dur(vv) < 10);  // linked sound ramps too
  const total = dur(vv), cutAt = total * 0.47, srcCut = srcAt(vv, cutAt).src;
  d = splitClip(d, v.id, cutAt);
  const parts = d.tracks.find((t) => t.kind === "video")!.clips.sort((x, y) => x.start - y.start);
  assert.equal(parts.length, 2);
  assert.ok(Math.abs(end(parts[0]) - cutAt) < 1e-6 && Math.abs(end(parts[1]) - total) < 1e-6);
  assert.ok(Math.abs(parts[1].in_point - srcCut) < 1e-9);
  // a ramp that would run into the next clip is refused
  let d2 = addMedia(empty(), clipVid, 0, "video_only");
  d2 = addMedia(d2, clipVid, 10, "video_only");
  const first = d2.tracks.find((t) => t.kind === "video")!.clips.sort((x, y) => x.start - y.start)[0];
  assert.throws(() => setRamp(d2, first.id, [{ at: 0, speed: 0.5 }, { at: 1, speed: 0.5 }]));

  const sticker = { id: "st", kind: "image", filename: "sticker-emoji-1f525.png", width: 1024, height: 1024 };
  let d3 = addOverlay(empty(), sticker, 2);
  d3 = addOverlay(d3, sticker, 3);  // overlaps the first: goes onto a second graphics track
  const g = d3.tracks.filter((t) => t.kind === "graphics");
  assert.equal(g.length, 2);
  assert.equal(g[0].clips[0].props.transform.scale, 0.3);
  assert.equal(g[0].clips[0].props.label, "sticker-emoji-1f525");
});

test("multi-select: select all, move together, delete together", async () => {
  const { allClipIds, deleteClips, moveClips, expandSelection } = await import("../lib/cgproj.ts");
  let d = addMedia(empty(), clipVid, 0, "linked");
  d = addMedia(d, clipVid, 10, "linked");
  d = addText(d, 2);
  const ids = allClipIds(d);
  assert.equal(ids.length, 5);  // 2 video + 2 linked audio + 1 title
  // picking one video clip brings its own sound along
  const v = d.tracks.find((t) => t.kind === "video")!.clips[0];
  assert.equal(expandSelection(d, [v.id]).length, 2);
  // everything moves by the same amount; nothing can go before 0
  const moved = moveClips(d, ids, 3);
  assert.deepEqual(moved.tracks.flatMap((t) => t.clips.map((c) => c.start)).sort((a, b) => a - b),
    d.tracks.flatMap((t) => t.clips.map((c) => c.start + 3)).sort((a, b) => a - b));
  const back = moveClips(moved, ids, -100);
  assert.equal(Math.min(...back.tracks.flatMap((t) => t.clips.map((c) => c.start))), 0);
  // moving just the first clip onto the second is refused
  assert.equal(moveClips(d, [v.id], 5), d);
  // delete them all (ripple too)
  assert.equal(deleteClips(d, ids).tracks.flatMap((t) => t.clips).length, 0);
  const second = d.tracks.find((t) => t.kind === "video")!.clips.find((c) => c.start === 10)!;
  const rip = deleteClips(d, [v.id], true);
  assert.equal(findClip(rip, second.id)!.clip.start, 0);
});
