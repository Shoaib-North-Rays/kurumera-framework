"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { freshSession, startSignIn, type Session } from "@/lib/session";
import { Bolt, Download } from "@/components/Icons";
import { BUILDER_ORIGIN } from "@/lib/registry";

function CopyBox({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code">
      <div className="code__bar">
        <span>{label}</span>
        <button onClick={() => { navigator.clipboard?.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>{copied ? "copied" : "copy"}</button>
      </div>
      <pre><code>{value}</code></pre>
    </div>
  );
}

interface Purchase { theme: string; name: string; key: string; created: number }

export function Purchases() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [items, setItems] = useState<Purchase[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  /* The purchases endpoint returns { theme, name, key, created } — enough to
     issue a licence, not enough to RECOGNISE what you bought. The cover, price
     and creator come from the public registry, joined on slug. Fetched once,
     alongside the licences; a card renders without it and gains the picture
     when it lands. */
  const [meta, setMeta] = useState<Record<string, { coverImage: string; author: string; price: number; currency: string; type: string }>>({});

  useEffect(() => {
    fetch("/api/market/list")
      .then((r) => r.json())
      .then((d) => {
        const out: Record<string, { coverImage: string; author: string; price: number; currency: string; type: string }> = {};
        for (const t of (Array.isArray(d?.themes) ? d.themes : [])) {
          out[String(t.slug)] = {
            coverImage: String(t.coverImage || ""), author: String(t.author || ""),
            price: Number(t.price) || 0, currency: String(t.currency || "USD"),
            // "builder" | "code". Decides which of two completely different
            // workflows this purchase actually has.
            type: String(t.type || ""),
          };
        }
        setMeta(out);
      })
      .catch(() => { /* cards still render, just without the artwork */ });
  }, []);

  useEffect(() => { freshSession().then((s) => { setSession(s); setReady(true); }); }, []);

  const load = useCallback(async (token: string, store: string) => {
    setLoading(true); setError("");
    try {
      const r = await fetch(`/api/market/purchases?store=${encodeURIComponent(store)}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (!r.ok) { setError(d?.error || "Couldn't load your purchases."); setLoading(false); return; }
      setItems(d.purchases || []); setLoading(false);
    } catch { setError("Network error — please try again."); setLoading(false); }
  }, []);

  useEffect(() => {
    /* A TOKEN IS ENOUGH TO ASK. This used to require `session.tenant` too and
       silently fall through to setLoading(false) when it was missing — so a
       signed-in buyer with no store attached to their session was shown "No
       purchases yet under this account" without a single request being made.
       The page stated a fact about their account that it had never checked.

       Purchases are matched by ACCOUNT EMAIL, not by store (the store is only
       used to authorize the call), so a buyer who has not created a store yet
       still owns their licences and must be able to see them. If the server
       cannot authorize a storeless caller it now says so, out loud, instead of
       this page inventing an answer. */
    if (session?.token) load(session.token, session.tenant || "");
    else setLoading(false);
  }, [session, load]);

  if (!ready) return null;

  if (!session) {
    return (
      <div className="connect" style={{ textAlign: "center" }}>
        <h2>Sign in to see your purchases</h2>
        <p>Sign in with your Kurumera account to view the templates you&rsquo;ve bought and re-download your license keys anytime.</p>
        <button className="btn btn--primary btn--lg btn--block" onClick={() => startSignIn("/purchases")}><Bolt /> Sign in with Kurumera</button>
      </div>
    );
  }

  return (
    <div className="wrap" style={{ paddingTop: 24 }}>
      <h1 className="purchases__title">Your purchases</h1>
      <p className="muted">Templates bought with your account email — lost a key? It&rsquo;s always here.</p>
      {loading && <p className="muted" style={{ padding: "20px 0" }}>Loading…</p>}
      {error && <p className="err">{error}</p>}
      {!loading && !items.length && !error && (
        <p className="muted" style={{ padding: "24px 0" }}>No purchases yet under this account. <Link href="/templates/paid">Browse premium templates →</Link></p>
      )}
      {/* The store the call was authorized against, when there is one. Without
          it a buyer who sees an empty list has no way to tell "you bought
          nothing" from "we asked about the wrong account". */}
      {!loading && !error && session.tenant && (
        <p className="muted" style={{ fontSize: "var(--t-meta)" }}>Checked against store <b>{session.tenant}</b>.</p>
      )}
      <div className="purchases__list">
        {items.map((it) => {
          const m = meta[it.theme];
          return (
            <div className="pcard" key={it.key}>
              {/* The thing you bought, shown as the thing you bought. This card
                  used to open with three terminal commands — correct, and
                  useless for recognising a purchase or getting back to it. */}
              <div className="pcard__head">
                <Link href={`/templates/${it.theme}`} className="pcard__shot" aria-hidden={!m?.coverImage} tabIndex={-1}>
                  {m?.coverImage
                    ? <img src={m.coverImage} alt="" loading="lazy" />
                    : <span className="pcard__shot--none" />}
                </Link>
                <div className="pcard__meta">
                  <Link href={`/templates/${it.theme}`} className="pcard__name">{it.name}</Link>
                  {m?.author && <span className="pcard__by">by {m.author}</span>}
                  <span className="pcard__facts">
                    {it.created > 0 && <>Purchased {new Date(it.created).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</>}
                    {m && m.price > 0 && <> · {m.currency === "USD" ? "$" : ""}{m.price}</>}
                  </span>
                  <span className="pcard__acts">
                    <Link href={`/templates/${it.theme}`} className="pcard__link">View template →</Link>
                    <Link href={`/templates/${it.theme}#rv-h`} className="pcard__link">Rate it →</Link>
                  </span>
                </div>
              </div>

              <CopyBox label="license key" value={it.key} />

              {/* THE THING THEY BOUGHT, as a file.
                  `/_push/market/source` has always handed over the source for a
                  valid key alone — no store, no session — but nothing on the web
                  used it, so collecting a purchase meant installing a Node CLI
                  and signing into it first. A plain <a download> is enough: it is
                  a GET on our own origin, so the browser streams it straight to
                  disk with no fetch, no blob and no memory ceiling. */}
              {/* WHAT YOU BOUGHT DECIDES WHAT YOU NEED NEXT.
                  A builder design is pages installed into a store and edited in
                  the visual builder: there is no repository to clone and no CLI
                  in that workflow at all. This card offered every buyer the same
                  three code-theme actions — and for a builder design "Download
                  source" does not merely look wrong, it 404s, because there is
                  no source to send. The post-purchase page was fixed for exactly
                  this months ago; this page was not. */}
              {m?.type === "builder" ? (
                <>
                  <a
                    className="btn btn--primary pcard__dl"
                    href={`${BUILDER_ORIGIN}/install/${encodeURIComponent(it.theme)}?license=${encodeURIComponent(it.key)}&mode=new-theme`}
                  >
                    <Bolt /> Open in Editor
                  </a>
                  <p className="pcard__hint">
                    Installs as a new theme on your store, then opens it in the builder —
                    every section stays editable.
                  </p>
                </>
              ) : (
                <>
                  <a
                    className="btn btn--secondary pcard__dl"
                    href={`/api/market/source?theme=${encodeURIComponent(it.theme)}&license=${encodeURIComponent(it.key)}`}
                    download={`${it.theme}.tar.gz`}
                    rel="nofollow"
                  >
                    <Download /> Download source
                  </a>

                  {/* Secondary. Needed, but not what this page is for. */}
                  <details className="pcard__cli">
                    <summary>Install from the command line</summary>
                    <CopyBox label="install into a store" value={`kurumera marketplace install ${it.theme} --store <your-store> --license ${it.key}`} />
                    <CopyBox label="clone to customize" value={`kurumera marketplace clone ${it.theme} --license ${it.key}`} />
                  </details>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
