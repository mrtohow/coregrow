/**
 * Video titles: animations, templates and the preview maths.
 * The export draws titles the same way (backend/app/services/titles.py), so keep the numbers in step.
 */
import type { Clip, TitleStyle } from "./cgproj";

export const ANIMS_IN: [TitleStyle["anim_in"], string][] = [
  ["none", "None"], ["fade", "Fade in"], ["slide_up", "Slide up"], ["slide_down", "Slide down"], ["slide_left", "Slide in from right"],
  ["slide_right", "Slide in from left"], ["pop", "Pop"], ["zoom_out", "Zoom in from big"], ["typewriter", "Typewriter"],
];
export const ANIMS_OUT: [TitleStyle["anim_out"], string][] = [
  ["none", "None"], ["fade", "Fade out"], ["slide_up", "Slide up"], ["slide_down", "Slide down"], ["slide_left", "Slide out left"],
  ["slide_right", "Slide out right"], ["pop", "Shrink"], ["zoom_out", "Grow away"],
];

export const TITLE_DEFAULTS: TitleStyle = {
  font: "Inter", font_style: null, size: 64, color: "#FFFFFF", box: false, box_color: "#000000AA", box_radius: 12,
  position: "lower_third", align: "center", uppercase: false, stroke: 0, stroke_color: "#000000", shadow: true,
  glow: false, glow_color: "#22D3EE", sub: null, sub_color: null, sub_scale: 0.5, sub_font_style: null,
  anim_in: "none", anim_out: "none", anim_duration: 0.5,
};

export type TitleTemplate = { name: string; hint: string; text: string; length?: number; style: Partial<TitleStyle> };

/** Ready-made titles: click one to add it at the playhead (or apply it to the selected title). */
export const TEMPLATES: TitleTemplate[] = [
  { name: "Lower third", hint: "Name and job title", text: "Jane Doe", length: 5,
    style: { font: "Avenir Next", font_style: "Bold", size: 56, position: "lower_third", align: "left", box: true, box_color: "#000000B3", sub: "Founder, CoreGrow", sub_color: "#3D9BFF", sub_scale: 0.55, anim_in: "slide_right", anim_out: "fade", anim_duration: 0.6 } },
  { name: "Big title", hint: "Bold centred headline", text: "Your headline", length: 4,
    style: { font: "Futura", font_style: "Condensed ExtraBold", size: 140, position: "center", uppercase: true, stroke: 3, shadow: true, anim_in: "pop", anim_out: "fade", anim_duration: 0.5 } },
  { name: "Subscribe", hint: "Call to action", text: "SUBSCRIBE", length: 4,
    style: { font: "Arial Black", size: 54, position: "bottom", align: "center", box: true, box_color: "#EF4444", box_radius: 16, shadow: false, sub: "for more videos", sub_scale: 0.45, anim_in: "pop", anim_out: "pop", anim_duration: 0.4 } },
  { name: "Quote", hint: "Words and who said them", text: "“Good things take time.”", length: 6,
    style: { font: "Georgia", font_style: "Italic", size: 72, position: "center", sub: "— Your name", sub_scale: 0.5, sub_font_style: "Regular", anim_in: "fade", anim_out: "fade", anim_duration: 0.8 } },
  { name: "Breaking news", hint: "Yellow news bar", text: "BREAKING NEWS", length: 5,
    style: { font: "Impact", size: 60, color: "#111111", position: "bottom", align: "left", box: true, box_color: "#FACC15", box_radius: 4, shadow: false, sub: "Big announcement coming today", sub_color: "#111111", sub_scale: 0.5, anim_in: "slide_left", anim_out: "slide_left", anim_duration: 0.5 } },
  { name: "Chapter", hint: "Section heading", text: "Chapter 1", length: 4,
    style: { font: "Avenir Next", font_style: "Ultra Light", size: 64, position: "top", align: "left", sub: "Getting started", sub_scale: 0.7, sub_font_style: "Demi Bold", anim_in: "typewriter", anim_out: "fade", anim_duration: 1.2 } },
  { name: "Social handle", hint: "@name in the corner", text: "@coregrow", length: 5,
    style: { font: "Helvetica Neue", font_style: "Bold", size: 40, position: "bottom", align: "right", box: true, box_color: "#1688FFE6", box_radius: 40, shadow: false, anim_in: "slide_left", anim_out: "slide_right", anim_duration: 0.5 } },
  { name: "Neon", hint: "Glowing sign", text: "OPEN LATE", length: 4,
    style: { font: "Avenir Next", font_style: "Heavy", size: 110, position: "center", uppercase: true, color: "#FFFFFF", glow: true, glow_color: "#EC4899", shadow: false, anim_in: "zoom_out", anim_out: "fade", anim_duration: 0.7 } },
  { name: "Cinematic", hint: "Elegant film title", text: "THE JOURNEY", length: 5,
    style: { font: "Didot", font_style: "Regular", size: 96, position: "center", uppercase: true, shadow: true, sub: "a CoreGrow film", sub_scale: 0.3, sub_font_style: "Italic", anim_in: "fade", anim_out: "fade", anim_duration: 1.5 } },
  { name: "Minimal caption", hint: "Simple subtitle line", text: "Say something simple", length: 4,
    style: { font: "Helvetica Neue", font_style: "Medium", size: 44, position: "bottom", align: "center", shadow: true, anim_in: "fade", anim_out: "fade", anim_duration: 0.3 } },
  { name: "Handwritten", hint: "Personal note", text: "Thank you!", length: 4,
    style: { font: "Snell Roundhand", font_style: "Bold", size: 110, position: "center", color: "#FDE68A", shadow: true, anim_in: "typewriter", anim_out: "fade", anim_duration: 1.0 } },
  { name: "Price tag", hint: "Offer or price", text: "£49", length: 4,
    style: { font: "DIN Condensed", font_style: "Bold", size: 120, position: "center", align: "right", box: true, box_color: "#22C55E", box_radius: 24, shadow: false, sub: "LIMITED OFFER", sub_scale: 0.3, anim_in: "pop", anim_out: "zoom_out", anim_duration: 0.4 } },
];

export const styleOf = (c: Clip): TitleStyle => ({ ...TITLE_DEFAULTS, ...(c.props.style as Partial<TitleStyle>) });

const ease = (u: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, u)), 3);

/** What a title looks like at the playhead: opacity, movement (% of the frame), scale and how many letters are typed. */
export function titleFrame(c: Clip, playhead: number, durOf: (c: Clip) => number) {
  const st = styleOf(c);
  const dur = Math.max(durOf(c), 1e-3);
  const a = Math.max(0.05, Math.min(st.anim_duration, dur / 2));
  const lt = playhead - c.start;
  const pin = ease(lt / a), pout = ease((dur - lt) / a);
  let opacity = c.props.opacity ?? 1;
  const fin = Math.max(st.anim_in !== "none" && st.anim_in !== "typewriter" ? a : 0, c.props.fade_in || 0);
  const fout = Math.max(st.anim_out !== "none" ? a : 0, c.props.fade_out || 0);
  if (fin > 0) opacity *= Math.min(1, Math.max(0, lt / Math.min(fin, dur / 2)));
  if (fout > 0) opacity *= Math.min(1, Math.max(0, (dur - lt) / Math.min(fout, dur / 2)));
  const moves: Record<string, [number, number]> = { slide_up: [0, 8], slide_down: [0, -8], slide_left: [8, 0], slide_right: [-8, 0] };
  let dx = 0, dy = 0, scale = 1;
  if (moves[st.anim_in]) { dx += moves[st.anim_in][0] * (1 - pin); dy += moves[st.anim_in][1] * (1 - pin); }
  if (moves[st.anim_out]) { dx -= moves[st.anim_out][0] * (1 - pout); dy -= moves[st.anim_out][1] * (1 - pout); }
  if (st.anim_in === "pop" && lt < a) scale *= 0.5 + 0.5 * pin;
  if (st.anim_in === "zoom_out" && lt < a) scale *= 1.5 - 0.5 * pin;
  if (st.anim_out === "pop" && dur - lt < a) scale *= 0.5 + 0.5 * pout;
  if (st.anim_out === "zoom_out" && dur - lt < a) scale *= 1.5 - 0.5 * pout;
  const total = (c.props.text || "").length + (st.sub || "").length;
  const reveal = st.anim_in === "typewriter" && lt < a ? Math.min(total, Math.floor((total * lt) / a) + (lt > 0 ? 1 : 0)) : total;
  return { st, opacity, dx, dy, scale, reveal };
}
