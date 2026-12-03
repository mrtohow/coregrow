"use client";
import { ReactNode, useState } from "react";
import { addText, Clip, Doc, findClip, setTransition, TitleStyle, toggleTransition, TRANSITION_LIST, updateClip } from "@/lib/cgproj";
import { ANIMS_IN, ANIMS_OUT, styleOf, TEMPLATES, TITLE_DEFAULTS, TitleTemplate } from "@/lib/titles";
import { useFonts } from "./TitleControls";
import { Slider } from "./Inspector";

/** The left-panel libraries. Effects: transitions, colour looks and video effects.
 *  Text: title templates, text animations, fonts and title colours.
 *  Pick a clip on the timeline, then click an item here; fine-tune it in Effect Controls on the right. */

const TRANSITIONS = TRANSITION_LIST;

// colour looks: added on top of the clip's grade (wheels, LUT and input profile are kept)
const LOOKS: [string, Record<string, number>, string][] = [
  ["Natural", { exposure: 0, temperature: 0, tint: 0, contrast: 0, saturation: 0, highlights: 0, shadows: 0, gamma: 1 }, "linear-gradient(135deg,#6b7280,#d1d5db)"],
  ["Warm", { temperature: 30, saturation: 10 }, "linear-gradient(135deg,#b45309,#fcd34d)"],
  ["Cool", { temperature: -30, tint: 5 }, "linear-gradient(135deg,#1e3a8a,#7dd3fc)"],
  ["Vivid", { saturation: 35, contrast: 15 }, "linear-gradient(135deg,#db2777,#22d3ee)"],
  ["Cinematic", { contrast: 20, saturation: -10, temperature: 8, shadows: -12, highlights: -10 }, "linear-gradient(135deg,#0f766e,#f97316)"],
  ["Vintage", { saturation: -30, temperature: 20, contrast: -12, highlights: -15 }, "linear-gradient(135deg,#78716c,#e7c9a9)"],
  ["Bright", { exposure: 0.5, shadows: 15 }, "linear-gradient(135deg,#facc15,#fff7ed)"],
  ["Black & white", { saturation: -100, contrast: 10 }, "linear-gradient(135deg,#111,#eee)"],
];

const SWATCHES = ["#FFFFFF", "#000000", "#1688FF", "#FACC15", "#F97316", "#EF4444", "#22C55E", "#A855F7", "#EC4899", "#14B8A6"];

const VIDEO_FX: [string, string][] = [
  ["blur", "Blur"], ["sharpen", "Sharpen"], ["vignette", "Vignette"], ["grain", "Film grain"],
  ["black_white", "Black & white"], ["denoise", "Noise reduction"], ["stabilise", "Stabilise"], ["chroma_key", "Green screen"],
];
const FX_DEFAULTS: Record<string, Record<string, any>> = { chroma_key: { color: "#00B140", similarity: 0.15, blend: 0.05 } };

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-2 border-b border-ink-700 p-3">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-400">{title}</div>
      {hint && <p className="text-[11px] text-ink-400">{hint}</p>}
      {children}
    </div>
  );
}

export function EffectsPanel({ mode = "effects", doc, selected, playhead, onChange, onSelect, onToast }: {
  mode?: "effects" | "text"; doc: Doc; selected: string | null; playhead: number;
  onChange: (d: Doc) => void; onSelect: (id: string) => void; onToast: (msg: string) => void;
}) {
  const [dur, setDur] = useState(0.8);
  const fonts = useFonts();
  const [fq, setFq] = useState("");
  const f = selected ? findClip(doc, selected) : null;
  const clip = f?.clip || null;
  const isText = f?.track.kind === "text";
  const isPicture = f?.track.kind === "video" || f?.track.kind === "graphics" || f?.track.kind === "adjustment";
  const current = f?.track.transitions.find((x) => x.from_clip === clip?.id) || null;
  const set = (fn: (c: Clip) => Clip) => clip && onChange(updateClip(doc, clip.id, fn));
  const btn = "rounded-lg border border-ink-700 bg-ink-850 px-2 py-1.5 text-left text-xs hover:border-brand-500 hover:bg-ink-800";

  function transition(type: string) {
    if (!clip || !(f?.track.kind === "video" || f?.track.kind === "graphics")) return onToast("Select a video clip on the timeline first");
    const next = setTransition(doc, clip.id, type, dur);
    if (next === doc || !next.tracks.some((t) => t.transitions.some((x) => x.from_clip === clip.id && x.type === type))) {
      return onToast("A transition needs the next clip right after this one on the same track");
    }
    onChange(next);
    onToast(`${TRANSITIONS.find((t) => t[0] === type)?.[1]} added to the end of this clip`);
  }

  /** Add a new title at the playhead with this look; returns the new clip id. */
  function addTitle(text: string, style: Partial<TitleStyle>, length = 3) {
    const before = new Set(doc.tracks.flatMap((t) => t.clips.map((c) => c.id)));
    const next = addText(doc, playhead, text, { ...TITLE_DEFAULTS, ...style }, length);
    const added = next.tracks.flatMap((t) => t.clips).find((c) => !before.has(c.id));
    onChange(next);
    if (added) onSelect(added.id);
    return added?.id;
  }
  const setStyle = (patch: Partial<TitleStyle>) => set((c) => ({ ...c, props: { ...c.props, style: { ...styleOf(c), ...patch } } }));

  function font(name: string) {
    if (isText) return setStyle({ font: name, font_style: null });
    addTitle("New title", { font: name });
    onToast(`Title added in ${name}. Change its words in Effect Controls`);
  }
  function template(t: TitleTemplate) {
    if (isText) { setStyle({ ...TITLE_DEFAULTS, ...t.style }); onToast(`“${t.name}” look applied to this title`); return; }
    addTitle(t.text, t.style, t.length);
    onToast(`“${t.name}” added at the playhead. Change the words in Effect Controls`);
  }

  return (
    <div className="text-xs">
      <div className="border-b border-ink-700 bg-ink-850 px-3 py-2 text-[11px] text-ink-300">
        {mode === "text"
          ? (isText ? <>Changing title: <span className="text-ink-100">“{clip!.props.text || ""}”</span></> : "Click a template or font to add a title at the playhead, or select a title on the timeline to restyle it.")
          : (clip && !isText ? <>Applying to: <span className="text-ink-100">{f?.track.name}</span></> : "Select a video clip on the timeline, then click an effect.")}
      </div>
      {mode === "text" && (
        <div className="border-b border-ink-700 p-3">
          <button className={`${btn} w-full text-center text-sm`} onClick={() => { addTitle("New title", {}); onToast("Title added. Change its words in Effect Controls"); }}>+ Add a plain title</button>
        </div>
      )}

      {mode === "effects" && <>
      <Group title="Video transitions" hint="Goes between the selected clip and the next one.">
        <div className="grid grid-cols-2 gap-1.5">
          {TRANSITIONS.map(([type, name, tip]) => (
            <button key={type} title={tip} onClick={() => transition(type)}
              className={`${btn} ${current?.type === type ? "border-brand-500 text-brand-300" : ""}`}>{name}</button>
          ))}
        </div>
        <Slider label="Duration" value={dur} min={0.2} max={3} step={0.1} unit="s" reset={0.8} onChange={setDur} />
        {current && clip && (
          <button className="text-[11px] text-ink-300 underline hover:text-ink-50" onClick={() => onChange(toggleTransition(doc, clip.id))}>Remove transition</button>
        )}
      </Group>

      </>}

      {mode === "text" && <>
      <Group title="Title templates" hint={isText ? "Click to give the selected title this look and animation." : "Click to add a ready-made title at the playhead."}>
        <div className="grid grid-cols-2 gap-1.5">
          {TEMPLATES.map((t) => (
            <button key={t.name} onClick={() => template(t)} title={t.hint} className={`${btn} overflow-hidden`}>
              <span className="block truncate text-sm" style={{ fontFamily: `"${t.style.font}", sans-serif`, fontStyle: /italic/i.test(t.style.font_style || "") ? "italic" : undefined,
                fontWeight: /bold|black|heavy/i.test(t.style.font_style || t.style.font || "") ? 700 : 400, color: t.style.box ? undefined : t.style.color }}>{t.name}</span>
              <span className="block truncate text-[10px] text-ink-400">{t.hint}</span>
            </button>
          ))}
        </div>
      </Group>

      <Group title="Text animations" hint={isText ? "How the selected title comes in and goes out." : "Select a title on the timeline first."}>
        <div className="grid grid-cols-2 gap-1.5">
          {ANIMS_IN.filter(([k]) => k !== "none").map(([k, n]) => (
            <button key={k} className={`${btn} ${isText && styleOf(clip!).anim_in === k ? "border-brand-500 text-brand-300" : ""}`}
              onClick={() => isText ? setStyle({ anim_in: k, anim_out: k === "typewriter" ? "fade" : (ANIMS_OUT.some(([o]) => o === k) ? k as TitleStyle["anim_out"] : "fade") }) : onToast("Select a title on the timeline first")}>{n}</button>
          ))}
        </div>
        {isText && (
          <button className="text-[11px] text-ink-300 underline hover:text-ink-50" onClick={() => setStyle({ anim_in: "none", anim_out: "none" })}>No animation</button>
        )}
      </Group>

      <Group title="Fonts" hint={isText ? "Click a font for the selected title. Styles (Bold, Italic…) are in Effect Controls." : "Click a font to add a new title at the playhead."}>
        <input className="h-8 w-full rounded-lg border border-ink-700 bg-ink-850 px-2 text-xs" placeholder={`Search ${fonts.length} fonts…`} value={fq} onChange={(e) => setFq(e.target.value)} />
        <div className="grid max-h-64 grid-cols-2 gap-1.5 overflow-y-auto">
          {fonts.filter((f) => !fq || f.family.toLowerCase().includes(fq.toLowerCase())).map((f) => (
            <button key={f.family} onClick={() => font(f.family)} title={`${f.family} · ${f.category}`} style={{ fontFamily: `"${f.family}", sans-serif` }}
              className={`${btn} truncate text-sm ${isText && clip?.props.style.font === f.family ? "border-brand-500 text-brand-300" : ""}`}>{f.family}</button>
          ))}
        </div>
      </Group>

      <Group title="Title colour" hint={isText ? "Colour of the selected title. More colour options are in Effect Controls." : "Select a title on the timeline first."}>
        <div className="flex flex-wrap gap-1.5">
          {SWATCHES.map((c) => (
            <button key={c} aria-label={`Colour ${c}`} title={c} onClick={() => isText ? setStyle({ color: c }) : onToast("Select a title on the timeline first")}
              className={`h-7 w-7 rounded-full border-2 ${isText && clip?.props.style.color.slice(0, 7).toUpperCase() === c ? "border-brand-400" : "border-ink-600"}`} style={{ background: c }} />
          ))}
        </div>
      </Group>
      </>}

      {mode === "effects" && <>
      <Group title="Colour looks" hint="Colour looks for the selected clip. Fine-tune them in Effect Controls → Colour.">
        <div className="grid grid-cols-2 gap-1.5">
          {LOOKS.map(([name, g, bg]) => (
            <button key={name} onClick={() => isPicture ? set((c) => ({ ...c, props: { ...c.props, grade: { ...c.props.grade, ...(name === "Natural" ? {} : LOOKS[0][1]), ...g } } })) : onToast("Select a video clip on the timeline first")}
              className={`${btn} flex items-center gap-2`}>
              <span className="h-5 w-5 shrink-0 rounded" style={{ background: bg }} />{name}
            </button>
          ))}
        </div>
      </Group>

      <Group title="Video effects" hint="Added to the selected clip. Turn them off or remove them in Effect Controls.">
        <div className="grid grid-cols-2 gap-1.5">
          {VIDEO_FX.map(([type, name]) => (
            <button key={type} className={btn} onClick={() => {
              if (!isPicture) return onToast("Select a video clip on the timeline first");
              if (clip!.effects.some((e) => e.type === type)) return onToast(`${name} is already on this clip`);
              set((c) => ({ ...c, effects: [...c.effects, { type, params: { ...(FX_DEFAULTS[type] || {}) }, enabled: true }] }));
              onToast(type === "chroma_key" ? "Green screen added. Pick the colour to remove in Effect Controls" : `${name} added`);
            }}>{name}</button>
          ))}
        </div>
      </Group>
      </>}
    </div>
  );
}
