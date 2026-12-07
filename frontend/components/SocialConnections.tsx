"use client";
import { Link2, Link2Off, RefreshCw, Settings2, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, Button, ErrorBox, StatusBadge } from "@/components/ui";
import { api, useApi } from "@/lib/api";

/** Every platform with a clear Connect / Disconnect button. Used on Settings and Publishing. */
export function SocialConnections({ owner, onChange }: { owner: boolean; onChange?: () => void }) {
  const providers = useApi<any[]>("/social/providers");
  const accounts = useApi<any[]>("/social/accounts");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // connecting happens in the web browser: refresh when you come back to the app
  useEffect(() => {
    const f = () => { accounts.reload(); providers.reload(); };
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function connect(platform: string) {
    setErr(null); setBusy(platform);
    try { const r = await api<{ auth_url: string }>(`/social/${platform}/connect`); window.location.href = r.auth_url; }
    catch (e: any) { setErr(e.message); }
    setBusy(null);
  }

  async function disconnect(a: any) {
    if (!confirm(`Disconnect ${a.account_name} (${a.platform})?\n\nCoreGrow forgets its sign-in and cancels posts still scheduled to it. You can connect it again at any time.`)) return;
    setErr(null); setBusy(a.id);
    try { await api(`/social/accounts/${a.id}`, { method: "DELETE" }); accounts.reload(); onChange?.(); }
    catch (e: any) { setErr(e.message); }
    setBusy(null);
  }

  async function remove(a: any) {
    setErr(null); setBusy(a.id);
    try { await api(`/social/accounts/${a.id}?forget=true`, { method: "DELETE" }); accounts.reload(); onChange?.(); }
    catch (e: any) { setErr(e.message); }
    setBusy(null);
  }

  return (
    <div className="space-y-3 text-sm">
      <ErrorBox error={err || providers.error || accounts.error} />
      {!owner && <p className="text-xs text-ink-400">Only the owner can connect or disconnect accounts.</p>}
      <ul className="space-y-3">
        {providers.data?.map((p) => {
          const acc = (accounts.data || []).filter((a) => a.platform === p.platform);
          const live = acc.filter((a) => a.status === "connected");
          return (
            <li key={p.platform} className="rounded-lg border border-ink-700 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex flex-wrap items-center gap-2 font-medium">{p.name}
                  {live.length ? <Badge tone="green">connected</Badge> : p.available ? <Badge>not connected</Badge>
                    : p.implemented ? <Badge tone="amber">needs set-up</Badge> : <Badge>needs approval</Badge>}
                </span>
                {p.available ? (
                  <Button size="sm" variant={live.length ? "secondary" : "primary"} disabled={!owner} loading={busy === p.platform} onClick={() => connect(p.platform)}>
                    <Link2 className="h-3.5 w-3.5" /> {live.length ? "Connect another" : "Connect"}
                  </Button>
                ) : p.implemented ? (
                  <Link href="/settings#ai" className="inline-flex items-center gap-1 rounded-lg border border-ink-600 px-2.5 py-1 text-xs hover:border-brand-500"><Settings2 className="h-3.5 w-3.5" /> Set up</Link>
                ) : (
                  <Button size="sm" variant="secondary" disabled title={p.requirements}><Link2 className="h-3.5 w-3.5" /> Connect</Button>
                )}
              </div>
              {acc.map((a) => (
                <div key={a.id} className="mt-2 flex items-center justify-between gap-2 rounded-md bg-ink-800/60 px-2 py-1.5 text-xs">
                  <span className="truncate">{a.account_name || a.external_id}</span>
                  <span className="flex shrink-0 items-center gap-2"><StatusBadge status={a.status} />
                    {a.status === "connected" ? (
                      <Button size="sm" variant="danger" disabled={!owner} loading={busy === a.id} onClick={() => disconnect(a)}><Link2Off className="h-3.5 w-3.5" /> Disconnect</Button>
                    ) : (<>
                      {p.available && <Button size="sm" variant="secondary" disabled={!owner} onClick={() => connect(p.platform)}><RefreshCw className="h-3.5 w-3.5" /> Reconnect</Button>}
                      <Button size="sm" variant="ghost" disabled={!owner} loading={busy === a.id} title="Remove from this list" onClick={() => remove(a)}><Trash2 className="h-3.5 w-3.5" /> Remove</Button>
                    </>)}
                  </span>
                </div>
              ))}
              {!p.available && (
                <p className="mt-2 text-[11px] text-ink-400">
                  {p.implemented ? <>Add your {p.platform === "youtube" ? "Google (YouTube)" : "Meta app"} keys in <Link href="/settings#ai" className="text-brand-300">Settings → AI &amp; connections</Link>, then press Connect.</>
                    : <>{p.name} only lets apps post after it approves them: {p.requirements}</>}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <p className="text-[11px] text-ink-400">Connecting opens the platform&apos;s own sign-in page in your web browser. CoreGrow never sees your password, only a permission you can take back here at any time.</p>
    </div>
  );
}
