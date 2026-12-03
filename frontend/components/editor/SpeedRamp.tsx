"use client";
import { Plus, Trash2 } from "lucide-react";
import { Clip, dur, RAMP_PRESETS, RampPoint, rampSteps } from "@/lib/cgproj";

const MAX_POINTS = 12;
const LOG_MIN = Math.log(0.1), LOG_MAX = Math.log(16);
const yOf = (v: number, h: number) => h - ((Math.log(v) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * h;

/** The ramp drawn as speed (log scale) over how far through the footage, with the 1× line. */
export function RampCurve({ ramp, w = 220, h = 56, onPick }: { ramp: RampPoint[]; w?: number; h?: number; onPick?: (i: number) => void }) {
  const steps = rampSteps(ramp, 1);
  const path = steps.map(([a, b, v], i) => `${i ? "L" : "M"}${(a * w).toFixed(1)},${yOf(v, h).toFixed(1)} L${(b * w).toFixed(1)},${yOf(v, h).toFixed(1)}`).join(" ");
  return (
    <svg width={w} height={h} className="block rounded bg-ink-950">
      <line x1={0} x2={w} y1={yOf(1, h)} y2={yOf(1, h)} stroke="currentColor" className="text-ink-600" strokeDasharray="3 3" />
      <path d={path} fill="none" stroke="currentColor" className="text-brand-400" strokeWidth={2} />
      {onPick && ramp.map((p, i) => (
        <circle key={i} cx={p.at * w} cy={yOf(p.speed, h)} r={3.5} className="cursor-pointer fill-white" onClick={() => onPick(i)} />
      ))}
    </svg>
  );
}

/** Speed ramp: presets, the curve and its points. `onRamp(null)` switches the ramp off. */
export function SpeedRamp({ clip, onRamp }: { clip: Clip; onRamp: (r: RampPoint[] | null) => void }) {
  const ramp = clip.props.ramp || [];
  const on = ramp.length >= 2;
  const editable = on && ramp.length <= MAX_POINTS;
  const setPoint = (i: number, patch: Partial<RampPoint>) => onRamp(ramp.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const addPoint = () => {
    const pts = [...ramp].sort((a, b) => a.at - b.at);
    let gap = 0, at = 0.5;
    for (let i = 0; i + 1 < pts.length; i++) if (pts[i + 1].at - pts[i].at > gap) { gap = pts[i + 1].at - pts[i].at; at = (pts[i].at + pts[i + 1].at) / 2; }
    onRamp([...pts, { at, speed: 1 }]);
  };
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-1">
        {RAMP_PRESETS.map((pr) => (
          <button key={pr.id} title={pr.hint} onClick={() => onRamp(pr.ramp)}
            className="rounded border border-ink-700 bg-ink-800 p-1 text-left text-[10px] hover:border-brand-400">
            <RampCurve ramp={pr.ramp} w={96} h={22} />
            <span className="mt-0.5 block text-ink-100">{pr.name}</span>
          </button>
        ))}
      </div>
      {!on && (
        <button className="text-[11px] text-brand-300 hover:underline" onClick={() => onRamp([{ at: 0, speed: clip.props.speed || 1 }, { at: 1, speed: clip.props.speed || 1 }])}>
          Start a custom ramp
        </button>
      )}
      {on && (
        <div className="space-y-1.5">
          <RampCurve ramp={ramp} />
          <p className="text-[10px] text-ink-400">Plays {(clip.out_point - clip.in_point).toFixed(2)}s of footage in {dur(clip).toFixed(2)}s. Sound follows the ramp and keeps its pitch.</p>
          {editable ? (
            <>
              {[...ramp].map((p, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1 text-[10px] text-ink-300">
                  <label className="flex flex-col">At {Math.round(p.at * 100)}%
                    <input type="range" min={0} max={1} step={0.01} value={p.at} onChange={(e) => setPoint(i, { at: Number(e.target.value) })} />
                  </label>
                  <label className="flex flex-col">{p.speed.toFixed(2)}×
                    <input type="range" min={LOG_MIN} max={Math.log(8)} step={0.01} value={Math.log(p.speed)}
                      onChange={(e) => setPoint(i, { speed: Number(Math.exp(Number(e.target.value)).toFixed(2)) })} />
                  </label>
                  <button className="text-ink-400 hover:text-red-300 disabled:opacity-30" disabled={ramp.length <= 2} title="Remove point"
                    onClick={() => onRamp(ramp.filter((_, j) => j !== i))}><Trash2 className="h-3 w-3" /></button>
                </div>
              ))}
              <div className="flex justify-between">
                <button className="flex items-center gap-1 text-[11px] text-brand-300 hover:underline disabled:opacity-40" disabled={ramp.length >= MAX_POINTS} onClick={addPoint}>
                  <Plus className="h-3 w-3" /> Add point
                </button>
                <button className="text-[11px] text-ink-300 hover:underline" onClick={() => onRamp(null)}>Remove ramp</button>
              </div>
            </>
          ) : (
            <div className="flex justify-between text-[10px] text-ink-400">
              <span>This ramp came from a cut clip. Pick a preset to replace it.</span>
              <button className="text-ink-300 hover:underline" onClick={() => onRamp(null)}>Remove ramp</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
