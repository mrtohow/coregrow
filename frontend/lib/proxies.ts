import { useSyncExternalStore } from "react";

/**
 * Toggle Proxies (like Premiere Pro). On: the monitor plays the light 720p proxies, smooth on any computer.
 * Off: it plays the original files at full quality when this computer's browser engine shows them correctly
 * (8-bit 4:2:0 H.264/HEVC); originals it can't show (10-bit 4:2:2 XAVC, log footage) keep their proxy.
 * Exports always use the originals either way.
 */
const KEY = "cg-proxies";
let on = true;
try { if (typeof window !== "undefined") on = window.localStorage.getItem(KEY) !== "off"; } catch { /* storage blocked */ }
const listeners = new Set<() => void>();

export function setProxies(v: boolean) {
  on = v;
  try { window.localStorage.setItem(KEY, v ? "on" : "off"); } catch { /* storage blocked */ }
  listeners.forEach((f) => f());
}

export function useProxies(): boolean {
  return useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => on, () => true);
}

export type MediaSource = { src: string | null; proxy: boolean; why?: "no_original" | "cant_play" | "proxy_not_ready" };

/** Which file the monitor plays for a media item. `failed`: the original failed to play here, use the proxy. */
export function pickSource(m: { proxy_url?: string | null; original_url?: string | null; original_playable?: boolean } | null | undefined,
  proxiesOn: boolean, failed = false): MediaSource {
  if (!m) return { src: null, proxy: false };
  const proxy = m.proxy_url || null;
  const original = m.original_playable && !failed ? m.original_url || null : null;
  if (proxiesOn) return proxy ? { src: proxy, proxy: true } : original ? { src: original, proxy: false, why: "proxy_not_ready" } : { src: null, proxy: false };
  if (original) return { src: original, proxy: false };
  return { src: proxy, proxy: !!proxy, why: m.original_url ? "cant_play" : "no_original" };
}

/** Signed links change on every media list refresh; a <video> given a new link reloads the file and stalls.
 *  Keep the first link for each file (and version) for 40 minutes; links are valid for at least an hour. */
const held = new Map<string, { url: string; at: number }>();
export function stableUrl(key: string, url: string | null): string | null {
  if (!url) return null;
  const now = Date.now();
  const h = held.get(key);
  if (h && now - h.at < 40 * 60 * 1000) return h.url;
  held.set(key, { url, at: now });
  return url;
}
