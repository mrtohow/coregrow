"use client";
import { Maximize2, Minimize2, Pause, Play } from "lucide-react";
import { CSSProperties, useEffect, useRef, useState } from "react";
import { timecode } from "@/lib/format";
import { playclock, UI_EVERY_MS, useLivePlayhead } from "@/lib/playclock";
import { pickSource, setProxies, stableUrl, useProxies } from "@/lib/proxies";
import { titleFrame } from "@/lib/titles";
import { Caption, CaptionStyle, DEFAULT_CAPTION_STYLE, activeAdjustments, activeAudio, activeTexts, activeVisuals, Clip, Doc, end, kfAt, srcAt, Track, transitionLook, wheelChannels } from "@/lib/cgproj";

/**
 * Preview monitor. Every visible picture track is a layer (picture-in-picture, opacity,
 * transform, masks), playing the browser-friendly proxy — originals such as 10-bit 4:2:2
 * XAVC cannot play in browsers. Log proxies already carry the S-Log3 → Rec.709 transform;
 * grades, adjustment layers and masks are CSS approximations. Audio clips play through
 * separate elements so mute / solo / volume / fades are heard. The final render uses the
 * full-quality FFmpeg pipeline from the original files.
 */
type Props = { doc: Doc; media: Record<string, any>; playhead: number; playing: boolean; onTime: (t: number) => void; bypassGrade?: boolean; onTogglePlay?: () => void; fps?: number };

const needsSvg = (c: Clip) => !!wheelChannels(c.props.grade.wheels) || Math.abs((c.props.grade.gamma || 1) - 1) > 1e-3;

/** Colour wheels and gamma as an SVG filter (CSS has neither). Same formulas as the FFmpeg export:
 *  wheels: clip(in·(gain−lift)+lift)^exponent + offset per channel, then gamma: in^(1/gamma). */
export function GradeDefs({ clip }: { clip: Clip }) {
  if (!needsSvg(clip)) return null;
  const w = wheelChannels(clip.props.grade.wheels);
  const g = clip.props.grade.gamma || 1;
  const f = (ch: "r" | "g" | "b", step: 0 | 1) => {
    const [lift, gain, exponent, offset] = w![ch];
    const Tag = (ch === "r" ? "feFuncR" : ch === "g" ? "feFuncG" : "feFuncB") as any;
    return step === 0 ? <Tag type="linear" slope={gain - lift} intercept={lift} /> : <Tag type="gamma" amplitude={1} exponent={exponent} offset={offset} />;
  };
  return (
    <svg width="0" height="0" className="absolute" aria-hidden>
      <filter id={`cg-grade-${clip.id}`} colorInterpolationFilters="sRGB">
        {w && <feComponentTransfer>{f("r", 0)}{f("g", 0)}{f("b", 0)}</feComponentTransfer>}
        {w && <feComponentTransfer>{f("r", 1)}{f("g", 1)}{f("b", 1)}</feComponentTransfer>}
        {Math.abs(g - 1) > 1e-3 && <feComponentTransfer><feFuncR type="gamma" exponent={1 / g} /><feFuncG type="gamma" exponent={1 / g} /><feFuncB type="gamma" exponent={1 / g} /></feComponentTransfer>}
      </filter>
    </svg>
  );
}

/** Green / blue screen, roughly: transparency from how much the key colour's channel beats the other two.
 *  The export uses FFmpeg's proper chroma keyer, so edges there are cleaner. */
function keyOf(c: Clip) {
  return c.effects.find((e) => e.enabled && e.type === "chroma_key") || null;
}
export function KeyDefs({ clip }: { clip: Clip }) {
  const e = keyOf(clip);
  if (!e) return null;
  const hex = String(e.params.color || "#00B140").replace("#", "");
  const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0);
  const dom = rgb.indexOf(Math.max(...rgb));
  const k = 0.6 / Math.max(0.03, Number(e.params.similarity ?? 0.15));
  const row = [k, k, k].map((v, i) => (i === dom ? -2 * v : v));
  return (
    <svg width="0" height="0" className="absolute" aria-hidden>
      <filter id={`cg-key-${clip.id}`} colorInterpolationFilters="sRGB">
        <feColorMatrix type="matrix" values={`1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  ${row.join(" ")} 0 1`} />
      </filter>
    </svg>
  );
}

export function gradeFilter(c: Clip): string {
  const g = c.props.grade;
  return [
    g.exposure ? `brightness(${Math.pow(2, g.exposure * 0.5).toFixed(3)})` : "",
    needsSvg(c) ? `url(#cg-grade-${c.id})` : "",
    g.contrast ? `contrast(${(1 + g.contrast / 200).toFixed(3)})` : "",
    g.saturation ? `saturate(${(1 + g.saturation / 100).toFixed(3)})` : "",
    g.temperature > 0 ? `sepia(${(g.temperature / 400).toFixed(3)})` : "",
    c.effects.some((e) => e.enabled && e.type === "black_white") ? "grayscale(1)" : "",
    c.effects.some((e) => e.enabled && e.type === "blur") ? "blur(3px)" : "",
    keyOf(c) ? `url(#cg-key-${c.id})` : "",
  ].filter(Boolean).join(" ");
}

function maskStyle(c: Clip): CSSProperties {
  const m = c.props.mask;
  if (!m) return {};
  const f = Math.max(0.1, m.feather * 100);
  const [inC, outC] = m.invert ? ["transparent", "black"] : ["black", "transparent"];
  const img = m.shape === "ellipse"
    ? `radial-gradient(ellipse ${m.w * 50}% ${m.h * 50}% at ${m.x * 100}% ${m.y * 100}%, ${inC} ${Math.max(0, 100 - f * 4)}%, ${outC} 100%)`
    : [`linear-gradient(to right, ${outC} ${(m.x - m.w / 2) * 100 - f}%, ${inC} ${(m.x - m.w / 2) * 100 + f}%, ${inC} ${(m.x + m.w / 2) * 100 - f}%, ${outC} ${(m.x + m.w / 2) * 100 + f}%)`,
       `linear-gradient(to bottom, ${outC} ${(m.y - m.h / 2) * 100 - f}%, ${inC} ${(m.y - m.h / 2) * 100 + f}%, ${inC} ${(m.y + m.h / 2) * 100 - f}%, ${outC} ${(m.y + m.h / 2) * 100 + f}%)`].join(", ");
  return { WebkitMaskImage: img, maskImage: img, ...(m.shape === "rectangle" && !m.invert ? { WebkitMaskComposite: "source-in", maskComposite: "intersect" } : {}) } as CSSProperties;
}

/** Keep a media element in sync with the timeline (source time = in + (t - start) × speed).
 *  While playing, small drift is corrected by nudging the playback rate (a seek stalls the picture);
 *  only a large jump seeks. While scrubbing, a seek that arrives while the element is still seeking waits
 *  for it to finish instead of queueing up behind it. */
function useSync(ref: React.RefObject<HTMLMediaElement | null>, clip: Clip, playhead: number, playing: boolean, src?: string | null) {
  const pending = useRef<number | null>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const done = () => {
      const p = pending.current;
      pending.current = null;
      if (p !== null && Math.abs(v.currentTime - p) > 0.04) v.currentTime = p;
    };
    v.addEventListener("seeked", done);
    return () => v.removeEventListener("seeked", done);
  }, [src]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const v = ref.current;
    if (!v || !src) return;
    const at = srcAt(clip, Math.max(0, playhead - clip.start));
    const sp = at.speed;
    // a frozen or reversed clip cannot simply play: hold it paused and step it to the right frame
    const still = clip.props.freeze || clip.props.reverse;
    const want = clip.props.freeze ? clip.in_point
      : clip.props.reverse ? Math.max(clip.in_point, clip.out_point - at.src)
      : clip.in_point + at.src;
    const drift = want - v.currentTime;
    if (playing && !still) {
      if (Math.abs(drift) > 1 || v.paused) { if (Math.abs(drift) > 0.1) v.currentTime = want; }
      // catch up (or wait) by up to 15 % instead of jumping
      const rate = Math.min(16, Math.max(0.0625, sp * (1 + Math.max(-0.15, Math.min(0.15, drift * 0.6)))));
      if (Math.abs(v.playbackRate - rate) > 0.01) v.playbackRate = rate;
      if (v.paused) v.play().catch(() => {});
    } else {
      if (!still && Math.abs(v.playbackRate - sp) > 1e-3) v.playbackRate = Math.min(16, Math.max(0.0625, sp));
      if (Math.abs(drift) > (clip.props.reverse && playing ? 0.12 : 0.04)) {
        if (v.seeking) pending.current = want; else v.currentTime = want;
      }
      if (!v.paused) v.pause();
    }
  }, [playhead, playing, clip.id, clip.in_point, clip.out_point, clip.start, clip.props.speed, JSON.stringify(clip.props.ramp || []), clip.props.freeze, clip.props.reverse, src]); // eslint-disable-line react-hooks/exhaustive-deps
}

function fadeGain(c: Clip, t: number) {
  const into = t - c.start, left = end(c) - t;
  let g = 1;
  if (c.props.fade_in > 0 && into < c.props.fade_in) g *= Math.max(0, into / c.props.fade_in);
  if (c.props.fade_out > 0 && left < c.props.fade_out) g *= Math.max(0, left / c.props.fade_out);
  return g;
}

/** The file this clip plays in the monitor (proxy or original, see Toggle Proxies), with a link that stays the
 *  same between media list refreshes. An original that fails to play here falls back to its proxy. */
function useMediaSrc(m: any) {
  const proxiesOn = useProxies();
  const [failed, setFailed] = useState(false);
  const s = pickSource(m, proxiesOn, failed);
  const src = m && s.src ? stableUrl(`${m.id}:${m.updated_at}:${s.proxy ? "proxy" : "original"}`, s.src) : null;
  return { src, proxy: s.proxy, onError: () => { if (!s.proxy && m?.proxy_url) setFailed(true); } };
}

function VisualLayer({ clip, m, doc, base, playhead, playing, bypass }: { clip: Clip; m: any; doc: Doc; base: boolean; playhead: number; playing: boolean; bypass?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const ms = useMediaSrc(m);
  const src = m?.kind === "image" ? null : ms.src;
  useSync(ref, clip, playhead, playing, src);
  const p = clip.props;
  const rel = playhead - clip.start;
  const track = doc.tracks.find((t) => t.clips.some((c) => c.id === clip.id));
  const look = track ? transitionLook(track, clip, playhead) : { opacity: 1, dx: 0, dy: 0, zoom: 1, blur: 0, clipPath: undefined };
  const x = kfAt(clip, "x", rel, p.transform.x), y = kfAt(clip, "y", rel, p.transform.y);
  const scale = kfAt(clip, "scale", rel, p.transform.scale) * look.zoom;
  const rot = kfAt(clip, "rotation", rel, p.transform.rotation || 0);
  const opacity = Math.min(1, Math.max(0, kfAt(clip, "opacity", rel, p.opacity))) * look.opacity;
  // The grade filter and opacity go on a wrapper, not on the <video> itself: on macOS a filtered video element
  // can be drawn as a hardware overlay that skips the filter's input and shows only its colour offset (a flat tint).
  const filter = [bypass ? "" : gradeFilter(clip), look.blur ? `blur(${look.blur}px)` : ""].filter(Boolean).join(" ");
  const outer: CSSProperties = { filter: filter || undefined, opacity: opacity * (base ? 1 : fadeGain(clip, playhead)), clipPath: look.clipPath };
  const style: CSSProperties = {
    objectFit: p.transform.fit === "fill" ? "cover" : p.transform.fit === "stretch" ? "fill" : "contain",
    transform: `translate(${(x / doc.timeline.width + look.dx) * 100}%, ${(y / doc.timeline.height + look.dy) * 100}%) rotate(${rot}deg) scale(${scale})`,
    ...maskStyle(clip),
  };
  const gammaDef = <><GradeDefs clip={clip} /><KeyDefs clip={clip} /></>;
  if (src) return <>{gammaDef}<div className="absolute inset-0" style={outer}><video ref={ref} src={src} onError={ms.onError} className="absolute inset-0 h-full w-full" muted playsInline preload="auto" style={style} /></div></>;
  if (m?.kind === "image" && m.thumbnail_url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <>{gammaDef}<div className="absolute inset-0" style={outer}><img src={m.thumbnail_url} alt="" className="absolute inset-0 h-full w-full" style={style} /></div></>;
  }
  return base ? <div className="absolute inset-0 flex items-center justify-center text-xs text-ink-500">{m && !src ? "Preparing preview proxy…" : "Media missing"}</div> : null;
}

function AudioVoice({ clip, track, m, playhead, playing }: { clip: Clip; track: Track; m: any; playhead: number; playing: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const ms = useMediaSrc(m);  // a video's sound comes from the same file as its picture, so they stay in step
  const src = m?.kind === "audio" ? stableUrl(`${m.id}:${m.updated_at}:audio`, m.audio_url) : ms.src;
  useSync(ref, clip, playhead, playing, src);
  const p = clip.props;
  const vol = p.reverse || p.freeze ? 0 : Math.min(1, Math.max(0, track.volume * kfAt(clip, "volume", playhead - clip.start, p.volume) * Math.pow(10, (p.gain_db || 0) / 20) * fadeGain(clip, playhead)));
  useEffect(() => { if (ref.current) ref.current.volume = vol; }, [vol]);
  if (!src) return null;
  // an <audio> element plays the proxy's AAC track without decoding its picture a second time
  return <audio ref={ref} src={src} onError={m?.kind === "audio" ? undefined : ms.onError} className="hidden" preload="auto" />;
}

/** A timecode (or seconds, 2 decimals) that follows playback every frame without redrawing what's around it. */
export function LiveTimecode({ playhead, playing, fps = 25, seconds = false }: { playhead: number; playing: boolean; fps?: number; seconds?: boolean }) {
  const t = useLivePlayhead(playhead, playing);
  return <>{seconds ? t.toFixed(2) : timecode(t, fps)}</>;
}

export function Preview({ doc, media, playhead: editorPlayhead, playing, onTime, bypassGrade = false, onTogglePlay, fps = 25 }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const playhead = useLivePlayhead(editorPlayhead, playing);
  const proxiesOn = useProxies();
  const editorRef = useRef(editorPlayhead);
  editorRef.current = editorPlayhead;
  const [native, setNative] = useState(false);
  const [pseudo, setPseudo] = useState(false);  // fallback when the system refuses full screen: cover the window
  const full = native || pseudo;
  const [chrome, setChrome] = useState(true);
  const hide = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toggleFull = () => {
    if (pseudo) { setPseudo(false); return; }
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    const el = box.current;
    if (!el?.requestFullscreen) { setPseudo(true); wake(); return; }
    const fallback = () => { if (document.fullscreenElement !== el) { setPseudo(true); wake(); } };
    // some windows refuse (rejects) or never answer the request: fill the window instead
    const t = setTimeout(fallback, 400);
    el.requestFullscreen().then(() => clearTimeout(t), () => { clearTimeout(t); fallback(); });
  };
  const toggleFullRef = useRef(toggleFull);
  toggleFullRef.current = toggleFull;
  const pseudoRef = useRef(pseudo);
  pseudoRef.current = pseudo;
  const wake = () => { setChrome(true); clearTimeout(hide.current); hide.current = setTimeout(() => setChrome(false), 2500); };
  useEffect(() => {
    const f = () => { const on = document.fullscreenElement === box.current; setNative(on); if (on) { setPseudo(false); wake(); } };
    document.addEventListener("fullscreenchange", f);
    // ⌘F / Ctrl+F: full-screen viewer (Esc leaves)
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f" && box.current?.isConnected) { e.preventDefault(); toggleFullRef.current(); }
      if (e.key === "Escape" && pseudoRef.current) { e.preventDefault(); setPseudo(false); }
    };
    window.addEventListener("keydown", k);
    return () => { document.removeEventListener("fullscreenchange", f); window.removeEventListener("keydown", k); clearTimeout(hide.current); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const layers = activeVisuals(doc, playhead);
  const texts = activeTexts(doc, playhead);
  const adjust = activeAdjustments(doc, playhead);
  const voices = activeAudio(doc, playhead);
  const top = layers[layers.length - 1];
  const topMedia = top?.media_id ? media[top.media_id] : null;
  const proxy = topMedia?.analysis?.proxy;

  // drive the playhead from a clock while playing (covers gaps, images and titles). The picture follows the
  // clock every frame; the rest of the editor hears about it a few times a second.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    let sent = last;
    let t = editorPlayhead;
    let told = t, before = t;  // the last two times we sent the editor (it may not have caught up with the last)
    const ours = (v: number) => v === told || v === before;
    playclock.tick(t);
    const tick = (now: number) => {
      // a jump made while playing (Go to start, Home, arrows, the position slider, a marker): continue from there
      if (!ours(editorRef.current)) { t = editorRef.current; before = told = t; sent = now; }
      else t += (now - last) / 1000;
      last = now;
      playclock.tick(t);
      if (now - sent >= UI_EVERY_MS) { sent = now; before = told; told = t; onTime(t); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      playclock.stop();
      // stopped by Pause or the end: land exactly where the picture is. Stopped by a click on the timeline
      // (which also moves the playhead): keep that new position.
      if (ours(editorRef.current)) onTime(t);
    };
  }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps

  const aspect = doc.timeline.width / doc.timeline.height;
  // size the picture to the largest box of the sequence's shape that fits the viewer: no padding, no border
  const [area, setArea] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setArea({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fw = area.w && area.h ? Math.floor(Math.min(area.w, area.h * aspect)) : 0;
  const fh = fw ? Math.floor(fw / aspect) : 0;
  const duration = doc.tracks.reduce((m, t) => t.clips.reduce((mm, c) => Math.max(mm, end(c)), m), 0);
  const adjFilter = bypassGrade ? "" : adjust.map(gradeFilter).filter(Boolean).join(" ");

  return (
    <div ref={box} className={`group flex items-center justify-center overflow-hidden ${full ? "bg-black" : "bg-ink-950"} ${pseudo ? "fixed inset-0 z-[400] h-screen w-screen" : "relative h-full w-full"} ${full && !chrome ? "cursor-none" : ""}`}
      onDoubleClick={toggleFull} onMouseMove={full ? wake : undefined}>
      <button onClick={() => setProxies(!proxiesOn)} onDoubleClick={(e) => e.stopPropagation()} aria-pressed={proxiesOn}
        title={proxiesOn ? "Proxies on: smooth 720p previews. Click to play the original files at full quality." : "Proxies off: playing the original files where this computer can. Click for smooth 720p proxies."}
        className={`absolute bottom-2 z-20 rounded-md px-2 py-1 text-[11px] font-semibold ${full ? "hidden" : "right-11"} ${proxiesOn ? "bg-brand-600/90 text-white" : "bg-black/60 text-ink-200 ring-1 ring-ink-500"} hover:opacity-100`}>
        Proxy {proxiesOn ? "on" : "off"}
      </button>
      {!proxiesOn && !full && layers.some((c) => c.media_id && pickSource(media[c.media_id], false).why === "cant_play") && (
        <div className="pointer-events-none absolute left-2 top-2 z-20 rounded bg-black/70 px-2 py-1 text-[10px] text-ink-200">
          This clip&apos;s original (10-bit, 4:2:2 or log) can&apos;t play here: showing its proxy
        </div>
      )}
      {!full && (
        <button onClick={toggleFull} onDoubleClick={(e) => e.stopPropagation()} title="Full screen (⌘F, or double-click the picture)" aria-label="Full screen viewer"
          className="absolute bottom-2 right-2 z-20 rounded-md bg-black/60 p-1.5 text-ink-200 opacity-60 hover:bg-black/80 hover:text-white hover:opacity-100 group-hover:opacity-100">
          <Maximize2 className="h-4 w-4" />
        </button>
      )}
      {full && (
        <div onDoubleClick={(e) => e.stopPropagation()} className={`absolute inset-x-0 bottom-0 z-20 flex items-center gap-3 bg-gradient-to-t from-black/90 to-transparent px-5 pb-4 pt-10 transition-opacity ${chrome ? "opacity-100" : "pointer-events-none opacity-0"}`}>
          {onTogglePlay && <button onClick={onTogglePlay} aria-label={playing ? "Pause" : "Play"} className="rounded-full bg-white/15 p-2 text-white hover:bg-white/25">{playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}</button>}
          <span className="font-mono text-sm text-white/90">{timecode(playhead, fps)}</span>
          <input type="range" min={0} max={Math.max(0.01, duration)} step={1 / fps} value={Math.min(playhead, duration)} aria-label="Position" className="flex-1"
            onChange={(e) => onTime(Number(e.target.value))} />
          <span className="font-mono text-sm text-white/60">{timecode(duration, fps)}</span>
          <button onClick={toggleFull} aria-label="Exit full screen" title="Exit full screen (Esc)" className="rounded p-2 text-white hover:bg-white/15"><Minimize2 className="h-5 w-5" /></button>
        </div>
      )}
      <div className="relative shrink-0 overflow-hidden bg-black" style={fw ? { width: fw, height: fh, containerType: "size" } : { aspectRatio: `${aspect}`, height: "100%", maxWidth: "100%", containerType: "size" }}>
        {adjust.map((c) => <GradeDefs key={c.id} clip={c} />)}
        <div className="absolute inset-0" style={{ filter: adjFilter || undefined }}>
          {layers.map((c, i) => <VisualLayer key={c.id} clip={c} m={c.media_id ? media[c.media_id] : null} doc={doc} base={i === 0} playhead={playhead} playing={playing} bypass={bypassGrade} />)}
          {!layers.length && <div className="absolute inset-0 flex items-center justify-center text-xs text-ink-500">No clip at playhead</div>}
        </div>
        {voices.map(({ clip, track }) => <AudioVoice key={clip.id} clip={clip} track={track} m={clip.media_id ? media[clip.media_id] : null} playhead={playhead} playing={playing} />)}
        {texts.map((t) => <TitleView key={t.id} clip={t} playhead={playhead} doc={doc} />)}
        {doc.captions.filter((c) => playhead >= c.start && playhead < c.end).map((c, i) => <CaptionView key={i} c={c} st={{ ...DEFAULT_CAPTION_STYLE, ...(doc.caption_style || {}) }} t={playhead} />)}
        <div className="pointer-events-none absolute right-2 top-2 flex gap-1 text-[10px]">
          {proxy && topMedia?.height > proxy.height && <span className="rounded bg-black/60 px-1.5 py-0.5 text-amber-200" title="Preview plays a proxy; the export renders from the original files">Proxy {proxy.height}p · original {topMedia.height}p</span>}
          {layers.length > 1 && <span className="rounded bg-black/60 px-1.5 py-0.5 text-ink-200">{layers.length} layers</span>}
          {adjust.length > 0 && <span className="rounded bg-black/60 px-1.5 py-0.5 text-ink-200">adjustment</span>}
        </div>
      </div>
    </div>
  );
}

/** A caption in the preview, in the same style the export burns in (backend render.captions_ass). */
function CaptionView({ c, st, t }: { c: Caption; st: CaptionStyle; t: number }) {
  const u = (px: number) => `calc(${px / 1080} * min(100cqw, 100cqh))`;
  const up = (x: string) => (st.uppercase ? x.toUpperCase() : x);
  const words = (c.words || []).filter((w) => w.e > w.s);
  const cur = words.findIndex((w, i) => t >= (i === 0 ? c.start : w.s) && t < (words[i + 1]?.s ?? c.end));
  const box = st.preset === "box";
  const outline = box ? undefined : `0 0 ${u(3)} ${st.outline}, 0 0 ${u(2)} ${st.outline}, ${u(1.5)} ${u(1.5)} ${u(2)} rgba(0,0,0,.6)`;
  const pos: CSSProperties = st.position === "bottom" ? { bottom: "12%" } : st.position === "top" ? { top: "10%" } : { top: "50%", transform: "translateY(-50%)" };
  let body: React.ReactNode = up(c.text);
  if (words.length && st.preset === "word") {
    const w = words[Math.max(0, cur)];
    body = <span key={`${c.start}-${cur}`} className="inline-block animate-[cgpop_90ms_ease-out]">{up(w.w)}</span>;
  } else if (words.length && st.preset === "karaoke") {
    body = words.map((w, i) => {
      const p = Math.max(0, Math.min(1, (t - w.s) / Math.max(0.01, w.e - w.s)));
      return <span key={i} style={{ background: `linear-gradient(90deg, ${st.highlight} ${p * 100}%, ${st.color} ${p * 100}%)`, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent",
        filter: `drop-shadow(0 0 ${u(2)} ${st.outline})` }}>{up(w.w)}{i < words.length - 1 ? " " : ""}</span>;
    });
  } else if (words.length && st.preset !== "classic") {
    body = words.map((w, i) => (
      <span key={i} style={i === cur ? { color: st.highlight, display: "inline-block", transform: box ? undefined : "scale(1.08)" } : undefined}>{up(w.w)}{i < words.length - 1 ? " " : ""}</span>
    ));
  }
  return (
    <div className="pointer-events-none absolute inset-x-[5%] text-center" style={pos}>
      <span style={{ fontFamily: `"${st.font}", Inter, sans-serif`, fontSize: u(st.size), fontWeight: 700, color: st.color, textShadow: outline, lineHeight: 1.25,
        ...(box ? { background: `${st.box_color}BF`, padding: `${u(6)} ${u(14)}`, boxDecorationBreak: "clone", WebkitBoxDecorationBreak: "clone" } : {}) }}>{body}</span>
    </div>
  );
}

/** A title in the preview: same layout, styles and animation as the export (lib/titles.ts). */
function TitleView({ clip, playhead, doc }: { clip: Clip; playhead: number; doc: Doc }) {
  const { st, opacity, dx, dy, scale, reveal } = titleFrame(clip, playhead, (c) => end(c) - c.start);
  const u = (px: number) => `${(px / 1080) * 100}cqh`;  // sizes are in 1080p pixels, like the export
  const mainTxt = st.uppercase ? (clip.props.text || "").toUpperCase() : clip.props.text || "";
  const subTxt = st.uppercase ? (st.sub || "").toUpperCase() : st.sub || "";
  const shownMain = mainTxt.slice(0, reveal);
  const shownSub = subTxt.slice(0, Math.max(0, reveal - mainTxt.length));
  const weight = (s?: string | null) => (!s ? 700 : /black|heavy|extrabold|ultrabold/i.test(s) ? 900 : /bold|demi/i.test(s) ? 700 : /medium/i.test(s) ? 500 : /light|thin/i.test(s) ? 300 : 400);
  const italic = (s?: string | null) => (s && /italic|oblique/i.test(s) ? "italic" : "normal");
  const shadows = [st.shadow ? `0 ${u(4)} ${u(10)} rgba(0,0,0,.65)` : "", st.glow ? `0 0 ${u(st.size * 0.18)} ${st.glow_color}, 0 0 ${u(st.size * 0.35)} ${st.glow_color}` : ""].filter(Boolean).join(", ");
  const line = (size: number, color: string, fs?: string | null): CSSProperties => ({
    fontFamily: `"${st.font}", Inter, sans-serif`, fontWeight: weight(fs), fontStyle: italic(fs), fontSize: u(size), lineHeight: 1.18, color,
    WebkitTextStroke: st.stroke ? `${u(st.stroke)} ${st.stroke_color}` : undefined, paintOrder: "stroke fill", textShadow: shadows || undefined, whiteSpace: "pre-wrap",
  });
  const tx = (clip.props.transform?.x || 0) / doc.timeline.width * 100 + dx;
  const ty = (clip.props.transform?.y || 0) / doc.timeline.height * 100 + dy;
  const vertical: CSSProperties = st.position === "top" ? { top: "8%" } : st.position === "bottom" ? { bottom: "8%" } : st.position === "lower_third" ? { top: "72%" } : { top: "50%" };
  const centreY = st.position === "center" ? " translateY(-50%)" : "";
  const horiz: CSSProperties = st.align === "left" ? { left: "6%", textAlign: "left" } : st.align === "right" ? { right: "6%", textAlign: "right" } : { left: 0, right: 0, textAlign: "center" };
  const block: CSSProperties = st.box ? { background: st.box_color.length === 9 ? `#${st.box_color.slice(1, 7)}${st.box_color.slice(7)}` : st.box_color, padding: `${u(st.size * 0.35)}`, borderRadius: u(st.box_radius) } : {};
  return (
    <div className="pointer-events-none absolute" style={{ ...vertical, ...horiz, opacity, transform: `translate(${tx}cqw, ${ty}cqh)${centreY} scale(${scale})`, transformOrigin: "center", maxWidth: "88%", marginInline: st.align === "center" ? "auto" : undefined }}>
      <div style={{ display: "inline-block", ...block }}>
        {shownMain && <div style={line(st.size, st.color, st.font_style)}>{shownMain}</div>}
        {shownSub && <div style={line(st.size * st.sub_scale, st.sub_color || st.color, st.sub_font_style || st.font_style)}>{shownSub}</div>}
      </div>
    </div>
  );
}

