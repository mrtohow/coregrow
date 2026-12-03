import { useSyncExternalStore } from "react";

/**
 * The playback clock. While playing, the preview advances it every frame and only the parts that must move
 * smoothly (the picture, the red playhead line, timecodes) follow it. The editor's own playhead state is
 * updated a few times a second, so the timeline, panels and inspector don't all redraw 60 times a second.
 */
type Listener = () => void;
let now = 0;
let live = false;
const listeners = new Set<Listener>();

export const playclock = {
  get: () => now,
  isLive: () => live,
  /** Advance while playing. */
  tick(t: number) { now = t; live = true; listeners.forEach((f) => f()); },
  /** Playback stopped: everyone goes back to the editor's playhead. */
  stop() { if (!live) return; live = false; listeners.forEach((f) => f()); },
  subscribe(f: Listener) { listeners.add(f); return () => { listeners.delete(f); }; },
};

/** Editor update rate during playback (the clock itself runs every frame). */
export const UI_EVERY_MS = 250;

/** The live time while playing, else the editor's playhead. */
export function useLivePlayhead(playhead: number, playing: boolean): number {
  return useSyncExternalStore(
    playclock.subscribe,
    () => (playing && playclock.isLive() ? playclock.get() : playhead),
    () => playhead,
  );
}
