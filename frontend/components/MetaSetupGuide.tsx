"use client";
import { Check, ChevronDown, Copy } from "lucide-react";
import { ReactNode, useEffect, useState } from "react";

export const META_PERMISSIONS = "pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish";
const KEY = "coregrow.metaGuide.done";

type MetaStatus = { app_id_set?: boolean; app_secret_set?: boolean; config_id_set?: boolean; redirect_uris?: string[] };

function CopyText({ text, label = "Copy" }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" className="ml-1 inline-flex items-center gap-1 rounded border border-ink-700 px-1.5 py-0.5 text-[10px] text-ink-200 hover:border-brand-400"
      onClick={async () => { try { await navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1500); } catch { /* select-all fallback below */ } }}>
      {ok ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}{ok ? "Copied" : label}
    </button>
  );
}

const A = ({ href, children }: { href: string; children: ReactNode }) =>
  <a className="text-brand-400 underline" href={href} target="_blank" rel="noreferrer">{children}</a>;

/** A step-by-step, tick-as-you-go guide for creating the Meta app, shown above the three Meta fields in Settings. */
export function MetaSetupGuide({ status }: { status: MetaStatus }) {
  const [done, setDone] = useState<Record<number, boolean>>({});
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { try { setDone(JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* fresh start */ } }, []);
  const toggle = (i: number) => {
    const next = { ...done, [i]: !done[i] };
    setDone(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* not saved, still works */ }
  };

  const redirects = status.redirect_uris || [];
  const steps: { title: string; auto?: boolean; body: ReactNode }[] = [
    {
      title: "Get Instagram ready",
      body: <>
        <p>Instagram can only be posted to if it is a <b>professional</b> account linked to your Facebook Page.</p>
        <ul className="list-disc pl-4">
          <li>In the Instagram app: <b>Settings → Account type and tools → Switch to professional account</b> (Business or Creator).</li>
          <li>On Facebook, open your Page: <b>Settings → Linked accounts → Instagram → Connect</b>.</li>
        </ul>
        <p>Only posting to Facebook? You can skip this.</p>
      </>,
    },
    {
      title: "Open Meta for Developers",
      body: <>
        <p>Open <A href="https://developers.facebook.com/">developers.facebook.com</A> and log in with the Facebook account that manages your Page. Then click <b>My Apps</b> (top right).</p>
        <p>First time? Click <b>Get started</b>, accept the terms, verify your phone or email, and pick <b>Developer</b> when asked what describes you.</p>
        <p className="text-ink-400">Page in another language? Right-click the page and choose <b>Translate to English</b> (Spanish: <i>Traducir a inglés</i>), or change the language at the very bottom of the page. If a link says the page is broken, go back to the home page and click <b>My Apps</b>.</p>
      </>,
    },
    {
      title: "Create the app",
      body: <ul className="list-disc pl-4">
        <li>Click <b>Create app</b>.</li>
        <li><b>App name:</b> anything, for example <i>CoreGrow Publisher</i>. <b>Contact email:</b> your email.</li>
        <li><b>Use case:</b> scroll to the bottom and choose <b>Other</b>, then <b>Next</b>.</li>
        <li><b>App type:</b> choose <b>Business</b>, then <b>Next</b>. (This matters: Instagram posting needs a Business app.)</li>
        <li>If it asks for a <b>business portfolio</b>, you can choose not to connect one for now.</li>
        <li>Click <b>Create app</b> and enter your Facebook password if asked.</li>
      </ul>,
    },
    {
      title: "Add Facebook Login for Business",
      body: <p>On the app's dashboard find <b>Add products to your app</b>, then click <b>Set up</b> on <b>Facebook Login for Business</b>. It now appears in the left menu.</p>,
    },
    {
      title: "Create a configuration and copy its ID",
      auto: status.config_id_set,
      body: <>
        <ul className="list-disc pl-4">
          <li>Left menu: <b>Facebook Login for Business → Configurations → Create configuration</b>.</li>
          <li><b>Name:</b> CoreGrow. <b>Login variation:</b> General.</li>
          <li><b>Access token:</b> <b>User access token</b>.</li>
          <li><b>Assets:</b> tick <b>Pages</b> and <b>Instagram accounts</b>.</li>
          <li><b>Permissions:</b> add these five:<br /><code className="select-all break-all text-ink-100">{META_PERMISSIONS}</code><CopyText text={META_PERMISSIONS} /></li>
          <li>Click <b>Create</b>. Copy the <b>Configuration ID</b> it shows and paste it into the <b>Configuration ID</b> box below.</li>
        </ul>
      </>,
    },
    {
      title: "Copy the App ID and App secret",
      auto: status.app_id_set && status.app_secret_set,
      body: <>
        <ul className="list-disc pl-4">
          <li>Left menu: <b>App settings → Basic</b>.</li>
          <li>Copy the <b>App ID</b> into the <b>App ID</b> box below.</li>
          <li>Next to <b>App secret</b> click <b>Show</b> (Facebook asks for your password), copy it into the <b>App secret</b> box below.</li>
        </ul>
        <p className="text-amber-300">The App secret is like a password. Paste it only into CoreGrow — never into a chat, email or website.</p>
      </>,
    },
    {
      title: "Save, then connect",
      body: <>
        <p>Click <b>Save and check</b> below. CoreGrow checks the keys with Facebook and tells you if one is wrong.</p>
        <p>Then, under <b>Social media accounts</b>, click <b>Connect</b> next to Facebook and next to Instagram. Log in, choose your Page and Instagram account, and allow everything it asks for.</p>
        <p>Keep the app in <b>Development</b> mode. You are its admin, so it can post to your own Page and Instagram without Meta's App Review.</p>
        <p className="text-ink-400">If Facebook says the address is not allowed, open <b>Facebook Login for Business → Settings</b> and add these under <b>Valid OAuth Redirect URIs</b>:</p>
        {redirects.map((u) => <div key={u}><code className="select-all break-all text-ink-100">{u}</code><CopyText text={u} /></div>)}
        <p className="text-ink-400">If it says no Pages were found, you must be an admin of the Page, and you must tick it when Facebook asks which Pages to share.</p>
      </>,
    },
  ];
  const isDone = (i: number) => !!(done[i] || steps[i].auto);
  const count = steps.filter((_, i) => isDone(i)).length;

  return (
    <div className="rounded-lg border border-ink-700 p-3 text-[11px] text-ink-300">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-medium text-ink-100">Step-by-step setup (about 10 minutes)</span>
        <span>{count} of {steps.length} done</span>
      </div>
      <ol className="space-y-1">
        {steps.map((s, i) => (
          <li key={i} className="rounded border border-ink-800">
            <div className="flex items-center gap-2 px-2 py-1.5">
              <input type="checkbox" aria-label={`Mark step ${i + 1} done`} checked={isDone(i)} disabled={!!s.auto} onChange={() => toggle(i)} />
              <button type="button" className="flex flex-1 items-center justify-between text-left" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                <span className={isDone(i) ? "text-ink-400 line-through" : "text-ink-100"}>{i + 1}. {s.title}</span>
                <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open === i ? "rotate-180" : ""}`} />
              </button>
            </div>
            {open === i && <div className="space-y-1.5 px-7 pb-2">{s.body}
              {!s.auto && <button type="button" className="mt-1 text-brand-400 underline" onClick={() => { if (!done[i]) toggle(i); setOpen(i + 1 < steps.length ? i + 1 : null); }}>Done — next step</button>}
            </div>}
          </li>
        ))}
      </ol>
    </div>
  );
}
