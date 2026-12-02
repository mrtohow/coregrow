export function bytes(n?: number | null): string {
  if (!n && n !== 0) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

export function fps(r?: string | null): string {
  if (!r) return "—";
  const [a, b] = r.split("/").map(Number);
  const f = b ? a / b : a;
  return Number.isInteger(f) ? `${f}` : f.toFixed(3).replace(/0+$/, "");
}

export function tc(seconds: number, rate = 25): string {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  const fr = Math.floor((s - Math.floor(s)) * rate);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${h ? p(h) + ":" : ""}${p(m)}:${p(sec)}:${p(fr)}`;
}

export function when(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function ago(iso?: string | null): string {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const PROFILE_LABEL: Record<string, string> = {
  slog3_sgamut3cine: "S-Log3 / S-Gamut3.Cine",
  slog3_sgamut3: "S-Log3 / S-Gamut3",
  rec709: "Rec.709",
  hlg: "HLG",
  unknown: "Unknown profile",
};

/** HH:MM:SS:FF at the given frame rate. */
export function timecode(t: number, fps: number) {
  const n = Math.round(fps);
  const fr = Math.max(0, Math.round(t * fps));
  const s = Math.floor(fr / n);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}:${String(fr % n).padStart(2, "0")}`;
}
