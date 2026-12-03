"use client";
import { ReactNode, useEffect, useState } from "react";
import { FontPicker } from "@/components/design/DesignEditor";
import { Button, Input, Select, Textarea } from "@/components/ui";
import { api } from "@/lib/api";
import { Clip, TitleStyle } from "@/lib/cgproj";
import { ANIMS_IN, ANIMS_OUT, styleOf } from "@/lib/titles";
import { Slider } from "./Inspector";

type FontInfo = { family: string; category: string; styles: string[] };
let fontsOnce: Promise<FontInfo[]> | null = null;
/** Fonts installed on this computer (asked once per session). */
export function useFonts() {
  const [fonts, setFonts] = useState<FontInfo[]>([]);
  useEffect(() => {
    fontsOnce ||= api<FontInfo[]>("/designs/fonts").catch(() => []);
    let live = true;
    fontsOnce.then((f) => live && setFonts(f));
    return () => { live = false; };
  }, []);
  return fonts;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block space-y-1"><span className="text-[11px] text-ink-400">{label}</span>{children}</label>;
}

function Colour({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <Row label={label}>
      <div className="flex items-center gap-2">
        <input type="color" aria-label={label} value={(value || "#FFFFFF").slice(0, 7)} onChange={(e) => onChange(e.target.value.toUpperCase() + (value?.length === 9 ? value.slice(7) : ""))}
          className="h-8 w-10 shrink-0 cursor-pointer rounded border border-ink-700 bg-transparent" />
        <Input className="h-8 font-mono text-xs" value={value || ""} onChange={(e) => /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(e.target.value) && onChange(e.target.value.toUpperCase())} />
      </div>
    </Row>
  );
}

/** Effect Controls for a title: words, font and style, look, position and animation. */
export function TitleControls({ clip, width, height, onText, onStyle, onMove }: {
  clip: Clip; width: number; height: number;
  onText: (t: string) => void; onStyle: (patch: Partial<TitleStyle>) => void; onMove: (x: number, y: number) => void;
}) {
  const st = styleOf(clip);
  const fonts = useFonts();
  const sec = "space-y-2.5 border-b border-ink-700 p-3";
  const head = "text-[11px] font-semibold uppercase tracking-wider text-ink-400";
  return (
    <>
      <div className={sec}>
        <div className={head}>Title text</div>
        <Textarea value={clip.props.text || ""} onChange={(e) => onText(e.target.value)} className="min-h-[60px]" aria-label="Title text" />
        <Row label="Second line (smaller, optional)">
          <Input value={st.sub || ""} onChange={(e) => onStyle({ sub: e.target.value || null })} placeholder="e.g. a job title or the author" />
        </Row>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={st.uppercase} onChange={(e) => onStyle({ uppercase: e.target.checked })} /> CAPITAL LETTERS</label>
      </div>

      <div className={sec}>
        <div className={head}>Font</div>
        {fonts.length ? (
          <FontPicker fonts={fonts} family={st.font} style={st.font_style || ""} onChange={(font, font_style) => onStyle({ font, font_style })} />
        ) : <p className="text-[11px] text-ink-400">Loading fonts…</p>}
        <Slider label="Size" reset={64} value={st.size} min={12} max={300} onChange={(v) => onStyle({ size: v })} />
        <Colour label="Colour" value={st.color} onChange={(v) => onStyle({ color: v })} />
        {st.sub && <>
          <Slider label="Second line size" reset={0.5} value={st.sub_scale} min={0.2} max={1.5} step={0.05} unit="×" onChange={(v) => onStyle({ sub_scale: v })} />
          <Colour label="Second line colour" value={st.sub_color || st.color} onChange={(v) => onStyle({ sub_color: v })} />
        </>}
      </div>

      <div className={sec}>
        <div className={head}>Look</div>
        <Slider label="Outline" value={st.stroke} min={0} max={20} reset={0} unit="px" onChange={(v) => onStyle({ stroke: v })} />
        {st.stroke > 0 && <Colour label="Outline colour" value={st.stroke_color} onChange={(v) => onStyle({ stroke_color: v })} />}
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={st.shadow} onChange={(e) => onStyle({ shadow: e.target.checked })} /> Drop shadow</label>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={st.glow} onChange={(e) => onStyle({ glow: e.target.checked })} /> Glow</label>
        {st.glow && <Colour label="Glow colour" value={st.glow_color} onChange={(v) => onStyle({ glow_color: v })} />}
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={st.box} onChange={(e) => onStyle({ box: e.target.checked })} /> Background box</label>
        {st.box && <>
          <Colour label="Box colour (8 digits = see-through)" value={st.box_color} onChange={(v) => onStyle({ box_color: v })} />
          <Slider label="Box corners" value={st.box_radius} min={0} max={120} reset={12} unit="px" onChange={(v) => onStyle({ box_radius: v })} />
        </>}
      </div>

      <div className={sec}>
        <div className={head}>Position</div>
        <div className="grid grid-cols-4 gap-1">
          {([["top", "Top"], ["center", "Middle"], ["lower_third", "Lower ⅓"], ["bottom", "Bottom"]] as const).map(([k, n]) => (
            <Button key={k} size="sm" variant={st.position === k ? "primary" : "secondary"} onClick={() => onStyle({ position: k })}>{n}</Button>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-1">
          {(["left", "center", "right"] as const).map((k) => <Button key={k} size="sm" className="capitalize" variant={st.align === k ? "primary" : "secondary"} onClick={() => onStyle({ align: k })}>{k}</Button>)}
        </div>
        <Slider label="Nudge across" value={clip.props.transform?.x || 0} min={-width / 2} max={width / 2} unit="px" onChange={(v) => onMove(v, clip.props.transform?.y || 0)} />
        <Slider label="Nudge up / down" value={clip.props.transform?.y || 0} min={-height / 2} max={height / 2} unit="px" onChange={(v) => onMove(clip.props.transform?.x || 0, v)} />
      </div>

      <div className={sec}>
        <div className={head}>Animation</div>
        <Row label="In">
          <Select value={st.anim_in} onChange={(e) => onStyle({ anim_in: e.target.value as TitleStyle["anim_in"] })}>
            {ANIMS_IN.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
          </Select>
        </Row>
        <Row label="Out">
          <Select value={st.anim_out} onChange={(e) => onStyle({ anim_out: e.target.value as TitleStyle["anim_out"] })}>
            {ANIMS_OUT.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
          </Select>
        </Row>
        <Slider label={st.anim_in === "typewriter" ? "Typing / animation time" : "Animation time"} value={st.anim_duration} min={0.1} max={3} step={0.05} unit="s" reset={0.5} onChange={(v) => onStyle({ anim_duration: v })} />
      </div>
    </>
  );
}
