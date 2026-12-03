"use client";
import clsx from "clsx";
import { CheckCircle2, Cpu, HardDrive, MemoryStick, MonitorCog, RefreshCw, Server, XCircle } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { useMe } from "@/components/AppShell";
import { Badge, Button, Card, ErrorBox, Input, Label, Loading, PageHeader, Progress, Select } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { ago, bytes } from "@/lib/format";

const pct = (v?: number | null) => (v == null ? "—" : `${Math.round(v)}%`);
const secs = (s?: number | null) => (s == null ? "—" : s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

/** Tiny rolling history line for a 0–100 metric. */
function Spark({ values, className }: { values: number[]; className?: string }) {
  if (values.length < 2) return <div className={clsx("h-8", className)} />;
  const w = 120, h = 32;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - (Math.min(100, Math.max(0, v)) / 100) * h}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className={clsx("h-8 w-full", className)} aria-hidden>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Meter({ icon, label, value, detail, history, warn }: { icon: React.ReactNode; label: string; value: number | null | undefined; detail?: React.ReactNode; history: number[]; warn?: number }) {
  const hot = value != null && warn != null && value >= warn;
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-850 p-4">
      <div className="flex items-center gap-2 text-xs text-ink-300">{icon}{label}</div>
      <div className={clsx("mt-1 text-2xl font-semibold tabular-nums", hot && "text-amber-300")}>{pct(value)}</div>
      {detail && <div className="truncate text-[11px] text-ink-400">{detail}</div>}
      <Spark values={history} className={hot ? "text-amber-400" : "text-brand-400"} />
      <Progress value={(value || 0) / 100} className="mt-1" />
    </div>
  );
}

function PerformanceForm({ initial, owner, onSaved }: { initial: any; owner: boolean; onSaved: () => void }) {
  const [p, setP] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setP(initial), [initial]);
  const set = (k: string, v: any) => setP({ ...p, [k]: v });
  return (
    <Card title="Performance settings">
      <fieldset disabled={!owner} className="grid gap-3 sm:grid-cols-2">
        <div><Label>Hardware encoding (GPU)</Label>
          <Select value={p.gpu} onChange={(e) => set("gpu", e.target.value)}>
            <option value="auto">Automatic — best verified encoder</option><option value="off">Off — software (CPU) only</option>
          </Select>
        </div>
        <div><Label>Hardware decoding</Label>
          <Select value={p.hw_decode ? "on" : "off"} onChange={(e) => set("hw_decode", e.target.value === "on")}>
            <option value="on">On when verified</option><option value="off">Off</option>
          </Select>
        </div>
        <div><Label hint={`${p.memory_limit_percent}% of total RAM`}>Render memory limit</Label>
          <input type="range" min={20} max={95} step={5} value={p.memory_limit_percent} onChange={(e) => set("memory_limit_percent", Number(e.target.value))} className="w-full" aria-label="Render memory limit" />
          <p className="text-[11px] text-ink-400">Renders that would exceed this are slowed (fewer threads) or refused with a clear message; a render that grows past it is stopped before the machine runs out of memory.</p>
        </div>
        <div><Label hint="0 = automatic">Max CPU threads</Label>
          <Input type="number" min={0} max={256} value={p.max_threads} onChange={(e) => set("max_threads", Number(e.target.value))} />
        </div>
        <div><Label>Where processing runs</Label>
          <Select value={p.processing} onChange={(e) => set("processing", e.target.value)}>
            <option value="local_first">This computer first (cloud only if no local agent is online)</option>
            <option value="local_only">This computer only</option>
            <option value="cloud">Cloud worker</option>
          </Select>
        </div>
        <div><Label>Proxy resolution</Label>
          <Select value={p.proxy_height} onChange={(e) => set("proxy_height", Number(e.target.value))}>
            <option value={540}>540p (lightest)</option><option value={720}>720p</option><option value={1080}>1080p</option>
          </Select>
          <p className="text-[11px] text-ink-400">Editing plays proxies; exports always render from the original files.</p>
        </div>
        <div><Label hint="seconds">Autosave every</Label>
          <Input type="number" min={5} max={600} value={p.autosave_seconds} onChange={(e) => set("autosave_seconds", Number(e.target.value))} />
        </div>
      </fieldset>
      {!owner && <p className="mt-3 text-xs text-ink-400">Only the owner can change performance settings.</p>}
      {owner && (
        <div className="mt-4 flex items-center gap-3">
          <Button loading={busy} onClick={async () => {
            setBusy(true); setErr(null); setMsg(null);
            try { await api("/system/performance", { method: "PUT", json: p }); setMsg("Saved"); onSaved(); } catch (e: any) { setErr(e.message); }
            setBusy(false);
          }}>Save settings</Button>
          {msg && <span className="text-sm text-emerald-300">{msg}</span>}
        </div>
      )}
      <ErrorBox error={err} />
    </Card>
  );
}

export default function HardwarePage() {
  const me = useMe();
  const q = useApi<any>("/system/hardware", { poll: 2000 });
  const [rescanning, setRescanning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const hist = useRef<{ cpu: number[]; ram: number[]; gpu: number[] }>({ cpu: [], ram: [], gpu: [] });
  const lastTs = useRef<number | null>(null);

  const d = q.data;
  const machine = d?.this_machine;
  const m = machine?.metrics;
  if (m?.available && m.timestamp !== lastTs.current) {
    lastTs.current = m.timestamp;
    const push = (k: "cpu" | "ram" | "gpu", v: number | null | undefined) => { if (v != null) hist.current[k] = [...hist.current[k], v].slice(-60); };
    push("cpu", m.cpu_percent); push("ram", m.ram_percent); push("gpu", m.gpus?.[0]?.utilization_percent);
  }
  const accel = machine?.acceleration;

  return (
    <>
      <PageHeader title="Hardware" subtitle="Local processing: GPU, CPU, memory and disk of the machine doing the work — live."
        actions={me?.user.role === "owner" || me?.user.role === "admin" ? (
          <Button variant="secondary" loading={rescanning} onClick={async () => {
            setRescanning(true); setErr(null);
            try { await api("/system/hardware/rescan", { method: "POST" }); q.reload(); } catch (e: any) { setErr(e.message); }
            setRescanning(false);
          }}><RefreshCw className="h-4 w-4" /> Re-test hardware</Button>
        ) : undefined} />
      <ErrorBox error={err || q.error} />
      {!d ? <Loading label="Reading hardware" /> : (
        <div className="space-y-6">
          {machine ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <Meter icon={<MonitorCog className="h-3.5 w-3.5" />} label="GPU utilisation" value={m?.gpus?.[0]?.utilization_percent} history={hist.current.gpu} warn={95}
                  detail={machine.gpus?.[0] ? `${machine.gpus[0].name}${m?.gpus?.[0]?.temperature_c != null ? ` · ${m.gpus[0].temperature_c}°C` : ""}` : "No GPU detected"} />
                <Meter icon={<Cpu className="h-3.5 w-3.5" />} label="CPU" value={m?.cpu_percent} history={hist.current.cpu} warn={95}
                  detail={`${machine.cpu_cores} cores / ${machine.cpu_threads} threads${m?.cpu_temperature_c != null ? ` · ${m.cpu_temperature_c}°C` : ""}`} />
                <Meter icon={<MemoryStick className="h-3.5 w-3.5" />} label="Memory (RAM)" value={m?.ram_percent} history={hist.current.ram} warn={90}
                  detail={`${bytes(m?.ram_used_bytes)} used of ${bytes(m?.ram_total_bytes)} · CoreGrow ${bytes(m?.app_memory_bytes)}`} />
                <div className="rounded-xl border border-ink-700 bg-ink-850 p-4">
                  <div className="flex items-center gap-2 text-xs text-ink-300"><HardDrive className="h-3.5 w-3.5" />Disk</div>
                  {m?.disks?.map((dk: any) => (
                    <div key={dk.label} className="mt-2">
                      <div className="flex justify-between text-[11px]"><span className="text-ink-300">{dk.label}</span><span className="tabular-nums">{bytes(dk.free_bytes)} free</span></div>
                      <Progress value={dk.percent / 100} className="mt-1" />
                      <div className="text-[10px] text-ink-400">{bytes(dk.used_bytes)} of {bytes(dk.total_bytes)} used</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid gap-6 lg:grid-cols-2">
                <Card title="This machine">
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                    <dt className="text-ink-400">Agent</dt><dd>{machine.agent_name} <Badge tone="green">{machine.location}</Badge></dd>
                    <dt className="text-ink-400">System</dt><dd>{machine.os} · {machine.arch}</dd>
                    <dt className="text-ink-400">CPU</dt><dd>{machine.cpu}</dd>
                    <dt className="text-ink-400">RAM</dt><dd>{bytes(machine.ram_total_bytes)}</dd>
                    {machine.gpus?.map((g: any, i: number) => (
                      <Fragment key={i}><dt className="text-ink-400">GPU {machine.gpus.length > 1 ? i + 1 : ""}</dt>
                        <dd>{g.vendor} · {g.name}<span className="block text-xs text-ink-400">
                          {g.vram_mb ? `${g.vram_mb >= 1024 ? (g.vram_mb / 1024).toFixed(1) + " GB" : g.vram_mb + " MB"} ${g.memory_type || "VRAM"}` : "VRAM unknown"}
                          {m?.gpus?.[i]?.vram_used_mb != null && ` · ${m.gpus[i].vram_used_mb} MB in use`}
                          {m?.gpus?.[i]?.shared_memory_used_mb != null && ` · ${m.gpus[i].shared_memory_used_mb} MB in use`}
                          {g.metal ? ` · ${g.metal}` : ""}{g.driver ? ` · driver ${g.driver}` : ""}</span></dd></Fragment>
                    ))}
                    {!machine.gpus?.length && <><dt className="text-ink-400">GPU</dt><dd className="text-amber-300">None detected — software processing</dd></>}
                  </dl>
                  {m && m.gpus?.every((g: any) => g.temperature_c == null) && m.cpu_temperature_c == null && (
                    <p className="mt-3 text-[11px] text-ink-400">Temperatures are not exposed by this operating system without extra privileged tools, so none are shown rather than guessed.</p>
                  )}
                </Card>
                <Card title="Acceleration (tested on this machine)">
                  {accel ? (
                    <div className="space-y-3 text-sm">
                      <p><Badge tone={accel.method ? "green" : "amber"}>{accel.method ? "Hardware" : "Software"}</Badge> <span className="ml-1">{accel.description}</span></p>
                      <table className="w-full text-xs">
                        <thead><tr className="text-left text-ink-400"><th className="py-1">Method</th><th>H.264</th><th>HEVC</th><th>ProRes</th><th>Decode</th></tr></thead>
                        <tbody>
                          {Object.entries(accel.encoders || {}).map(([fam, codecs]: any) => (
                            <tr key={fam} className="border-t border-ink-800">
                              <td className="py-1 font-mono">{fam}</td>
                              {["h264", "hevc", "prores"].map((c) => <td key={c}>{codecs[c] ? <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-label="works" /> : codecs[c] === false ? <XCircle className="h-4 w-4 text-ink-500" aria-label="failed test" /> : <span className="text-ink-500">—</span>}</td>)}
                              <td>{accel.decoders?.[fam] ? <CheckCircle2 className="h-4 w-4 text-emerald-400" /> : <span className="text-ink-500">—</span>}</td>
                            </tr>
                          ))}
                          {!Object.keys(accel.encoders || {}).length && <tr><td colSpan={5} className="py-2 text-ink-400">No hardware encoder passed its test. Renders use libx264 / libx265 / ProRes (software).</td></tr>}
                        </tbody>
                      </table>
                      <p className="text-[11px] text-ink-400">Each encoder and decoder is checked with a real test encode before it is used. If a hardware render fails on particular footage, CoreGrow re-renders in software automatically and records it on the render.</p>
                    </div>
                  ) : <Loading />}
                </Card>
              </div>
            </>
          ) : (
            <Card title="Processing machine">
              <p className="text-sm text-ink-300">This server runs in distributed mode; the hardware below is reported by the processing agents (the local worker on your computer and any cloud workers).</p>
            </Card>
          )}

          <Card title="Active renders">
            {!d.renders?.length ? <p className="text-sm text-ink-400">Nothing rendering right now.</p> : (
              <ul className="space-y-3">
                {d.renders.map((r: any) => (
                  <li key={r.id} className="rounded-lg border border-ink-700 p-3 text-sm">
                    <div className="flex justify-between gap-2"><span className="truncate font-medium">{r.project} · {r.label}</span><span className="text-xs capitalize text-ink-300">{r.status.replace("_", " ")}</span></div>
                    <Progress value={r.progress} className="mt-2" />
                    <div className="mt-1 flex flex-wrap gap-x-4 text-xs text-ink-300">
                      <span>{Math.round(r.progress * 100)}%</span>
                      {r.processing?.speed_x != null && <span>Speed {Number(r.processing.speed_x).toFixed(2)}×</span>}
                      {r.processing?.fps != null && <span>{Number(r.processing.fps).toFixed(0)} fps</span>}
                      {r.processing?.eta_s != null && <span>ETA {secs(r.processing.eta_s)}</span>}
                      {r.processing?.encoder && <span>{r.processing.hardware_encoding ? "GPU" : "CPU"} · {r.processing.encoder}</span>}
                      {r.processing?.peak_memory_bytes != null && <span>RAM {bytes(r.processing.peak_memory_bytes)}</span>}
                      {r.processing?.agent && <span>on {r.processing.agent}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            {d.performance && <PerformanceForm initial={d.performance} owner={me?.user.role === "owner"} onSaved={q.reload} />}
            <Card title="Processing agents">
              <p className="mb-3 text-xs text-ink-400">Mode: <b className="text-ink-200">{d.mode}</b>. A browser cannot reach your GPU, so the local agent (the CoreGrow API/worker running on your computer) does the heavy work and reports here.</p>
              <ul className="space-y-2">
                {d.agents?.map((a: any) => (
                  <li key={a.id} className="flex items-center gap-3 rounded-lg border border-ink-700 p-2.5 text-sm">
                    <Server className="h-4 w-4 text-ink-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{a.name} <span className="text-xs text-ink-400">· {a.location} · {a.platform}</span></div>
                      <div className="text-[11px] text-ink-400">Last seen {ago(a.last_seen_at)}{a.hardware?.gpus?.length ? ` · ${a.hardware.gpus.map((g: any) => g.name).join(", ")}` : ""}</div>
                    </div>
                    <Badge tone={a.online ? "green" : "neutral"}>{a.online ? "online" : "offline"}</Badge>
                  </li>
                ))}
                {!d.agents?.length && <li className="text-sm text-amber-300">No processing agent has checked in yet.</li>}
              </ul>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
