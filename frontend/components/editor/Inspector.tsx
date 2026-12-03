"use client";
import { ArrowDown, ArrowUp, Link2, Plus, Trash2, Unlink } from "lucide-react";
import { ReactNode, useEffect, useRef, useState } from "react";
import { Clip, Doc, dur, findClip, Fit, fits, frameAll, freezeFrame, ramped, RampPoint, setRamp, srcAt, linkedIds, Mask, setReverse, setSequenceSize, setTransition, moveTrack, removeTrack, toggleTransition, Track, TRANSITION_LIST, transitionName, unlink, updateClip, updateGroup } from "@/lib/cgproj";
import { api, API_URL } from "@/lib/api";
import { PROFILE_LABEL } from "@/lib/format";
import { styleOf } from "@/lib/titles";
import { TitleControls } from "./TitleControls";
import { SpeedRamp } from "./SpeedRamp";
import { uploadFile } from "@/lib/upload";
import { Badge, Button, Input, Label, Select, Textarea } from "../ui";

const EFFECTS = ["blur", "sharpen", "vignette", "denoise", "stabilise", "grain", "black_white", "chroma_key", "lut"];
const EFFECT_NAME: Record<string, string> = { chroma_key: "Green screen (chroma key)", black_white: "Black & white", denoise: "Noise reduction" };
const KF_NAME: Record<string, string> = { x: "Position X", y: "Position Y", scale: "Scale", rotation: "Rotation", opacity: "Opacity", volume: "Volume" };

export function Slider({ label, value, min, max, step = 1, onChange, unit = "", reset = 0 }: { label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; unit?: string; reset?: number }) {
  return (
    <div>
      <div className="flex items-center justify-between text-[11px] text-ink-300">
        <span>{label}</span>
        <button className="tabular-nums hover:text-ink-50" title="Reset" onClick={() => onChange(reset)}>{value.toFixed(step < 1 ? 2 : 0)}{unit}</button>
      </div>
      <input type="range" className="w-full" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label} />
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <div className="space-y-2.5 border-b border-ink-700 p-3"><div className="text-[11px] font-semibold uppercase tracking-wider text-ink-400">{title}</div>{children}</div>;
}

export function Inspector({ doc, clipId, trackId, media, luts, playhead, onChange, onSelectTrack, onLutsChanged = () => {} }: {
  doc: Doc; clipId: string | null; trackId: string | null; media: Record<string, any>; luts: any[]; playhead: number; onLutsChanged?: () => void;
  onChange: (d: Doc) => void; onSelectTrack: (id: string | null) => void;
}) {
  const f = clipId ? findClip(doc, clipId) : null;
  const [err, setErr] = useState<string | null>(null);
  if (!f) {
    const tr = trackId ? doc.tracks.find((t) => t.id === trackId) : null;
    if (tr) return <TrackPanel doc={doc} track={tr} onChange={onChange} onSelectTrack={onSelectTrack} />;
    return <SequencePanel doc={doc} onChange={onChange} />;
  }
  const { clip, track } = f;
  const m = clip.media_id ? media[clip.media_id] : null;
  const set = (fn: (c: Clip) => Clip) => onChange(updateClip(doc, clip.id, fn));
  const p = clip.props;
  const g = p.grade;
  const setG = (k: string, v: any) => set((c) => ({ ...c, props: { ...c.props, grade: { ...c.props.grade, [k]: v } } }));
  const setP = (k: string, v: any) => set((c) => ({ ...c, props: { ...c.props, [k]: v } }));
  const setT = (k: string, v: any) => set((c) => ({ ...c, props: { ...c.props, transform: { ...c.props.transform, [k]: v } } }));
  const profile = g.input_profile || m?.color_profile || "unknown";
  const compatibleLuts = luts.filter((l) => l.value?.input_profile === profile);
  const rel = Math.max(0, playhead - clip.start);
  const transition = track.transitions.find((x) => x.from_clip === clip.id);
  const linked = linkedIds(doc, clip.id);
  const visual = track.kind === "video" || track.kind === "graphics";
  const setMask = (patch: Partial<Mask> | null) => setP("mask", patch === null ? null : { ...(p.mask || { shape: "rectangle", x: 0.5, y: 0.5, w: 0.6, h: 0.6, feather: 0.02, invert: false }), ...patch });
  /** Speed changes the clip's length on the timeline; linked audio changes with it so sync holds. */
  function setSpeed(v: number) {
    const sp = Math.min(16, Math.max(0.1, v));
    const length = (clip.out_point - clip.in_point) / sp;
    for (const id of linked) {
      const x = findClip(doc, id)!;
      if (!fits(x.track, x.clip.start, length, id)) { setErr(`At ${sp}× the clip would overlap the next clip on ${x.track.name}. Make room first.`); return; }
    }
    setErr(null);
    let d = doc;
    for (const id of linked) d = updateClip(d, id, (c) => ({ ...c, props: { ...c.props, speed: sp } }));
    onChange(d);
  }

  return (
    <div className="text-sm">
      <div className="sticky top-0 z-10 border-b border-ink-700 bg-ink-900 px-3 py-2 text-xs font-semibold text-ink-50">Effect Controls</div>
      <Section title="Clip">
        <p className="truncate text-xs text-ink-100">{m?.filename || "Title"}</p>
        {m && <p className="text-[11px] text-ink-400">{m.width ? `${m.width}×${m.height} · ` : ""}{m.fps ? `${m.fps} fps · ` : ""}{m.duration_s?.toFixed(2)}s</p>}
        <div className="grid grid-cols-3 gap-2 text-[11px]">
          <div><Label>Start</Label><Input type="number" step={0.04} value={clip.start.toFixed(2)} onChange={(e) => set((c) => ({ ...c, start: Math.max(0, Number(e.target.value)) }))} /></div>
          <div><Label>In</Label><Input type="number" step={0.04} value={clip.in_point.toFixed(2)} onChange={(e) => set((c) => ({ ...c, in_point: Math.max(0, Math.min(Number(e.target.value), c.out_point - 0.1)) }))} /></div>
          <div><Label>Out</Label><Input type="number" step={0.04} value={clip.out_point.toFixed(2)} onChange={(e) => set((c) => ({ ...c, out_point: Math.max(c.in_point + 0.1, Math.min(Number(e.target.value), p.freeze ? 1e9 : m?.duration_s || 1e9)) }))} /></div>
        </div>
        {clip.link && (
          <div className="flex items-center justify-between rounded bg-ink-800 px-2 py-1 text-[11px]">
            <span className="flex items-center gap-1 text-ink-200"><Link2 className="h-3 w-3" /> Linked with {linked.length - 1} clip(s) — moves, trims and speed stay in sync</span>
            <Button size="sm" variant="ghost" onClick={() => onChange(unlink(doc, clip.id))} title="Separate picture and sound"><Unlink className="h-3 w-3" /> Unlink</Button>
          </div>
        )}
        {clip.media_id && m?.kind !== "image" && ramped(clip) && (
          <p className="text-[11px] text-ink-300">Speed: ramp (see Speed ramp below).</p>
        )}
        {clip.media_id && m?.kind !== "image" && !ramped(clip) && (
          <div>
            <Slider label="Speed" reset={1} value={p.speed || 1} min={0.1} max={4} step={0.05} unit="×" onChange={setSpeed} />
            <div className="mt-1 flex flex-wrap gap-1">{[0.25, 0.5, 1, 2, 4].map((v) => <button key={v} className="rounded bg-ink-800 px-1.5 text-[10px] hover:bg-ink-700" onClick={() => setSpeed(v)}>{v}×</button>)}</div>
            {(p.speed || 1) < 1 && m?.fps && <p className="mt-1 text-[10px] text-ink-400">Slow motion repeats frames unless the clip was shot at a high frame rate (this one: {m.fps}).</p>}
            {(p.speed || 1) !== 1 && track.kind === "audio" && <p className="mt-1 text-[10px] text-ink-400">Audio keeps its pitch (time-stretched).</p>}
          </div>
        )}
        {err && <p className="text-[11px] text-red-300">{err}</p>}
      </Section>

      {track.kind === "text" && (
        <TitleControls clip={clip} width={doc.timeline.width} height={doc.timeline.height}
          onText={(t) => setP("text", t)}
          onStyle={(patch) => set((c) => ({ ...c, props: { ...c.props, style: { ...styleOf(c), ...patch } } }))}
          onMove={(x, y) => set((c) => ({ ...c, props: { ...c.props, transform: { ...c.props.transform, x, y } } }))} />
      )}

      {visual && (
          <Section title="Transform">
            <FitButtons value={p.transform.fit} onChange={(f) => set((c) => ({ ...c, props: { ...c.props, transform: { ...c.props.transform, fit: f } } }))} />
            {(p.transform.scale !== 1 || p.transform.x !== 0 || p.transform.y !== 0 || !!p.transform.rotation) && (
              <button className="text-[11px] text-brand-300 hover:underline" onClick={() => set((c) => ({ ...c, props: { ...c.props, transform: { ...c.props.transform, x: 0, y: 0, scale: 1, rotation: 0 } } }))}>Reset to frame (100%, centred, straight)</button>
            )}
            <Slider label="Scale" reset={1} value={p.transform.scale} min={0.1} max={3} step={0.01} onChange={(v) => setT("scale", v)} />
            <Slider label="Position X" value={p.transform.x} min={-doc.timeline.width} max={doc.timeline.width} onChange={(v) => setT("x", v)} unit="px" />
            <Slider label="Position Y" value={p.transform.y} min={-doc.timeline.height} max={doc.timeline.height} onChange={(v) => setT("y", v)} unit="px" />
            <Slider label="Rotation" reset={0} value={p.transform.rotation || 0} min={-180} max={180} step={0.5} unit="°" onChange={(v) => setT("rotation", v)} />
            <Slider label="Opacity" reset={1} value={p.opacity} min={0} max={1} step={0.01} onChange={(v) => setP("opacity", v)} />
            {p.transform.scale > 1 && <p className="text-[11px] text-amber-300">Scaling above 100% enlarges source pixels; the export check will flag it.</p>}
            {track.kind === "graphics" || doc.tracks.filter((t) => t.kind === "video" || t.kind === "graphics").indexOf(track) > 0
              ? <div className="flex flex-wrap gap-1">{[["Top right", 0.3, 1], ["Bottom right", 0.3, -1], ["Full", 1, 0]].map(([label, sc, pos]) => (
                  <button key={label as string} className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] hover:bg-ink-700" onClick={() => set((c) => ({ ...c, props: { ...c.props, transform: {
                    ...c.props.transform, scale: sc as number,
                    x: pos ? doc.timeline.width * 0.33 : 0, y: pos ? -(pos as number) * doc.timeline.height * 0.33 : 0 } } }))}>PiP {label}</button>))}</div>
              : null}
          </Section>
      )}
      {clip.media_id && m?.kind !== "image" && !p.freeze && (
        <Section title="Speed ramp">
          <SpeedRamp clip={clip} onRamp={(r: RampPoint[] | null) => {
            try { setErr(null); onChange(setRamp(doc, clip.id, r)); } catch (e: any) { setErr(e.message); }
          }} />
        </Section>
      )}
      {visual && clip.media_id && m?.kind !== "image" && (
        <Section title="Freeze & reverse">
          {p.freeze ? (
            <p className="text-[11px] text-ink-300">This clip is a freeze frame: it holds one picture for {(clip.out_point - clip.in_point).toFixed(2)}s. Drag its end on the timeline to make it longer or shorter.</p>
          ) : (
            <>
              <Button size="sm" variant="secondary" className="w-full" disabled={playhead < clip.start || playhead > clip.start + dur(clip)}
                onClick={() => onChange(freezeFrame(doc, clip.id, playhead, 2))}
                title="Hold the frame under the playhead for 2 seconds; everything after it moves along">Freeze frame at playhead (2s)</Button>
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={!!p.reverse} onChange={(e) => onChange(setReverse(doc, clip.id, e.target.checked))} /> Play backwards (reverse)</label>
              {p.reverse && <p className="text-[10px] text-ink-400">The preview steps through frames and is silent while reversed; the export plays smoothly with reversed sound. Long clips take more memory to reverse.</p>}
            </>
          )}
        </Section>
      )}
      {visual && (
          <Section title="Mask">
            {!p.mask ? (
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => setMask({ shape: "rectangle" })}>Rectangle</Button>
                <Button size="sm" variant="secondary" onClick={() => setMask({ shape: "ellipse" })}>Ellipse</Button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <Select className="h-8 py-0 text-xs" value={p.mask.shape} onChange={(e) => setMask({ shape: e.target.value as Mask["shape"] })}>
                    <option value="rectangle">Rectangle</option><option value="ellipse">Ellipse</option>
                  </Select>
                  <label className="flex items-center gap-1 text-[11px]"><input type="checkbox" checked={p.mask.invert} onChange={(e) => setMask({ invert: e.target.checked })} /> Invert</label>
                  <Button size="sm" variant="ghost" onClick={() => setMask(null)}>Remove</Button>
                </div>
                <Slider label="Centre X" reset={0.5} value={p.mask.x} min={0} max={1} step={0.01} onChange={(v) => setMask({ x: v })} />
                <Slider label="Centre Y" reset={0.5} value={p.mask.y} min={0} max={1} step={0.01} onChange={(v) => setMask({ y: v })} />
                <Slider label="Width" reset={0.6} value={p.mask.w} min={0.05} max={2} step={0.01} onChange={(v) => setMask({ w: v })} />
                <Slider label="Height" reset={0.6} value={p.mask.h} min={0.05} max={2} step={0.01} onChange={(v) => setMask({ h: v })} />
                <Slider label="Feather" reset={0.02} value={p.mask.feather} min={0} max={0.5} step={0.01} onChange={(v) => setMask({ feather: v })} />
              </>
            )}
          </Section>
      )}
      {(visual || track.kind === "adjustment") && (
        <>
          {track.kind === "adjustment" && <Section title="Adjustment layer"><p className="text-[11px] text-ink-400">Colour and effects here apply to every picture track below this one, for this clip’s duration.</p></Section>}
          <Section title="Colour">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-ink-300">Input</span>
              <Badge tone={profile === "unknown" ? "amber" : profile.startsWith("slog3") ? "purple" : "neutral"}>{PROFILE_LABEL[profile] || profile}</Badge>
            </div>
            <Select value={g.input_profile || ""} onChange={(e) => setG("input_profile", e.target.value || null)} aria-label="Input colour profile override">
              <option value="">Use media profile ({m?.color_profile_source || "n/a"})</option>
              {Object.entries(PROFILE_LABEL).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
            {profile === "unknown" && <p className="text-[11px] text-amber-300">Profile unknown: no log transform will be applied. Confirm it in the media panel.</p>}
            <p className="text-[11px] text-ink-400">Colour wheels (lift, gamma, gain, offset) and scopes are on the <b>Color</b> page (⇧6).</p>
            {profile.startsWith("slog3") && <p className="text-[11px] text-ink-400">S-Log3 → Rec.709 via CoreGrow’s colour-managed transform. Exposure and white balance are applied in scene-linear light.</p>}
            <Slider label="Exposure" value={g.exposure} min={-3} max={3} step={0.05} onChange={(v) => setG("exposure", v)} unit=" st" />
            <Slider label="Temperature" value={g.temperature} min={-100} max={100} onChange={(v) => setG("temperature", v)} />
            <Slider label="Tint" value={g.tint} min={-100} max={100} onChange={(v) => setG("tint", v)} />
            <Slider label="Contrast" value={g.contrast} min={-100} max={100} onChange={(v) => setG("contrast", v)} />
            <Slider label="Gamma (midtones)" value={g.gamma ?? 1} min={0.2} max={3} step={0.01} reset={1} onChange={(v) => setG("gamma", v)} />
            <Slider label="Highlights" value={g.highlights} min={-100} max={100} onChange={(v) => setG("highlights", v)} />
            <Slider label="Shadows" value={g.shadows} min={-100} max={100} onChange={(v) => setG("shadows", v)} />
            <Slider label="Saturation" value={g.saturation} min={-100} max={100} onChange={(v) => setG("saturation", v)} />
            <Slider label="Skin tone" value={g.skin_tone} min={-100} max={100} onChange={(v) => setG("skin_tone", v)} />
            <LutPicker profile={profile} luts={luts} compatible={compatibleLuts} value={g.lut_id || null}
              onPick={(id) => setG("lut_id", id)} onUploaded={(id) => { onLutsChanged(); setG("lut_id", id); }} />
            {m && (m.kind === "video" || m.kind === "image") && <ExactFrame mediaId={m.id} grade={g} t={clip.in_point + srcAt(clip, rel).src} />}
          </Section>
          {visual && <Section title="Video transition">
            <p className="text-[11px] text-ink-400">Goes between this clip and the next one on the same track.</p>
            <Select value={transition?.type || ""} aria-label="Transition" onChange={(e) => {
              const v = e.target.value;
              if (!v) { if (transition) onChange(toggleTransition(doc, clip.id)); return; }
              const next = setTransition(doc, clip.id, v, transition?.duration || (v.startsWith("dip_") ? 0.8 : 0.6));
              if (next === doc || !next.tracks.some((t) => t.transitions.some((x) => x.from_clip === clip.id && x.type === v))) setErr("A transition needs the next clip right after this one on the same track.");
              else { setErr(null); onChange(next); }
            }}>
              <option value="">No transition</option>
              {TRANSITION_LIST.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
            </Select>
            {transition && <Slider label={`${transitionName(transition.type)} length`} value={transition.duration} min={0.1} max={3} step={0.05} unit="s" reset={0.6}
              onChange={(v) => onChange(setTransition(doc, clip.id, transition.type, v))} />}
          </Section>}
        </>
      )}

      <Section title={track.kind === "audio" ? "Audio" : "Fades"}>
        {track.kind === "audio" && <>
          <Slider label="Volume" reset={1} value={p.volume} min={0} max={2} step={0.01} onChange={(v) => setP("volume", v)} />
          <Slider label="Gain" value={p.gain_db || 0} min={-24} max={24} step={0.5} unit=" dB" onChange={(v) => setP("gain_db", v)} />
          <Slider label="EQ low (100 Hz)" value={p.eq?.low || 0} min={-15} max={15} step={0.5} unit=" dB" onChange={(v) => setP("eq", { ...p.eq, low: v })} />
          <Slider label="EQ mid (1 kHz)" value={p.eq?.mid || 0} min={-15} max={15} step={0.5} unit=" dB" onChange={(v) => setP("eq", { ...p.eq, mid: v })} />
          <Slider label="EQ high (8 kHz)" value={p.eq?.high || 0} min={-15} max={15} step={0.5} unit=" dB" onChange={(v) => setP("eq", { ...p.eq, high: v })} />
          <Slider label="Noise reduction" value={p.noise_reduction || 0} min={0} max={100} onChange={(v) => setP("noise_reduction", v)} />
          <p className="text-[10px] text-ink-400">Gain, EQ and noise reduction are applied in the final render; the preview plays the volume and fades only. Voice/music separation is not available yet.</p>
        </>}
        <Slider label="Fade in" value={p.fade_in} min={0} max={5} step={0.05} onChange={(v) => setP("fade_in", v)} unit="s" />
        <Slider label="Fade out" value={p.fade_out} min={0} max={5} step={0.05} onChange={(v) => setP("fade_out", v)} unit="s" />
      </Section>

      {(track.kind === "audio" || visual) && (
        <Section title="Keyframes">
          <p className="text-[11px] text-ink-400">Move the playhead, set the value above, then add a keyframe. The clip changes smoothly between keyframes.</p>
          {(track.kind === "audio" ? ["volume"] : ["x", "y", "scale", "rotation", "opacity"]).map((k) => (
            <div key={k} className="text-xs">
              <div className="flex items-center justify-between"><span className="text-ink-300">{KF_NAME[k] || k}{(p.keyframes[k] || []).length ? ` · ${(p.keyframes[k] || []).length}` : ""}</span>
                <Button size="sm" variant="ghost" onClick={() => {
                  const cur = k === "volume" ? p.volume : k === "opacity" ? p.opacity : k === "rotation" ? (p.transform.rotation || 0) : (p.transform as any)[k];
                  const list = [...(p.keyframes[k] || []).filter((x) => Math.abs(x.t - rel) > 0.01), { t: Number(rel.toFixed(3)), v: cur }].sort((a, b) => a.t - b.t);
                  setP("keyframes", { ...p.keyframes, [k]: list });
                }}><Plus className="h-3 w-3" /> at playhead</Button>
              </div>
              <ul className="space-y-1">
                {(p.keyframes[k] || []).map((kf, i) => (
                  <li key={i} className="flex items-center gap-2">
                    <span className="w-14 tabular-nums text-ink-400">{kf.t.toFixed(2)}s</span>
                    <Input type="number" step={k === "volume" || k === "opacity" || k === "scale" ? 0.05 : 1} value={kf.v} className="h-7 py-0 text-xs" onChange={(e) => {
                      const list = [...p.keyframes[k]]; list[i] = { ...kf, v: Number(e.target.value) }; setP("keyframes", { ...p.keyframes, [k]: list });
                    }} />
                    <button aria-label="Delete keyframe" onClick={() => setP("keyframes", { ...p.keyframes, [k]: p.keyframes[k].filter((_, j) => j !== i) })}><Trash2 className="h-3.5 w-3.5 text-ink-400" /></button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </Section>
      )}

      {(visual || track.kind === "adjustment") && (
        <Section title="Video effects">
          {clip.effects.map((e, i) => (
            <div key={i} className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={e.enabled} onChange={(ev) => set((c) => ({ ...c, effects: c.effects.map((x, j) => (j === i ? { ...x, enabled: ev.target.checked } : x)) }))} />
              <span className="flex-1">{EFFECT_NAME[e.type] || e.type.replace("_", " ")}</span>
              {e.type === "chroma_key" && (
                <input type="color" aria-label="Key colour" title="Colour to remove" value={e.params.color || "#00B140"} className="h-6 w-8 cursor-pointer rounded border border-ink-700 bg-transparent"
                  onChange={(ev) => set((c) => ({ ...c, effects: c.effects.map((x, j) => (j === i ? { ...x, params: { ...x.params, color: ev.target.value.toUpperCase() } } : x)) }))} />
              )}
              {e.type === "lut" && (
                <Select className="h-7 py-0 text-xs" value={e.params.lut_id || ""} onChange={(ev) => set((c) => ({ ...c, effects: c.effects.map((x, j) => (j === i ? { ...x, params: { lut_id: ev.target.value } } : x)) }))}>
                  <option value="">choose…</option>{luts.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </Select>
              )}
              <button aria-label="Remove effect" onClick={() => set((c) => ({ ...c, effects: c.effects.filter((_, j) => j !== i) }))}><Trash2 className="h-3.5 w-3.5 text-ink-400" /></button>
            </div>
          ))}
          {clip.effects.map((e, i) => e.type === "chroma_key" && (
            <div key={`k${i}`} className="space-y-1 rounded bg-ink-850 p-2">
              <Slider label="Key: how close a colour must be" value={Number(e.params.similarity ?? 0.15)} min={0.01} max={0.6} step={0.01} reset={0.15}
                onChange={(v) => set((c) => ({ ...c, effects: c.effects.map((x, j) => (j === i ? { ...x, params: { ...x.params, similarity: v } } : x)) }))} />
              <Slider label="Key: edge softness" value={Number(e.params.blend ?? 0.05)} min={0} max={0.5} step={0.01} reset={0.05}
                onChange={(v) => set((c) => ({ ...c, effects: c.effects.map((x, j) => (j === i ? { ...x, params: { ...x.params, blend: v } } : x)) }))} />
              <p className="text-[10px] text-ink-400">Put this clip on a track above the background. The preview is a rough guide; the export keys more cleanly.</p>
            </div>
          ))}
          <Select value="" onChange={(e) => e.target.value && set((c) => ({ ...c, effects: [...c.effects, { type: e.target.value, params: e.target.value === "chroma_key" ? { color: "#00B140", similarity: 0.15, blend: 0.05 } : {}, enabled: true }] }))} aria-label="Add effect">
            <option value="">Add effect…</option>{EFFECTS.map((x) => <option key={x} value={x}>{EFFECT_NAME[x] || x.replace("_", " ")}</option>)}
          </Select>
        </Section>
      )}
    </div>
  );
}

const FITS: [Fit, string, string][] = [
  ["fit", "Fit", "Whole picture visible; black bars where the shape differs"],
  ["fill", "Fill", "Covers the whole frame; crops the edges where the shape differs"],
  ["stretch", "Stretch", "Covers the whole frame by stretching the picture (distorts if the shape differs)"],
];

export function FitButtons({ value, onChange }: { value?: Fit; onChange: (f: Fit) => void }) {
  return (
    <div role="radiogroup" aria-label="Frame" className="grid grid-cols-3 gap-1 rounded-lg border border-ink-700 bg-ink-850 p-0.5">
      {FITS.map(([f, label, tip]) => (
        <button key={f} role="radio" aria-checked={value === f} title={tip} onClick={() => onChange(f)}
          className={`rounded-md px-2 py-1 text-xs ${value === f ? "bg-brand-600 text-white" : "text-ink-300 hover:bg-ink-700"}`}>{label}</button>
      ))}
    </div>
  );
}

const PRESETS: [string, [string, number, number][]][] = [
  ["Landscape 16:9", [["4K", 3840, 2160], ["1080p", 1920, 1080], ["720p", 1280, 720]]],
  ["Vertical 9:16", [["4K", 2160, 3840], ["1080p", 1080, 1920], ["720p", 720, 1280]]],
  ["Square 1:1", [["2160", 2160, 2160], ["1080", 1080, 1080], ["720", 720, 720]]],
];

function SequencePanel({ doc, onChange }: { doc: Doc; onChange: (d: Doc) => void }) {
  const tl = doc.timeline;
  const setTl = (patch: Partial<Doc["timeline"]>) => onChange({ ...doc, timeline: { ...tl, ...patch } });
  const fits = new Set(doc.tracks.filter((t) => t.kind === "video").flatMap((t) => t.clips.filter((c) => c.media_id).map((c) => c.props.transform.fit)));
  const allFit = fits.size === 1 ? [...fits][0] : undefined;
  return (
    <div className="text-sm">
      <Section title="Sequence">
        <p className="text-[11px] text-ink-400">Set automatically from the first video you add (resolution and exact frame rate). You can change it at any time; footage is never converted on import.</p>
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <div><Label>Width</Label><Input type="number" step={2} min={16} max={8192} value={tl.width} onChange={(e) => setTl({ width: Math.max(16, Math.round(Number(e.target.value) / 2) * 2) })} /></div>
          <div><Label>Height</Label><Input type="number" step={2} min={16} max={8192} value={tl.height} onChange={(e) => setTl({ height: Math.max(16, Math.round(Number(e.target.value) / 2) * 2) })} /></div>
        </div>
        <div className="space-y-1">
          {PRESETS.map(([group, sizes]) => (
            <div key={group} className="flex items-center gap-1">
              <span className="w-24 shrink-0 text-[10px] text-ink-400">{group}</span>
              {sizes.map(([l, w, h]) => {
                const on = tl.width === w && tl.height === h;
                return <button key={l} aria-pressed={on} title={`${w}×${h}`} onClick={() => onChange(setSequenceSize(doc, w, h))}
                  className={`rounded px-1.5 py-0.5 text-[10px] ${on ? "bg-brand-600 text-white" : "bg-ink-800 hover:bg-ink-700"}`}>{l}</button>;
              })}
            </div>
          ))}
        </div>
        <div className="space-y-1">
          <Label>Frame all clips to the sequence</Label>
          <FitButtons value={allFit} onChange={(f) => onChange(frameAll(doc, f))} />
          <p className="text-[10px] leading-snug text-ink-400">Fill = no black bars (crops edges if the shape differs). Fit = whole picture with bars. Resets each clip to 100%, centred. Picture-in-picture clips are kept.</p>
        </div>
        <div><Label>Frame rate</Label>
          <Select value={tl.fps} onChange={(e) => setTl({ fps: e.target.value })}>
            {Array.from(new Set([tl.fps, "24000/1001", "24/1", "25/1", "30000/1001", "30/1", "50/1", "60000/1001", "60/1"])).map((f) => <option key={f} value={f}>{f}</option>)}
          </Select>
        </div>
      </Section>
      <div className="space-y-2 p-3 text-[11px] text-ink-400">
        <p>Select a clip to edit trim, speed, transform, mask, colour, audio, effects and keyframes. Click a track header for track settings.</p>
        <p>Shortcuts (Premiere-style): V select · C razor · ⌘K cut · ⇧⌘K cut all · ⌘L link/unlink · ⌥⌫ ripple delete · S snapping · Space play · ⌘Z undo. Press ? for all.</p>
      </div>
    </div>
  );
}

function TrackPanel({ doc, track, onChange, onSelectTrack }: { doc: Doc; track: Track; onChange: (d: Doc) => void; onSelectTrack: (id: string | null) => void }) {
  const set = (patch: Partial<Track>) => onChange(updateGroup(doc, track.id, patch));
  const setOwn = (patch: Partial<Track>) => onChange({ ...doc, tracks: doc.tracks.map((t) => (t.id === track.id ? { ...t, ...patch } : t)) });
  const groups = Array.from(new Set(doc.tracks.map((t) => t.group).filter(Boolean))) as string[];
  return (
    <div className="text-sm">
      <Section title={`Track · ${track.kind}`}>
        <div><Label>Name</Label><Input value={track.name} maxLength={40} onChange={(e) => setOwn({ name: e.target.value })} /></div>
        <div className="flex flex-wrap gap-3 text-xs">
          {track.kind !== "audio" && <label className="flex items-center gap-1"><input type="checkbox" checked={!!track.hidden} onChange={(e) => set({ hidden: e.target.checked })} /> Hidden</label>}
          {track.kind === "audio" && <label className="flex items-center gap-1"><input type="checkbox" checked={track.muted} onChange={(e) => set({ muted: e.target.checked })} /> Muted</label>}
          {track.kind !== "text" && track.kind !== "adjustment" && <label className="flex items-center gap-1"><input type="checkbox" checked={!!track.solo} onChange={(e) => set({ solo: e.target.checked })} /> Solo</label>}
          <label className="flex items-center gap-1"><input type="checkbox" checked={track.locked} onChange={(e) => set({ locked: e.target.checked })} /> Locked</label>
        </div>
        <div><Label hint="lock / hide / mute apply to the whole group">Group</Label>
          <Input list="track-groups" value={track.group || ""} placeholder="none" maxLength={30} onChange={(e) => setOwn({ group: e.target.value || null })} />
          <datalist id="track-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => onChange(moveTrack(doc, track.id, 1))} title="Move up (drawn above)"><ArrowUp className="h-3.5 w-3.5" /></Button>
          <Button size="sm" variant="ghost" onClick={() => onChange(moveTrack(doc, track.id, -1))} title="Move down"><ArrowDown className="h-3.5 w-3.5" /></Button>
          <Button size="sm" variant="ghost" className="ml-auto text-red-300" disabled={track.clips.length > 0}
            title={track.clips.length ? "Remove or move this track's clips first" : "Delete this empty track"}
            onClick={() => { onChange(removeTrack(doc, track.id)); onSelectTrack(null); }}><Trash2 className="h-3.5 w-3.5" /> Delete track</Button>
        </div>
      </Section>
      {track.kind === "audio" && (
        <Section title="Mix">
          <Slider label="Track volume" reset={1} value={track.volume} min={0} max={2} step={0.01} onChange={(v) => setOwn({ volume: v })} />
          <div><Label>Role</Label>
            <Select value={track.role || ""} onChange={(e) => setOwn({ role: e.target.value as Track["role"] })}>
              <option value="">General</option><option value="dialogue">Dialogue (ducks other tracks)</option><option value="music">Music</option><option value="sfx">Sound effects</option>
            </Select>
          </div>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={!!track.duck} onChange={(e) => setOwn({ duck: e.target.checked })} /> Duck under dialogue</label>
          {track.duck && <Slider label="Ducking amount" reset={12} value={track.duck_amount_db ?? 12} min={3} max={30} step={1} unit=" dB" onChange={(v) => setOwn({ duck_amount_db: v })} />}
          {track.duck && !doc.tracks.some((t) => t.kind === "audio" && t.role === "dialogue") && <p className="text-[11px] text-amber-300">Mark a track as Dialogue for ducking to take effect.</p>}
        </Section>
      )}
    </div>
  );
}



/** Choose a LUT, or upload a .cube. Each LUT says which footage it's made for, so a camera LUT
 *  (e.g. S-Log3 → Rec.709) replaces the built-in conversion instead of being applied twice. */
export function LutPicker({ profile, luts, compatible, value, onPick, onUploaded }: {
  profile: string; luts: any[]; compatible: any[]; value: string | null; onPick: (id: string | null) => void; onUploaded: (id: string) => void;
}) {
  const [expects, setExpects] = useState(profile === "unknown" ? "rec709" : profile);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setExpects(profile === "unknown" ? "rec709" : profile), [profile]);
  async function upload(f: File) {
    setBusy(true); setErr(null);
    try {
      if (!/\.cube$/i.test(f.name)) throw new Error("Choose a .cube LUT file.");
      const m = await uploadFile(f, null, () => {});
      if (m?.kind !== "lut") throw new Error("That file isn't a valid .cube LUT.");
      const b = await api("/brand", { method: "POST", json: { kind: "lut", name: f.name.replace(/\.cube$/i, ""), media_file_id: m.id, value: { input_profile: expects } } });
      onUploaded(b.id);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  const other = luts.filter((l) => !compatible.includes(l));
  return (
    <div className="space-y-1.5">
      <Label hint={`for ${PROFILE_LABEL[profile] || profile} footage`}>LUT</Label>
      <Select value={value || ""} onChange={(e) => onPick(e.target.value || null)}>
        <option value="">None</option>
        {compatible.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        {other.length > 0 && <optgroup label="Made for other footage">{other.map((l) => <option key={l.id} value={l.id} disabled>{l.name} ({PROFILE_LABEL[l.value?.input_profile] || l.value?.input_profile})</option>)}</optgroup>}
      </Select>
      <div className="rounded-lg border border-dashed border-ink-600 p-2 text-[11px]">
        <div className="mb-1.5 flex items-center gap-1.5 text-ink-300">Upload LUT made for
          <select className="rounded bg-ink-800 px-1 py-0.5 text-[11px]" value={expects} onChange={(e) => setExpects(e.target.value)} aria-label="LUT input">
            {Object.entries(PROFILE_LABEL).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select></div>
        <label className={`flex cursor-pointer items-center justify-center gap-1.5 rounded bg-ink-800 px-2 py-1.5 hover:bg-ink-700 ${busy ? "opacity-60" : ""}`}>
          <Plus className="h-3.5 w-3.5" /> {busy ? "Uploading…" : "Upload .cube LUT"}
          <input type="file" accept=".cube" className="hidden" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
        </label>
        <p className="mt-1 text-ink-400">Camera LUTs (e.g. Sony S-Log3 → Rec.709): choose the log profile. Creative looks: choose Rec.709.</p>
        {err && <p className="mt-1 text-red-300">{err}</p>}
      </div>
    </div>
  );
}

/** The live preview can't run 3D LUTs, so this renders one frame through the exact export colour chain. */
function ExactFrame({ mediaId, grade, t }: { mediaId: string; grade: any; t: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const last = useRef<string | null>(null);
  async function render() {
    setBusy(true); setErr(null);
    try {
      const r = await fetch(`${API_URL}/media/${mediaId}/graded-frame`, {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ t: Math.max(0, t), grade, height: 540 }) });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail || `HTTP ${r.status}`);
      const u = URL.createObjectURL(await r.blob());
      if (last.current) URL.revokeObjectURL(last.current);
      last.current = u; setUrl(u);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  useEffect(() => () => { if (last.current) URL.revokeObjectURL(last.current); }, []);
  return (
    <div className="space-y-1.5">
      <Button size="sm" variant="secondary" className="w-full" loading={busy} onClick={render}>Exact colour preview (with LUT)</Button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {url && <img src={url} alt="Graded frame exactly as it will export" className="w-full rounded border border-ink-700" />}
      {url && <p className="text-[10px] text-ink-400">Frame at the playhead, rendered like the export. Click again after changes.</p>}
      {err && <p className="text-[11px] text-red-300">{err}</p>}
    </div>
  );
}
