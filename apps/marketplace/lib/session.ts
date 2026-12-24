/**
 * Web SSO against Kurumera. "Sign in" redirects to kurumera.com/cli-auth with a
 * web redirect_uri; the auth page returns the session in the URL fragment, which
 * /auth/callback stores here. Same session the CLI uses — no token pasting.
 * Client-only (uses window/localStorage).
 */
export const AUTH_ORIGIN = process.env.KURUMERA_AUTH_ORIGIN || "https://kurumera.com";

const TK = "kurumera_session_token";
const RK = "kurumera_session_refresh";
const NK = "kurumera_session_tenant";
const EK = "kurumera_session_expires";
const STATE = "kurumera_oauth_state";
const NEXT = "kurumera_after_login";

/*
 * Since 24 Dec 2026 the sign-in page hands this app a scoped CLI session
 * (marketplace scopes on the person's stores; an hour-long `kcli_` token plus
 * a refresh token), never the person's dashboard session. freshSession()
 * renews it before it runs out; sign-out revokes it on Kurumera as well.
 */
export interface Session { token: string; tenant: string; }

export function getSession(): Session | null {
  try {
    const token = localStorage.getItem(TK) || "";
    return token ? { token, tenant: localStorage.getItem(NK) || "" } : null;
  } catch { return null; }
}
export function saveSession(token: string, refresh: string, tenant: string, expiresInSeconds?: number) {
  try {
    localStorage.setItem(TK, token);
    if (refresh) localStorage.setItem(RK, refresh);
    if (tenant) localStorage.setItem(NK, tenant);
    if (expiresInSeconds && expiresInSeconds > 0) localStorage.setItem(EK, String(Date.now() + expiresInSeconds * 1000));
    else localStorage.removeItem(EK);
  } catch { /* private mode */ }
}
function clearLocal() {
  try { [TK, RK, NK, EK].forEach((k) => localStorage.removeItem(k)); } catch { /* */ }
}
export function signOut() {
  let refresh = "";
  try { refresh = localStorage.getItem(RK) || localStorage.getItem(TK) || ""; } catch { /* */ }
  clearLocal();
  if (refresh.startsWith("kcl")) {
    // Revoke the CLI session server-side; the local sign-out above already happened.
    fetch("/api/auth/revoke", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: refresh }),
      keepalive: true,
    }).catch(() => { /* best effort */ });
  }
}

let renewing: Promise<Session | null> | null = null;

/**
 * The session to send with a request, renewed first if it is about to run out.
 * One renewal at a time per tab: the backend rotates the refresh token, so two
 * renewals racing would sign the person out.
 */
export async function freshSession(): Promise<Session | null> {
  const s = getSession();
  if (!s) return null;
  let refresh = "";
  let expires = 0;
  try {
    refresh = localStorage.getItem(RK) || "";
    expires = Number(localStorage.getItem(EK) || 0);
  } catch { return s; }
  // No expiry recorded: a session saved before scoped sign-in, used as is.
  if (!expires || !refresh || Date.now() < expires - 60_000) return s;
  if (!renewing) {
    renewing = (async () => {
      try {
        const r = await fetch("/api/auth/refresh", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh }),
        });
        const d = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number };
        if (r.ok && d.access_token) {
          saveSession(d.access_token, d.refresh_token || refresh, s.tenant, Number(d.expires_in) || 3600);
          return getSession();
        }
        // The refresh token was refused (revoked, expired or already used):
        // the session is over, so show the signed-out state.
        if (r.status === 400 || r.status === 401) { clearLocal(); return null; }
        return s;
      } catch {
        return s;   // network blip: try with what we have
      } finally {
        renewing = null;
      }
    })();
  }
  return renewing;
}

/** Kick off the redirect SSO. `next` = where to land after sign-in. */
export function startSignIn(next = "/creator") {
  const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
  try { sessionStorage.setItem(STATE, state); sessionStorage.setItem(NEXT, next); } catch { /* */ }
  const redirect = `${window.location.origin}/auth/callback`;
  window.location.href = `${AUTH_ORIGIN}/cli-auth?redirect_uri=${encodeURIComponent(redirect)}&state=${encodeURIComponent(state)}`;
}
export function consumeState(returned: string): boolean {
  try { const s = sessionStorage.getItem(STATE); sessionStorage.removeItem(STATE); return !!s && s === returned; } catch { return false; }
}
export function consumeNext(): string {
  try { const n = sessionStorage.getItem(NEXT) || "/creator"; sessionStorage.removeItem(NEXT); return n; } catch { return "/creator"; }
}
