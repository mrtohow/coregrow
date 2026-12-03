/** Stickers, shapes and emoji, drawn on a canvas as transparent PNGs, uploaded like any image and placed on a graphics track. */

export const STICKER_PX = 1024;

export const EMOJI: { group: string; items: string[] }[] = [
  { group: "Faces", items: ["😀", "😂", "🤣", "😍", "🥰", "😎", "🤩", "🥳", "😮", "😱", "🤯", "😭", "😡", "🤔", "🙄", "😴", "🤫", "🫣", "💀", "🤡"] },
  { group: "Hands", items: ["👍", "👎", "👏", "🙌", "🙏", "👋", "✌️", "🤞", "👌", "🤙", "💪", "👉", "👈", "👆", "👇", "🫶"] },
  { group: "Hearts & sparkle", items: ["❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "💔", "💖", "✨", "⭐", "🌟", "💫", "🔥", "💯"] },
  { group: "Celebrate", items: ["🎉", "🎊", "🎁", "🎈", "🏆", "🥇", "👑", "💎", "🚀", "⚡", "💥", "🎯", "📣", "🔔", "✅", "❌"] },
  { group: "Things", items: ["📱", "💻", "🎥", "📸", "🎧", "🎮", "💡", "📌", "📍", "⏰", "💰", "🛒", "📦", "✈️", "🏠", "☕"] },
  { group: "Food & nature", items: ["🍕", "🍔", "🍟", "🍩", "🍰", "🍓", "🥑", "🌮", "🌈", "☀️", "🌙", "🌊", "🌸", "🌴", "🐶", "🐱"] },
  { group: "Arrows & signs", items: ["⬆️", "⬇️", "⬅️", "➡️", "↗️", "🔄", "❗", "❓", "⚠️", "🚫", "🆕", "🆓", "🔝", "💬", "👀", "🤑"] },
];

export type ShapeKind = "rect" | "rounded" | "circle" | "triangle" | "star" | "heart" | "arrow" | "line" | "bubble" | "burst" | "check" | "cross" | "ring";
export const SHAPES: { kind: ShapeKind; name: string }[] = [
  { kind: "rect", name: "Rectangle" }, { kind: "rounded", name: "Rounded box" }, { kind: "circle", name: "Circle" }, { kind: "ring", name: "Ring" },
  { kind: "triangle", name: "Triangle" }, { kind: "star", name: "Star" }, { kind: "heart", name: "Heart" }, { kind: "arrow", name: "Arrow" },
  { kind: "line", name: "Line" }, { kind: "bubble", name: "Speech bubble" }, { kind: "burst", name: "Burst" }, { kind: "check", name: "Tick" }, { kind: "cross", name: "Cross" },
];

export type BadgeKind = "subscribe" | "like" | "follow" | "new" | "sale" | "live" | "link" | "watch" | "comment" | "share";
export const BADGES: { kind: BadgeKind; text: string; bg: string; fg: string; icon?: string }[] = [
  { kind: "subscribe", text: "SUBSCRIBE", bg: "#FF0000", fg: "#FFFFFF", icon: "🔔" },
  { kind: "like", text: "LIKE", bg: "#1D4ED8", fg: "#FFFFFF", icon: "👍" },
  { kind: "follow", text: "FOLLOW", bg: "#E1306C", fg: "#FFFFFF", icon: "➕" },
  { kind: "comment", text: "COMMENT", bg: "#111827", fg: "#FFFFFF", icon: "💬" },
  { kind: "share", text: "SHARE", bg: "#059669", fg: "#FFFFFF", icon: "↗️" },
  { kind: "new", text: "NEW", bg: "#FACC15", fg: "#111111" },
  { kind: "sale", text: "SALE", bg: "#DC2626", fg: "#FFFFFF", icon: "🏷️" },
  { kind: "live", text: "LIVE", bg: "#EF4444", fg: "#FFFFFF", icon: "🔴" },
  { kind: "link", text: "LINK IN BIO", bg: "#FFFFFF", fg: "#111111", icon: "🔗" },
  { kind: "watch", text: "WATCH TILL THE END", bg: "#7C3AED", fg: "#FFFFFF", icon: "👀" },
];

export type ShapeStyle = { fill: string; stroke: string; strokeWidth: number; filled: boolean; shadow: boolean };
export const DEFAULT_SHAPE_STYLE: ShapeStyle = { fill: "#FACC15", stroke: "#FFFFFF", strokeWidth: 0, filled: true, shadow: true };

export type StickerSpec =
  | { type: "emoji"; char: string }
  | { type: "shape"; kind: ShapeKind; style: ShapeStyle }
  | { type: "badge"; kind: BadgeKind };

const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';

function shapePath(ctx: CanvasRenderingContext2D, kind: ShapeKind, S: number) {
  const m = S * 0.08, w = S - 2 * m, c = S / 2;
  ctx.beginPath();
  switch (kind) {
    case "rect": ctx.rect(m, S * 0.25, w, S * 0.5); break;
    case "rounded": ctx.roundRect(m, S * 0.25, w, S * 0.5, S * 0.08); break;
    case "circle": case "ring": ctx.arc(c, c, w / 2, 0, Math.PI * 2); break;
    case "triangle": ctx.moveTo(c, m); ctx.lineTo(S - m, S - m); ctx.lineTo(m, S - m); ctx.closePath(); break;
    case "star": case "burst": {
      const n = kind === "star" ? 5 : 14, ro = w / 2, ri = kind === "star" ? ro * 0.42 : ro * 0.72;
      for (let i = 0; i < n * 2; i++) {
        const r = i % 2 ? ri : ro, a = -Math.PI / 2 + (i * Math.PI) / n;
        ctx[i ? "lineTo" : "moveTo"](c + r * Math.cos(a), c + r * Math.sin(a));
      }
      ctx.closePath(); break;
    }
    case "heart": {
      const top = S * 0.3;
      ctx.moveTo(c, S - m * 1.6);
      ctx.bezierCurveTo(m - S * 0.05, S * 0.58, m, top - S * 0.18, c - w * 0.25, top - S * 0.18);
      ctx.bezierCurveTo(c - w * 0.08, top - S * 0.18, c, top - S * 0.08, c, top);
      ctx.bezierCurveTo(c, top - S * 0.08, c + w * 0.08, top - S * 0.18, c + w * 0.25, top - S * 0.18);
      ctx.bezierCurveTo(S - m, top - S * 0.18, S - m + S * 0.05, S * 0.58, c, S - m * 1.6);
      ctx.closePath(); break;
    }
    case "arrow": {
      const t = S * 0.12;
      ctx.moveTo(m, c - t); ctx.lineTo(S * 0.6, c - t); ctx.lineTo(S * 0.6, c - S * 0.25); ctx.lineTo(S - m, c);
      ctx.lineTo(S * 0.6, c + S * 0.25); ctx.lineTo(S * 0.6, c + t); ctx.lineTo(m, c + t); ctx.closePath(); break;
    }
    case "line": ctx.roundRect(m, c - S * 0.025, w, S * 0.05, S * 0.025); break;
    case "bubble": {
      ctx.roundRect(m, S * 0.15, w, S * 0.55, S * 0.12);
      ctx.moveTo(S * 0.3, S * 0.68); ctx.lineTo(S * 0.22, S * 0.88); ctx.lineTo(S * 0.48, S * 0.68); break;
    }
    case "check": {
      const t = S * 0.1;
      ctx.moveTo(m, c); ctx.lineTo(m + t, c - t); ctx.lineTo(S * 0.38, S * 0.6); ctx.lineTo(S - m - t, S * 0.15);
      ctx.lineTo(S - m, S * 0.25); ctx.lineTo(S * 0.38, S * 0.8); ctx.closePath(); break;
    }
    case "cross": {
      const t = S * 0.09;
      ctx.translate(c, c); ctx.rotate(Math.PI / 4);
      ctx.rect(-w / 2, -t, w, 2 * t); ctx.rect(-t, -w / 2, 2 * t, w);
      ctx.setTransform(1, 0, 0, 1, 0, 0); break;
    }
  }
}

function drawShape(ctx: CanvasRenderingContext2D, kind: ShapeKind, st: ShapeStyle, S: number) {
  shapePath(ctx, kind, S);
  if (st.shadow) { ctx.shadowColor = "rgba(0,0,0,0.45)"; ctx.shadowBlur = S * 0.03; ctx.shadowOffsetY = S * 0.012; }
  if (kind === "ring") {
    ctx.lineWidth = S * 0.07; ctx.strokeStyle = st.fill; ctx.stroke();
  } else if (st.filled || kind === "line") {
    ctx.fillStyle = st.fill; ctx.fill(kind === "cross" ? "nonzero" : "nonzero");
  }
  ctx.shadowColor = "transparent";
  if (st.strokeWidth > 0 || (!st.filled && kind !== "ring" && kind !== "line")) {
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(st.strokeWidth, st.filled ? 0 : 6) * (S / 512);
    ctx.strokeStyle = st.filled ? st.stroke : st.fill;
    shapePath(ctx, kind, S);
    ctx.stroke();
  }
}

function drawBadge(ctx: CanvasRenderingContext2D, b: (typeof BADGES)[number], W: number, H: number) {
  const pad = H * 0.12;
  ctx.shadowColor = "rgba(0,0,0,0.45)"; ctx.shadowBlur = H * 0.08; ctx.shadowOffsetY = H * 0.03;
  ctx.beginPath(); ctx.roundRect(pad, pad, W - 2 * pad, H - 2 * pad, (H - 2 * pad) / 2);
  ctx.fillStyle = b.bg; ctx.fill();
  ctx.shadowColor = "transparent";
  if (b.bg.toUpperCase() === "#FFFFFF") { ctx.lineWidth = H * 0.02; ctx.strokeStyle = "#11111133"; ctx.stroke(); }
  const fs = H * 0.36;
  ctx.font = `800 ${fs}px Inter, "Helvetica Neue", Arial, sans-serif`;
  ctx.textBaseline = "middle"; ctx.textAlign = "left";
  const TEXT = `800 ${fs}px Inter, "Helvetica Neue", Arial, sans-serif`;
  ctx.font = TEXT;
  const tw = ctx.measureText(b.text).width;
  const isz = fs * 1.15, gap = b.icon ? fs * 0.35 : 0, iw = b.icon ? isz : 0;
  let x = (W - iw - gap - tw) / 2;
  if (b.icon) {
    ctx.font = `${isz}px ${EMOJI_FONT}`; ctx.textAlign = "center";
    ctx.fillText(b.icon, x + isz / 2, H / 2 + isz * 0.05);
    ctx.textAlign = "left"; x += iw + gap;
  }
  ctx.font = TEXT;
  ctx.fillStyle = b.fg; ctx.fillText(b.text, x, H / 2 + fs * 0.04);
}

/** Canvas size for a sticker (badges are wide pills). */
export function stickerSize(spec: StickerSpec): [number, number] {
  if (spec.type !== "badge") return [STICKER_PX, STICKER_PX];
  const b = BADGES.find((x) => x.kind === spec.kind)!;
  return [Math.min(2048, Math.round(STICKER_PX * (0.55 + 0.085 * (b.text.length + (b.icon ? 2.5 : 0))))), Math.round(STICKER_PX * 0.36)];
}

export function drawSticker(canvas: HTMLCanvasElement, spec: StickerSpec) {
  const [W, H] = stickerSize(spec);
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, W, H);
  if (spec.type === "emoji") {
    ctx.font = `${W * 0.8}px ${EMOJI_FONT}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(spec.char, W / 2, H / 2 + W * 0.04);
  } else if (spec.type === "shape") {
    drawShape(ctx, spec.kind, spec.style, W);
  } else {
    drawBadge(ctx, BADGES.find((x) => x.kind === spec.kind)!, W, H);
  }
}

/** Stable file name, so the same sticker is uploaded once per project and then reused. */
export function stickerFileName(spec: StickerSpec): string {
  if (spec.type === "emoji") return `sticker-emoji-${Array.from(spec.char).map((ch) => ch.codePointAt(0)!.toString(16)).join("-")}.png`;
  if (spec.type === "badge") return `sticker-badge-${spec.kind}.png`;
  const s = spec.style;
  return `sticker-shape-${spec.kind}-${s.fill.slice(1)}-${s.stroke.slice(1)}-${s.strokeWidth}-${s.filled ? "f" : "o"}${s.shadow ? "s" : ""}.png`.toLowerCase();
}

export async function stickerFile(spec: StickerSpec): Promise<File> {
  const canvas = document.createElement("canvas");
  drawSticker(canvas, spec);
  const blob: Blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Could not draw the sticker"))), "image/png"));
  return new File([blob], stickerFileName(spec), { type: "image/png", lastModified: 0 });
}
