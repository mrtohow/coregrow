"use client";
import { CheckCircle2, XCircle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { useMe } from "@/components/AppShell";
import { SocialConnections } from "@/components/SocialConnections";
import { Badge, Button, Card, ErrorBox, Input, Label, PageHeader, StatusBadge } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { bytes, when } from "@/lib/format";

const Ok = ({ ok }: { ok: any }) => ok ? <CheckCircle2 className="h-4 w-4 text-emerald-400" /> : <XCircle className="h-4 w-4 text-ink-500" />;

function SettingsInner() {
  const me = useMe();
  const params = useSearchParams();
  const sys = useApi<any>("/system/status");
  const accounts = useApi<any[]>("/social/accounts");
  const audit = useApi<any[]>(me?.user.role === "owner" ? "/audit?limit=50" : null);
  const [profile, setProfile] = useState({ display_name: me?.profile?.display_name || "", company: me?.profile?.company || "", industry: (me?.profile as any)?.industry || "" });
  const [pw, setPw] = useState({ current_password: "", new_password: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [socialKey, setSocialKey] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  // back from connecting an account in the browser: refresh the list
  useEffect(() => {
    const f = () => { accounts.reload(); sys.reload(); };
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <PageHeader title="Settings" subtitle="Profile, security, integrations and system health." />
      {params.get("connected") && <p className="mb-4 rounded-lg bg-emerald-500/10 p-3 text-sm text-emerald-200">Connected {params.get("connected")}.</p>}
      {params.get("social_error") && <ErrorBox error={`Could not connect ${params.get("social_error")}. Check notifications for details.`} />}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Profile">
          <div className="space-y-3">
            <div><Label>Display name</Label><Input value={profile.display_name} onChange={(e) => setProfile({ ...profile, display_name: e.target.value })} /></div>
            <div><Label>Company</Label><Input value={profile.company} onChange={(e) => setProfile({ ...profile, company: e.target.value })} /></div>
            <div><Label hint="agents tailor research and content to this">Industry</Label><Input value={profile.industry} onChange={(e) => setProfile({ ...profile, industry: e.target.value })} /></div>
            <Button onClick={async () => { try { await api("/auth/profile", { method: "PATCH", json: profile }); setMsg("Profile saved"); } catch (e: any) { setErr(e.message); } }}>Save profile</Button>
          </div>
        </Card>
        <Card title="Password">
          <div className="space-y-3">
            <div><Label>Current password</Label><Input type="password" autoComplete="current-password" value={pw.current_password} onChange={(e) => setPw({ ...pw, current_password: e.target.value })} /></div>
            <div><Label hint="min 12 characters">New password</Label><Input type="password" autoComplete="new-password" value={pw.new_password} onChange={(e) => setPw({ ...pw, new_password: e.target.value })} /></div>
            <Button disabled={pw.new_password.length < 12} onClick={async () => { try { const r = await api("/auth/password", { method: "POST", json: pw }); setMsg(`Password changed. ${r.other_sessions_revoked ? `${r.other_sessions_revoked} other session(s) signed out. ` : ""}A confirmation email was sent.`); setPw({ current_password: "", new_password: "" }); } catch (e: any) { setErr(e.message); } }}>Change password</Button>
            <p className="text-[11px] text-ink-400">Forgotten it? Sign out and use “Forgot password?” on the sign-in page.</p>
          </div>
        </Card>
        <SecurityCard owner={me?.user.role === "owner"} />
        {(msg || err) && <div className="lg:col-span-2">{msg && <p className="text-sm text-emerald-300">{msg}</p>}<ErrorBox error={err} /></div>}
        {me?.user.role === "owner" && <AppKeysCard onChange={() => { sys.reload(); accounts.reload(); setSocialKey((k) => k + 1); }} />}
        <Card title="Social media accounts" className="lg:col-span-2"><div id="social" /><SocialConnections key={socialKey} owner={me?.user.role === "owner"} onChange={() => sys.reload()} /></Card>
        <Card title="System">
          <ErrorBox error={sys.error} />
          {sys.data && (
            <ul className="space-y-2 text-xs">
              <li className="flex items-center gap-2"><Ok ok={sys.data.ffmpeg} /> FFmpeg: <span className="truncate text-ink-300">{sys.data.ffmpeg || "not found — video features unavailable"}</span></li>
              <li className="flex items-center gap-2"><Ok ok={sys.data.openai_configured} /> AI ({sys.data.ai_provider === "claude" ? "Claude" : "OpenAI"}): {sys.data.openai_configured ? `configured (${sys.data.openai_model})` : "not configured — add your key under AI & connections"}</li>
              <li className="flex items-center gap-2"><Ok ok={sys.data.credentials_encryption} /> Credential encryption key {sys.data.credentials_encryption ? "set" : "missing — social accounts cannot be connected"}</li>
              <li className="flex items-center gap-2"><Ok ok={sys.data.redis !== false} /> Background jobs: {sys.data.background_jobs}{sys.data.redis === false && " (Redis unreachable)"}</li>
              <li className="flex items-center gap-2"><Ok ok /> Storage: {sys.data.storage.backend} · {bytes(sys.data.storage.used_bytes)} of {bytes(sys.data.storage.quota_bytes)}</li>
              <li><span className="text-ink-400">Encoders:</span> {Object.entries(sys.data.encoders).filter(([, v]) => v).map(([k]) => k).join(", ") || "none"} {sys.data.gpu_encoding_enabled ? "(GPU enabled)" : ""}</li>
            </ul>
          )}
        </Card>
        {me?.user.role === "owner" && (
          <Card title="Audit log" className="lg:col-span-2" pad={false}>
            <table className="w-full text-xs"><tbody>
              {audit.data?.map((a) => <tr key={a.id} className="border-b border-ink-800"><td className="px-4 py-1.5 text-ink-400">{when(a.created_at)}</td><td className="font-mono">{a.action}</td><td className="text-ink-400">{a.entity_type || ""}</td><td className="text-ink-400">{a.ip || ""}</td></tr>)}
            </tbody></table>
          </Card>
        )}
      </div>
    </>
  );
}

type AIModel = { id: string; name: string; tag: string; cost: string; use: string };

function ModelPicker({ label, models, current, busy, pick, note }:
  { label: string; models: AIModel[]; current: string; busy: boolean; pick: (m: AIModel) => void; note: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="space-y-1.5 border-t border-ink-700 pt-3">
      <div className="text-sm font-medium">{label}</div>
      {models.map((m) => {
        const on = current === m.id;
        return (
          <button key={m.id} role="radio" aria-checked={on} disabled={busy} onClick={() => !on && pick(m)}
            className={`flex w-full items-start gap-3 rounded-lg border px-3 py-2 text-left transition ${on ? "border-brand-500 bg-brand-500/10" : "border-ink-700 hover:border-ink-500"}`}>
            <span className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full border-2 ${on ? "border-brand-400 bg-brand-400" : "border-ink-500"}`} />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2 text-sm font-medium">{m.name}
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${m.tag === "Recommended" ? "bg-emerald-500/15 text-emerald-300" : "bg-ink-700 text-ink-200"}`}>{m.tag}</span>
                <span className="text-[11px] font-normal text-ink-400">cost: {m.cost}</span></span>
              <span className="block text-[11px] text-ink-300">{m.use}</span>
            </span>
          </button>
        );
      })}
      <p className="text-[10px] text-ink-400">{note}</p>
    </div>
  );
}

function AppKeysCard({ onChange }: { onChange: () => void }) {
  const st = useApi<any>("/system/app-keys");
  const [openai, setOpenai] = useState("");
  const [claude, setClaude] = useState("");
  const [gid, setGid] = useState("");
  const [gsecret, setGsecret] = useState("");
  const [meta, setMeta] = useState({ id: "", secret: "", config: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const save = async (key: string, json: Record<string, string>, done: string) => {
    setBusy(key); setMsg(null); setErr(null);
    try { await api("/system/app-keys", { method: "PUT", json }); setMsg(done); setOpenai(""); setClaude(""); setGid(""); setGsecret(""); setMeta({ id: "", secret: "", config: "" }); st.reload(); onChange(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(null); }
  };
  const d = st.data;
  if (!d) return null;
  if (!d.editable) return (
    <Card title="AI & connections" className="lg:col-span-2">
      <p className="text-xs text-ink-300">On the online server, keys are set in <code>server.env</code> on the server (see deploy/hostinger/README.md), then <code>docker compose up -d</code>.</p>
    </Card>
  );
  const testAI = async () => {
    setBusy("test"); setMsg(null); setErr(null);
    try { const r = await api<{ ok: boolean; message: string }>("/system/app-keys/test", { method: "POST" }); r.ok ? setMsg(r.message) : setErr(r.message); }
    catch (e: any) { setErr(e.message); } finally { setBusy(null); }
  };
  return (
    <Card title="AI & connections" className="lg:col-span-2">
      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-ink-700 px-3 py-2.5">
        <span className="text-sm font-medium">Text AI uses</span>
        <div role="radiogroup" aria-label="Text AI provider" className="flex gap-1">
          {([["openai", "OpenAI", d.openai.set], ["claude", "Claude", d.claude.set]] as const).map(([id, name, set]) => {
            const on = d.provider === id;
            return <button key={id} role="radio" aria-checked={on} disabled={!set || busy === "provider"}
              title={set ? undefined : `Save a ${name} key first`}
              onClick={() => !on && save("provider", { ai_provider: id }, `Text AI now uses ${name}.`)}
              className={`rounded-md border px-3 py-1 text-sm transition disabled:opacity-40 ${on ? "border-brand-500 bg-brand-500/15 text-ink-50" : "border-ink-700 hover:border-ink-500"}`}>{name}</button>;
          })}
        </div>
        {(d.openai.set || d.claude.set) && <Button variant="secondary" loading={busy === "test"} onClick={testAI}>Test AI now</Button>}
        <span className="basis-full text-[11px] text-ink-400">AI Command, Research, Content Studio, thumbnails and AI edit plans use this. Captions and transcripts run on this computer, no key needed. An OpenAI key is optional: with it, thumbnails get AI-generated photos and captions use OpenAI's speech-to-text.</span>
      </div>
      <div id="ai" className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium"><Ok ok={d.openai.set} /> OpenAI <span className="text-xs font-normal text-ink-400">(optional)</span> {d.openai.set ? <span className="text-xs font-normal text-ink-400">key {d.openai.hint} · {d.openai.model}</span> : <span className="text-xs font-normal text-ink-400">not set</span>}</div>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] text-ink-300">
            <li>Open <a className="text-brand-400 underline" href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">platform.openai.com/api-keys</a> → <b>Create new secret key</b> → <b>Copy</b>.</li>
            <li>Add credit under <a className="text-brand-400 underline" href="https://platform.openai.com/settings/organization/billing" target="_blank" rel="noreferrer">Billing</a> (separate from ChatGPT Plus).</li>
            <li>Paste it below and click Save. It is checked with OpenAI and stored only on this computer.</li>
          </ol>
          <div><Label>{d.openai.set ? "Replace OpenAI API key" : "OpenAI API key"}</Label>
            <Input type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" value={openai} onChange={(e) => setOpenai(e.target.value)} /></div>
          <div className="flex gap-2">
            <Button loading={busy === "openai"} disabled={!openai.trim()} onClick={() => save("openai", { openai_api_key: openai }, "OpenAI key saved and working. AI agents are ready.")}>Save and test</Button>
            {d.openai.set && <Button variant="ghost" onClick={() => save("openai-rm", { openai_api_key: "", ...(d.provider === "openai" ? { ai_provider: "" } : {}) }, "OpenAI key removed.")}>Remove</Button>}
          </div>
          {d.openai.models && <ModelPicker label="OpenAI model" models={d.openai.models} current={d.openai.model} busy={busy === "model"}
            pick={(m) => save("model", { openai_model: m.id }, `OpenAI model set to ${m.name}.`)}
            note="Prices are set by OpenAI and change over time; check platform.openai.com/pricing. Set a monthly limit under Billing so you're never charged more than you choose." />}
        </div>
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium"><Ok ok={d.claude.set} /> Claude {d.claude.set ? <span className="text-xs font-normal text-ink-400">key {d.claude.hint} · {d.claude.model}</span> : <span className="text-xs font-normal text-ink-400">not set</span>}</div>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] text-ink-300">
            <li>Open <a className="text-brand-400 underline" href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">console.anthropic.com → API Keys</a> → <b>Create Key</b> → <b>Copy</b>.</li>
            <li>Add credit under <a className="text-brand-400 underline" href="https://console.anthropic.com/settings/billing" target="_blank" rel="noreferrer">Billing</a> (separate from a Claude Pro or Max plan).</li>
            <li>Paste it below and click Save. It is checked with Claude and stored only on this computer.</li>
          </ol>
          <div><Label>{d.claude.set ? "Replace Claude API key" : "Claude API key"}</Label>
            <Input type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-…" value={claude} onChange={(e) => setClaude(e.target.value)} /></div>
          <div className="flex gap-2">
            <Button loading={busy === "claude"} disabled={!claude.trim()} onClick={() => save("claude", { anthropic_api_key: claude, ai_provider: "claude" }, "Claude key saved and working. Text AI now uses Claude.")}>Save and test</Button>
            {d.claude.set && <Button variant="ghost" onClick={() => save("claude-rm", { anthropic_api_key: "", ...(d.provider === "claude" ? { ai_provider: "" } : {}) }, "Claude key removed.")}>Remove</Button>}
          </div>
          {d.claude.models && <ModelPicker label="Claude model" models={d.claude.models} current={d.claude.model} busy={busy === "cmodel"}
            pick={(m) => save("cmodel", { claude_model: m.id }, `Claude model set to ${m.name}.`)}
            note="List prices per million tokens (input / output) from Anthropic; check claude.com/pricing for changes. Set a spend limit under Billing so you're never charged more than you choose." />}
        </div>
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium"><Ok ok={d.google.client_id_set && d.google.client_secret_set} /> YouTube (Google OAuth client)</div>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] text-ink-300">
            <li>In <a className="text-brand-400 underline" href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noreferrer">Google Cloud</a>, create a project and <b>enable YouTube Data API v3</b>.</li>
            <li><b>OAuth consent screen</b>: External, add your Google account under <b>Test users</b>.</li>
            <li><b>Credentials → Create credentials → OAuth client ID → Web application</b>. Authorised redirect URI:<br /><code className="select-all break-all text-ink-100">{d.google.redirect_uri}</code></li>
            <li>Paste the Client ID and Client secret below, save, then click <b>Connect</b> next to YouTube.</li>
          </ol>
          <div><Label>{d.google.client_id_set ? `Client ID (set ${d.google.client_id_hint})` : "Client ID"}</Label>
            <Input autoComplete="off" spellCheck={false} placeholder="…apps.googleusercontent.com" value={gid} onChange={(e) => setGid(e.target.value)} /></div>
          <div><Label>{d.google.client_secret_set ? "Client secret (set)" : "Client secret"}</Label>
            <Input type="password" autoComplete="off" spellCheck={false} value={gsecret} onChange={(e) => setGsecret(e.target.value)} /></div>
          <Button loading={busy === "google"} disabled={!gid.trim() && !gsecret.trim()}
            onClick={() => save("google", { ...(gid.trim() ? { google_client_id: gid } : {}), ...(gsecret.trim() ? { google_client_secret: gsecret } : {}) }, "Google credentials saved. Click Connect next to YouTube.")}>Save</Button>
        </div>
        {d.meta && <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium"><Ok ok={d.meta.app_id_set && d.meta.app_secret_set && d.meta.config_id_set} /> Facebook + Instagram (one Meta app)</div>
          <ol className="list-decimal space-y-1 pl-4 text-[11px] text-ink-300">
            <li>Instagram must be a <b>professional</b> account (Business or Creator) linked to your <b>Facebook Page</b>.</li>
            <li>On <a className="text-brand-400 underline" href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer">developers.facebook.com → My Apps</a>, click <b>Create app</b> and choose the <b>Business</b> type.</li>
            <li>Add <b>Facebook Login for Business</b>. Under <b>Configurations → Create</b>, choose <b>User access token</b> and these permissions: <code className="text-ink-100">pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish</code>. Copy the <b>Configuration ID</b>.</li>
            <li><b>App settings → Basic</b>: copy the <b>App ID</b> and <b>App secret</b>.</li>
            <li>Leave the app in <b>Development</b> mode. You are its admin, so it can post to your own Page and Instagram without App Review. Facebook allows these return addresses automatically in Development mode; if it asks, add them under Valid OAuth Redirect URIs:<br />{d.meta.redirect_uris.map((u: string) => <code key={u} className="block select-all break-all text-ink-100">{u}</code>)}</li>
            <li>Paste the three values below, save, then click <b>Connect</b> next to Facebook and Instagram.</li>
          </ol>
          <div><Label>{d.meta.app_id_set ? `App ID (set ${d.meta.app_id_hint})` : "App ID"}</Label>
            <Input autoComplete="off" spellCheck={false} inputMode="numeric" value={meta.id} onChange={(e) => setMeta({ ...meta, id: e.target.value })} /></div>
          <div><Label>{d.meta.app_secret_set ? "App secret (set)" : "App secret"}</Label>
            <Input type="password" autoComplete="off" spellCheck={false} value={meta.secret} onChange={(e) => setMeta({ ...meta, secret: e.target.value })} /></div>
          <div><Label>{d.meta.config_id_set ? "Configuration ID (set)" : "Configuration ID"}</Label>
            <Input autoComplete="off" spellCheck={false} inputMode="numeric" value={meta.config} onChange={(e) => setMeta({ ...meta, config: e.target.value })} /></div>
          <Button loading={busy === "meta"} disabled={!meta.id.trim() && !meta.secret.trim() && !meta.config.trim()}
            onClick={() => save("meta", { ...(meta.id.trim() ? { meta_app_id: meta.id } : {}), ...(meta.secret.trim() ? { meta_app_secret: meta.secret } : {}), ...(meta.config.trim() ? { meta_config_id: meta.config } : {}) }, "Meta app saved and checked with Facebook. Click Connect next to Facebook and Instagram.")}>Save and check</Button>
        </div>}
      </div>
      {msg && <p className="mt-4 text-sm text-emerald-300">{msg}</p>}
      <ErrorBox error={err} />
    </Card>
  );
}

function SecurityCard({ owner }: { owner: boolean }) {
  const me = useApi<any>("/auth/me");
  const sessions = useApi<any[]>("/auth/sessions");
  const email = useApi<any>(owner ? "/system/email" : null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key); setErr(null); setMsg(null);
    try { const m = await fn(); if (m) setMsg(m); } catch (e: any) { setErr(e.message); }
    setBusy(null);
  };
  const e = email.data;
  return (
    <Card title="Account security" className="lg:col-span-2">
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-2 text-sm">
          <div className="text-xs font-semibold uppercase tracking-wider text-ink-400">Email address</div>
          <p className="break-all">{me.data?.user.email}</p>
          {me.data && (me.data.email_verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">not verified</Badge>)}
          {me.data && !me.data.email_verified && (
            <Button size="sm" variant="secondary" loading={busy === "verify"} onClick={() => act("verify", async () => {
              const r = await api("/auth/verify-email/send", { method: "POST" });
              return r.already_verified ? "Already verified." : "Verification email sent — open the link in it.";
            })}>Send verification email</Button>
          )}
          <p className="text-[11px] text-ink-400">Change the owner email from the server with <code>python -m app.cli set-owner-email</code>; it then needs verifying again.</p>
        </div>
        <div className="space-y-2 text-sm lg:col-span-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-ink-400">Signed-in sessions</span>
            {(sessions.data?.length || 0) > 1 && <Button size="sm" variant="ghost" loading={busy === "others"} onClick={() => act("others", async () => {
              const r = await api("/auth/sessions/revoke-others", { method: "POST" }); sessions.reload(); return `${r.revoked} other session(s) signed out.`;
            })}>Sign out all others</Button>}
          </div>
          <ErrorBox error={sessions.error} />
          <ul className="space-y-1.5">
            {sessions.data?.map((x) => (
              <li key={x.id} className="flex items-center gap-2 rounded-lg border border-ink-700 px-3 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="truncate" title={x.user_agent || ""}>{(x.user_agent || "Unknown device").slice(0, 80)}</div>
                  <div className="text-ink-400">{x.ip || "?"} · signed in {when(x.created_at)} · active {when(x.last_seen_at)}</div>
                </div>
                {x.current ? <Badge tone="green">this device</Badge> : (
                  <Button size="sm" variant="ghost" loading={busy === x.id} onClick={() => act(x.id, async () => { await api(`/auth/sessions/${x.id}`, { method: "DELETE" }); sessions.reload(); return "Session signed out."; })}>Sign out</Button>
                )}
              </li>
            ))}
          </ul>
        </div>
        {owner && (
          <div className="space-y-2 text-sm lg:col-span-3">
            <div className="text-xs font-semibold uppercase tracking-wider text-ink-400">Email delivery (password resets, verification)</div>
            <ErrorBox error={email.error} />
            {e && (
              <div className="flex flex-wrap items-start gap-4">
                <div className="space-y-1 text-xs">
                  <p className="flex items-center gap-2">
                    {e.verified_working ? <Badge tone="green">working — last test accepted</Badge> : e.backend === "smtp" ? <Badge tone="amber">configured, not yet proven</Badge> : <Badge tone="amber">{e.backend === "console" ? "development outbox only" : "disabled"}</Badge>}
                    <span className="text-ink-300">{e.backend === "smtp" ? `${e.host}:${e.port} (${e.security})` : e.note}</span>
                  </p>
                  <p className="text-ink-400">From: {e.from || "—"}</p>
                  {e.last_delivery && <p className="text-ink-400">Last delivery: {when(e.last_delivery.at)} · {e.last_delivery.purpose} · {e.last_delivery.detail}</p>}
                  {e.last_failure && <p className="text-red-300">Last failure: {when(e.last_failure.at)} · {e.last_failure.detail}</p>}
                  {!e.verified_working && <p className="text-ink-400">Password-reset emails only reach you once SMTP (or an authorised email API) for your domain is configured on the server and a test succeeds. See docs/DEPLOYMENT.md → Email.</p>}
                </div>
                <Button size="sm" variant="secondary" className="ml-auto" disabled={!e.configured} loading={busy === "test"} onClick={() => act("test", async () => {
                  const r = await api("/system/email/test", { method: "POST" }); email.reload(); return `Test email: ${r.detail}`;
                })}>Send test email</Button>
              </div>
            )}
          </div>
        )}
      </div>
      {msg && <p className="mt-3 text-sm text-emerald-300">{msg}</p>}
      <ErrorBox error={err} />
    </Card>
  );
}

export default function SettingsPage() { return <Suspense><SettingsInner /></Suspense>; }
