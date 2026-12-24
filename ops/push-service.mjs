/**
 * Kurumera theme push/build/host service — per-store, versioned (hardening phase).
 *
 * Runs on the builder box (container kurumera-push, docker.sock mounted). Fixes the
 * single-slot correctness gap: every store gets its OWN versioned build artifacts
 * and its OWN containers, so one store's theme never affects another.
 *
 * Per store <s>:
 *   ROOT/<s>/versions/<vId>/         a built ThemeVersion (source + node_modules + .next)
 *   container kurumera-preview-<s>   serves the LATEST pushed version (store+version-scoped preview)
 *   container kurumera-store-<s>     serves the LIVE published version
 * state.json: { stores: { <s>: { build:{id,status,error}, versions:[vId…], live:vId|null, history:[vId…] } } }
 *
 * Routing:
 *   POST /_push/push       (X-Kurumera-Store: s, body=gzip)  → build version → (re)run kurumera-preview-<s>
 *   GET  /_push/status?store=s                               → that store's build status
 *   POST /_push/publish    {store}    → live = latest version, run kurumera-store-<s>
 *   POST /_push/rollback   {store, version?}  → live = previous version, or the EXACT version given
 *                                        (409 no_previous_version if no version given and none prior —
 *                                        never silently falls back to unpublish; use /_push/unpublish for that)
 *   POST /_push/unpublish  {store}    → live = null, stop kurumera-store-<s> (revert to builder)
 *   GET  /_push/versions?store=s      → every retained build for this store, newest first
 *   GET  /_push/source?store=s&version=v → download that version's original uploaded source
 *   GET  /_push/published             → { stores:[s…] } (live code-theme stores — the builder polls this)
 *   *  (anything else)                → PREVIEW proxy: ?store / kurumera_store cookie → kurumera-preview-<s>
 *
 * MVP limits (documented): light auth (Bearer presence); runs third-party build
 * output unsandboxed — fine internal, not hardened for untrusted public themes.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, existsSync, appendFileSync, copyFileSync, createReadStream, readdirSync, statSync, chmodSync } from "node:fs";
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

const PORT = Number(process.env.PORT || 9200);
// Overridable so the service can be run against a scratch directory for
// testing. Production passes nothing and gets the real path.
const ROOT = process.env.KURUMERA_PUSH_ROOT || "/home/ubuntu/theme-pushes";
const STATE = join(ROOT, "state.json");

// Control plane: mirror every state change into the Django backend (source of
// truth). Best-effort — a backend hiccup must never break a build or publish.
const CONTROL_URL = (process.env.KURUMERA_CONTROL_URL || "https://admin.kurumera.com/api/v1/themes/control").replace(/\/+$/, "");
const SERVICE_KEY = process.env.KURUMERA_SERVICE_KEY || "";
// Ownership authz lives next to the control API (…/themes/authz). The backend,
// not this service, decides whether a developer may mutate a store.
const AUTHZ_URL = CONTROL_URL.replace(/\/control$/, "/authz");
// Identity-only check, for entitlements that belong to a PERSON rather than a
// store. `/themes/authz/` deliberately answers "may this developer mutate this
// store?" and 400s without a store — correct for push/publish/install, wrong as
// the only way to learn who is calling. `/auth/me/` needs nothing but the token.
const IDENTITY_URL = CONTROL_URL.replace(/\/themes\/control$/, "/auth/me");
const MEMBERSHIPS_URL = IDENTITY_URL + "/memberships/";
// A CLI session token (`kcli_…`) is refused at /auth/me/ by design (the backend
// only accepts it on /api/v1/themes/ and /api/v1/cli/). Its own "who am I" is
// /cli/session/me/: the person's email and the stores the session may act on.
// Since 24 Dec 2026 the template marketplace and `kurumera login` in a browser
// both receive such a token instead of the person's dashboard session.
const CLI_ME_URL = CONTROL_URL.replace(/\/themes\/control$/, "/cli/session/me") + "/";
const isCliToken = (bearer) => /^Bearer kcli_/.test(bearer || "");
// This host's identity in the multi-host registry. Each host heartbeats the
// control plane and stamps the stores it runs, so the platform knows which hosts
// are alive and (later) can fail a dead host's stores over to a live one.
const HOST_NAME = process.env.KURUMERA_HOST_NAME || "host-1";
const MARKET = join(ROOT, "_market");            // shared theme registry (published built artifacts)
const MARKET_STATE = join(ROOT, "market.json");  // { themes: { <slug>: { name, description, author, latest, versions:[{version,id,published,installs}] } } }
const SHOTS = join(ROOT, "_shots");              // static theme screenshots (thumbnails), <slug>.jpg
const DESIGNS = join(ROOT, "_designs");          // builder-design packages (type=builder listings), <slug>.json
// Every successfully-built version's ORIGINAL uploaded source (no node_modules,
// no .next build output — just what the CLI pushed), retained INDEFINITELY,
// never touched by pruneVersions(). Small (source only), so keeping every
// version forever is cheap, unlike the full build-output dirs under versionDir.
// This is what `theme pull --version` serves.
const SOURCES = join(ROOT, "_sources");
// A theme's own secrets: the .env files Next.js loads, at the theme root.
// Developers put their integrations' keys there (a chat widget, an email
// service, a payment API), and a push carries them up so the build and the
// running store can use them. They belong to THAT store only, so they are
// kept apart from everything that is ever handed back out: the retained
// source (`theme pull`, the dashboard download), a marketplace listing, a
// buyer's install, a clone. Stored next to the source as `<v>.env.tar.gz` —
// not `.tgz`, so no version listing or source download can ever name it.
// `.env.example` and friends are documentation and stay with the source.
const ENV_FILES = [
  ".env", ".env.local", ".env.production", ".env.production.local",
  ".env.development", ".env.development.local", ".env.test", ".env.test.local",
];
const envBundle = (s, v) => join(SOURCES, slug(s), `${v}.env.tar.gz`);
function rootEnvFiles(dir) { return ENV_FILES.filter((f) => existsSync(join(dir, f))); }
function stripEnvFiles(dir) { for (const f of rootEnvFiles(dir)) rmSync(join(dir, f), { force: true }); }
// Background auto-save of a LOCAL, in-progress `theme dev` working directory —
// one file per store, OVERWRITTEN each checkpoint (this is "most recent
// snapshot for disaster recovery," not a version history; theme push +
// permanent source retention already own real history). Deliberately never
// touched by anything build/version/live-related: no control() call to
// Django, no docker run, no rec.versions/rec.live write, anywhere in this
// file. Pure inert storage, so it can never become a second "did this
// accidentally go live" surface.
const CHECKPOINTS = join(ROOT, "_checkpoints");
const API_URL = "https://admin.kurumera.com/api/v1";
const NET = "website-builder_web";

mkdirSync(ROOT, { recursive: true });
mkdirSync(MARKET, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
mkdirSync(DESIGNS, { recursive: true });
mkdirSync(SOURCES, { recursive: true });
mkdirSync(CHECKPOINTS, { recursive: true });

const shotPath = (theme) => join(SHOTS, `${slug(theme)}.jpg`);
const coverUrl = (theme) => existsSync(shotPath(theme)) ? `${MARKET_PUBLIC_URL}/_push/market/shot?theme=${slug(theme)}` : "";
const designPath = (theme) => join(DESIGNS, `${slug(theme)}.json`);

const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
const storeDir = (s) => join(ROOT, slug(s));
const versionDir = (s, v) => join(storeDir(s), "versions", v);
const previewName = (s) => `kurumera-preview-${slug(s)}`;
const liveName = (s) => `kurumera-store-${slug(s)}`;
// A published marketplace theme's immutable built artifact.
const marketDir = (theme, version) => join(MARKET, slug(theme), String(version).replace(/[^a-zA-Z0-9._-]/g, ""));
// A marketplace theme's own preview container (renders the theme against a demo
// store so shoppers can see it live before installing).
const marketName = (theme) => `kurumera-market-${slug(theme)}`;
const DEMO_STORE = slug(process.env.KURUMERA_DEMO_STORE || "luxe-commerece");

// Atomic JSON write: serialize to a temp file, then rename(2) over the target.
// rename is atomic on the same filesystem, so a crash or overlapping write can
// never leave a half-written (corrupt) state/market/license file — the failure
// mode that would otherwise silently turn every paid theme free or wipe licenses.
function writeJson(file, obj) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj));
  renameSync(tmp, file);
}

// Best-effort per-client rate limiting (defense-in-depth for the unauthenticated
// license-check surface). Client IP via X-Forwarded-For, which Caddy/Cloudflare set.
const _rate = new Map();
function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  return (xff ? String(xff).split(",")[0].trim() : req.socket?.remoteAddress) || "unknown";
}
function rateLimited(key, max = 40, windowMs = 60_000) {
  const now = Date.now();
  if (_rate.size > 10_000) _rate.clear();   // crude cap so the map can't grow unbounded
  let r = _rate.get(key);
  if (!r || now > r.resetAt) { r = { count: 0, resetAt: now + windowMs }; _rate.set(key, r); }
  return ++r.count > max;
}

function getState() {
  try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return { stores: {} }; }
}
function setState(st) { writeJson(STATE, st); }
function store(st, s) { return (st.stores[slug(s)] ||= { build: { status: "idle" }, versions: [], live: null, history: [] }); }

// ── Sandbox ──────────────────────────────────────────────────────────────────
// Theme code is UNTRUSTED — it runs at build time (npm install postinstall +
// next build) and at runtime (SSR on every request). Every container that runs
// theme code does so unprivileged, with all Linux capabilities dropped, no
// privilege escalation, capped memory/cpu/pids, and a read-only root fs (only the
// /app mount + a tmpfs are writable). Builds additionally run on an ISOLATED
// network with no route to internal services (backend, push-service, other
// stores) and a hard timeout, so hostile build code can't pivot or hang the box.
const SANDBOX_UID = "1000:1000";                    // node:20-alpine's `node` user
const HARDEN = ["--user", SANDBOX_UID, "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
const BUILD_NET = process.env.KURUMERA_BUILD_NET || "kurumera-build";  // isolated: internet egress, no internal lateral
const BUILD_LIMITS = ["--memory", "2g", "--memory-swap", "2g", "--cpus", "2", "--pids-limit", "1024"];
const RUN_LIMITS = ["--memory", "1g", "--memory-swap", "1g", "--cpus", "1", "--pids-limit", "256"];
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;

// ── Next.js security floor (SEV-55) ──────────────────────────────────────────
// The lowest Next.js release, per major line, with no known unauthenticated
// remote-code-execution advisory (image optimisation with SVG or AVIF, next/og,
// `use cache`). A build installs what the theme's lockfile names, and a theme
// locks whatever was newest the day it was made, so stores went on serving
// holed releases long after the fix shipped. Every build now raises `next` to
// its line's floor before `next build` (nextFloorStep, below). A line with no
// entry (14 and older got no fix) builds as it always did, and the build log
// says so. Raise it without a code change: KURUMERA_NEXT_FLOORS="15=15.5.29,16=16.4.6".
const NEXT_FLOORS = parseNextFloors(process.env.KURUMERA_NEXT_FLOORS || "15=15.5.29,16=16.4.6");
// sharp, the library Next.js decodes and resizes images with, had high
// advisories in the libvips, libheif and librsvg it bundles up to 0.35.5-rc.1.
// Every theme accepts images from any https host (remotePatterns "**"), so
// anyone can hand a store's optimiser an image to decode. On a line with a
// Next.js floor, sharp is raised too, within the range that Next.js accepts
// (both floors accept ^0.35.5): `npm update sharp`, no new dependency.
const SHARP_FLOOR = /^\d+\.\d+\.\d+$/.test(process.env.KURUMERA_SHARP_FLOOR || "") ? process.env.KURUMERA_SHARP_FLOOR : "0.35.5";

function parseNextFloors(text) {
  const floors = {};
  for (const part of String(text).split(",")) {
    const m = part.trim().match(/^(\d+)=(\d+\.\d+\.\d+)$/);
    if (m && m[2].split(".")[0] === m[1]) floors[m[1]] = m[2];
  }
  return floors;
}

/** Whether release `v` comes before `floor` (major.minor.patch; a prerelease
 *  of the floor itself, 15.5.29-canary.1, comes before it). */
function releaseBelow(v, floor) {
  const a = String(v).split("-")[0].split(".").map(Number), b = String(floor).split(".").map(Number);
  let c = 0;
  for (let i = 0; i < 3 && !c; i++) c = (a[i] || 0) - (b[i] || 0);
  return c < 0 || (c === 0 && String(v).includes("-"));
}

/** The release `version` must be raised to, or "" when it is at or above its
 *  line's floor or its line has none. */
function nextFloorFor(version, floors = NEXT_FLOORS) {
  const v = String(version || "");
  const floor = floors[v.split(".")[0]];
  return floor && releaseBelow(v, floor) ? floor : "";
}

/** A package's release installed in a built theme folder, or "" when unknown. */
function pkgVersionIn(dir, name) {
  try { return String(JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8")).version || ""); }
  catch { return ""; }
}
const nextVersionIn = (dir) => pkgVersionIn(dir, "next");

/** What keeps the build in `dir` below the security floor, e.g.
 *  ["next 15.5.24 < 15.5.29", "sharp 0.34.5 < 0.35.5"]; [] when nothing does
 *  or its Next.js line has no floor. */
function floorGaps(dir) {
  const next = nextVersionIn(dir), sharp = pkgVersionIn(dir, "sharp");
  const gaps = [];
  const nf = nextFloorFor(next);
  if (nf) gaps.push(`next ${next} < ${nf}`);
  if (NEXT_FLOORS[next.split(".")[0]] && sharp && releaseBelow(sharp, SHARP_FLOOR)) gaps.push(`sharp ${sharp} < ${SHARP_FLOOR}`);
  return gaps;
}

// Runs INSIDE the build container, as `node -e`, after the install and before
// `next build`. It is handed over as source text, so it uses nothing from this
// file (`below` repeats releaseBelow), and it holds no single quote, because
// it sits inside sh -c with single quotes. It fails the build when the
// Next.js upgrade does not take: a theme must not go out below that floor
// silently. sharp is a soft floor: if Next.js does not accept it, the build
// log says so and the build goes on.
function nextFloorStep(floors, sharpFloor) {
  const fs = require("fs");
  const run = (cmd) => require("child_process").execSync(cmd, { stdio: "inherit" });
  const version = (pkg) => {
    try { return String(JSON.parse(fs.readFileSync("node_modules/" + pkg + "/package.json", "utf8")).version || ""); }
    catch (e) { return ""; }
  };
  const below = (v, floor) => {
    const a = v.split("-")[0].split(".").map(Number), b = floor.split(".").map(Number);
    let c = 0;
    for (let i = 0; i < 3 && !c; i++) c = (a[i] || 0) - (b[i] || 0);
    return c < 0 || (c === 0 && v.indexOf("-") >= 0);
  };
  const v = version("next");
  if (!v) { console.log("[kurumera] next is not installed; no security floor to check"); return; }
  const floor = floors[v.split(".")[0]];
  if (!floor) { console.log("[kurumera] next " + v + ": no patched release is known on this line; building as is"); return; }
  if (below(v, floor)) {
    console.log("[kurumera] next " + v + " is below the security floor " + floor + "; installing next@" + floor);
    run("npm install --no-audit --no-fund next@" + floor);
    const now = version("next");
    if (now !== floor) { console.error("[kurumera] next is " + (now || "missing") + " after the upgrade, not " + floor); process.exit(1); }
    console.log("[kurumera] next " + now + " (raised from " + v + ")");
  } else {
    console.log("[kurumera] next " + v + " (security floor " + floor + ")");
  }
  const s = version("sharp");
  if (!s || !below(s, sharpFloor)) { if (s) console.log("[kurumera] sharp " + s); return; }
  console.log("[kurumera] sharp " + s + " is below " + sharpFloor + "; updating it within the range next accepts");
  run("npm update --no-audit --no-fund sharp");
  const s2 = version("sharp");
  if (!s2 || below(s2, sharpFloor)) console.log("[kurumera] WARNING sharp is " + (s2 || "missing") + ", not " + sharpFloor + " or later: next " + version("next") + " does not accept it; building as is");
  else console.log("[kurumera] sharp " + s2 + " (raised from " + s + ")");
}
const NEXT_FLOOR_JS = `(${nextFloorStep.toString()})(${JSON.stringify(NEXT_FLOORS)}, ${JSON.stringify(SHARP_FLOOR)})`;
if (NEXT_FLOOR_JS.includes("'")) throw new Error("nextFloorStep must not contain a single quote (it runs inside sh -c '...')");

function sh(cmd, args, opts = {}) {
  const { timeoutMs = 0, killContainer = "" } = opts;
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", timer = null;
    if (timeoutMs > 0) timer = setTimeout(() => {
      out += `\n[killed: exceeded ${Math.round(timeoutMs / 1000)}s timeout]`;
      if (killContainer) spawn("docker", ["rm", "-f", killContainer]);   // stop the runaway build
      p.kill("SIGKILL");
    }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code, out }); });
    p.on("error", (e) => { if (timer) clearTimeout(timer); resolve({ code: 1, out: String(e) }); });
  });
}
function runContainer(name, dir, extraEnv = []) {
  return sh("docker", [
    "run", "-d", "--name", name, "--restart", "unless-stopped", "--network", NET,
    ...HARDEN, ...RUN_LIMITS,
    "--read-only", "--tmpfs", "/tmp:size=256m",
    "-v", `${dir}:/app`, "-w", "/app", "-e", "HOME=/app",
    "-e", `KURUMERA_API_URL=${API_URL}`, "-e", "KURUMERA_ROOT_DOMAIN=kurumera.com",
    ...extraEnv,
    "node:20-alpine", "sh", "-c", "node_modules/.bin/next start -p 3000",
  ]);
}

// Read theme identity (name/version) from the extracted source's theme.config,
// so the DB records the real theme@semver — not the internal build id.
function readManifest(dir) {
  const f = ["theme.config.ts", "theme.config.js"].map((n) => join(dir, n)).find((p) => existsSync(p));
  if (!f) return {};
  let src = "";
  try { src = readFileSync(f, "utf8"); } catch { return {}; }
  const pick = (k) => { const m = src.match(new RegExp(`\\b${k}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`)); return m ? m[1] : ""; };
  return { name: pick("name"), version: pick("version"), description: pick("description") };
}

// Marketplace listing metadata from an artifact's theme.config (typed
// `marketplace: {…}` block, or comment lines the regex still reads).
function readMarketMeta(dir) {
  const f = ["theme.config.ts", "theme.config.js"].map((n) => join(dir, n)).find((p) => existsSync(p));
  if (!f) return {};
  let src = ""; try { src = readFileSync(f, "utf8"); } catch { return {}; }
  const str = (k) => { const m = src.match(new RegExp(`\\b${k}\\s*:\\s*["'\`]([^"'\`]+)`)); return m ? m[1] : undefined; };
  const num = (k) => { const m = src.match(new RegExp(`\\b${k}\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)`)); return m ? Number(m[1]) : undefined; };
  const arr = (k) => { const m = src.match(new RegExp(`\\b${k}\\s*:\\s*\\[([^\\]]*)\\]`)); return m ? m[1].split(",").map((x) => x.replace(/["'\`\s]/g, "")).filter(Boolean) : undefined; };
  return {
    description: str("description"), author: str("author"),
    price: num("price"), currency: str("currency"),
    category: str("category"), demoStore: str("demoStore"), tags: arr("tags"),
  };
}

// ── Purchases / licenses ─────────────────────────────────────────────────────
// A paid theme needs a license key (issued after a completed Stripe payment) to
// install or clone. Free themes (no price) are unrestricted.
const LICENSE_STATE = join(ROOT, "licenses.json");
// Stripe secret: env var, else a root-only file on the data mount (so the key
// isn't baked into the container run command — a plain restart activates it).
const STRIPE_SECRET = process.env.KURUMERA_STRIPE_SECRET || (() => {
  try { return readFileSync(join(ROOT, ".stripe-secret"), "utf8").trim(); } catch { return ""; }
})();
const MARKET_PUBLIC_URL = (process.env.KURUMERA_MARKET_URL || "https://themekit.kurumera.com").replace(/\/+$/, "");
// The public marketplace web app — Stripe success/cancel land here (branded), and
// the app renders the license from /market/license?session_id=.
const MARKET_APP_URL = (process.env.KURUMERA_MARKET_APP_URL || "https://marketplace.kurumera.com").replace(/\/+$/, "");
// Auto cover-thumbnail capture (a throwaway Playwright container renders the
// listing's live preview → _shots/<slug>.jpg). Same image the manual capture
// script documents. All host paths so `docker run -v` (host daemon) resolves them.
const PLAYWRIGHT_IMAGE = process.env.PLAYWRIGHT_IMAGE || "mcr.microsoft.com/playwright:v1.49.0-jammy";
const CAPTURE_SCRIPT_HOST = process.env.KURUMERA_CAPTURE_SCRIPT || "/home/ubuntu/kurumera-framework/ops/capture-screenshots.mjs";
// The playwright IMAGE ships only browsers, not the npm package — mount a host
// node_modules with playwright@<image ver> installed (see ops setup) as a sibling
// of the script so `import "playwright"` resolves.
const CAPTURE_NODE_MODULES = process.env.KURUMERA_CAPTURE_NODE_MODULES || "/home/ubuntu/pw-capture/node_modules";
const BUILDER_ORIGIN = (process.env.KURUMERA_BUILDER_URL || "https://builder.kurumera.com").replace(/\/+$/, "");
// Stripe webhook signing secret (whsec_…). When set, /market/webhook becomes the
// source of truth for issuance (survives a closed tab) + refund/dispute revocation.
// Absent ⇒ the webhook endpoint is disabled (returns 400), so it's safe to ship inert.
const STRIPE_WEBHOOK_SECRET = process.env.KURUMERA_STRIPE_WEBHOOK_SECRET || (() => {
  try { return readFileSync(join(ROOT, ".stripe-webhook-secret"), "utf8").trim(); } catch { return ""; }
})();
// Fail SAFE: a corrupt/unreadable licenses.json must not silently erase every
// buyer's entitlement, so fall back to the last good copy when the file exists.
let _licenseCache = null;
function getLicenses() {
  try { _licenseCache = JSON.parse(readFileSync(LICENSE_STATE, "utf8")); return _licenseCache; }
  catch (e) {
    if (existsSync(LICENSE_STATE) && _licenseCache) { console.error(`licenses.json unreadable, using cache: ${e?.message}`); return _licenseCache; }
    return { keys: {} };
  }
}
function setLicenses(l) { _licenseCache = l; writeJson(LICENSE_STATE, l); }
function themePrice(theme) { const e = getMarket().themes[slug(theme)]; return e && Number(e.price) > 0 ? { price: Number(e.price), currency: e.currency || "USD" } : null; }

// ── Creator payouts (Stripe Connect Express) ─────────────────────────────────
// A creator (verified by email via store authz) onboards a Stripe Express account;
// design sales then pay them via destination charges, minus the platform fee. The
// email→account map lives here (keyed by the creator's verified email).
const CONNECT_STATE = join(ROOT, "connect.json");
const PLATFORM_FEE_PCT = Math.min(90, Math.max(0, Number(process.env.KURUMERA_PLATFORM_FEE_PCT || 20)));
// Platform admins (see marketplace-wide analytics). Comma-separated emails; defaults
// to the platform owner. Override with KURUMERA_ADMIN_EMAILS.
const ADMIN_EMAILS = new Set(
  String(process.env.KURUMERA_ADMIN_EMAILS || "sajid@northrays.com")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
);
const isAdmin = (email) => ADMIN_EMAILS.has(String(email || "").toLowerCase());
let _connectCache = null;
function getConnect() {
  try { _connectCache = JSON.parse(readFileSync(CONNECT_STATE, "utf8")); return _connectCache; }
  catch (e) {
    if (existsSync(CONNECT_STATE) && _connectCache) { console.error(`connect.json unreadable, using cache: ${e?.message}`); return _connectCache; }
    return { accounts: {} };
  }
}
function setConnect(c) { _connectCache = c; writeJson(CONNECT_STATE, c); }

// Which design version each store has installed — powers "update available" when a
// creator publishes a newer version. { [store]: { [theme]: { version, at } } }.
const INSTALLED_STATE = join(ROOT, "installs.json");
let _installedCache = null;
function getInstalled() {
  try { _installedCache = JSON.parse(readFileSync(INSTALLED_STATE, "utf8")); return _installedCache; }
  catch (e) {
    if (existsSync(INSTALLED_STATE) && _installedCache) { console.error(`installs.json unreadable, using cache: ${e?.message}`); return _installedCache; }
    return {};
  }
}
function setInstalled(x) { _installedCache = x; writeJson(INSTALLED_STATE, x); }

// ── Ratings & reviews ────────────────────────────────────────────────────────
// VERIFIED ONLY. A review requires proof the reviewer actually got the theme:
// a valid, unrevoked license key for it (paid), or a store that has it recorded
// in installs.json (free or paid). Nothing else can post.
//
// That constraint is the entire value of the feature. An open review box on a
// marketplace collects competitor noise and seller self-promotion, and everyone
// reading it knows that — which is why "verified purchase" is the only badge
// shoppers actually weigh. It also means the counts here will be small and
// slow: there are 8 listings and 4 installs in total today. Small and true
// beats large and invented; the numbers grow as the marketplace does.
//
// { [themeSlug]: { [reviewerId]: { rating, title, body, at, verified } } }
// One review per reviewer per theme — re-posting EDITS rather than stacking, so
// nobody can inflate a listing by submitting repeatedly.
const REVIEWS_STATE = join(ROOT, "reviews.json");
let _reviewsCache = null;
function getReviews() {
  try { _reviewsCache = JSON.parse(readFileSync(REVIEWS_STATE, "utf8")); return _reviewsCache; }
  catch (e) {
    // Fail SAFE, exactly like licenses/installs: a corrupt file must not read as
    // "no reviews" and silently erase every rating on the marketplace.
    if (existsSync(REVIEWS_STATE) && _reviewsCache) { console.error(`reviews.json unreadable, using cache: ${e?.message}`); return _reviewsCache; }
    return {};
  }
}
function setReviews(x) { _reviewsCache = x; writeJson(REVIEWS_STATE, x); }

// A license key must never be stored outside licenses.json — it is the thing
// that unlocks a paid theme. The reviewer id is an HMAC of it, so one key maps
// to one stable review slot and the key itself is not recoverable from here.
// Persisted on first use next to the other state, like .stripe-secret. Not an
// env var: a redeploy that forgot to set it would silently re-key every existing
// reviewer and let one license post a second review.
const REVIEW_SECRET = (() => {
  const f = join(ROOT, ".review-secret");
  try { const v = readFileSync(f, "utf8").trim(); if (v) return v; } catch { /* first run */ }
  const v = randomBytes(32).toString("hex");
  try { writeFileSync(f, v, { mode: 0o600 }); } catch (e) { console.error(`review secret not persisted: ${e?.message}`); }
  return v;
})();

function reviewerIdFromLicense(key) {
  return "lic:" + createHmac("sha256", REVIEW_SECRET).update(String(key).trim()).digest("hex").slice(0, 24);
}
const reviewerIdFromStore = (store) => "store:" + slug(store);

/** Aggregate for one theme: count, mean to 1dp, and the 1–5 histogram. */
function ratingFor(themeSlug) {
  const byId = getReviews()[slug(themeSlug)] || {};
  const list = Object.values(byId).filter((r) => Number(r.rating) >= 1 && Number(r.rating) <= 5);
  if (!list.length) return { count: 0, average: 0, distribution: [0, 0, 0, 0, 0] };
  const distribution = [0, 0, 0, 0, 0];
  let sum = 0;
  for (const r of list) { const n = Math.round(Number(r.rating)); distribution[n - 1]++; sum += n; }
  return { count: list.length, average: Math.round((sum / list.length) * 10) / 10, distribution };
}

/** Marketplace-wide totals. Used by the home page; both are counts of real rows. */
function ratingTotals() {
  const all = getReviews();
  let count = 0, sum = 0;
  for (const byId of Object.values(all)) {
    for (const r of Object.values(byId)) {
      const n = Math.round(Number(r.rating));
      if (n >= 1 && n <= 5) { count++; sum += n; }
    }
  }
  return { count, average: count ? Math.round((sum / count) * 10) / 10 : 0 };
}

/**
 * May this caller review this theme, and as whom?
 * Returns a reviewer id, or null. Order matters: a license is the stronger
 * claim (it cost money), so it wins when both are present.
 */
function reviewerFor(themeSlug, license, store) {
  const t = slug(themeSlug);
  if (license && licenseValid(license, t)) return reviewerIdFromLicense(license);
  if (store) {
    const installed = getInstalled()[slug(store)] || {};
    if (installed[t]) return reviewerIdFromStore(store);
  }
  return null;
}

const REVIEW_MAX_TITLE = 80;
const REVIEW_MAX_BODY = 1200;
// Strip anything that could execute or embed if a body is ever rendered as HTML
// somewhere downstream. The marketplace renders it as text, but this file is
// read by other surfaces and the value outlives whatever renders it today.
const cleanText = (v, max) => String(v == null ? "" : v).replace(/[ -]/g, " ").replace(/[<>]/g, "").trim().slice(0, max);

// ── Views ────────────────────────────────────────────────────────────────────
// A count of people who opened a listing. Unlike ratings this needs no
// entitlement — looking is not owning — so it is the one social signal that
// accumulates from day one, which is exactly why it is worth having.
//
// DEDUPED, or it is not a view count, it is a refresh count. One view per
// (theme, client) per VIEW_WINDOW; the client is a salted hash of IP + UA, so
// nothing identifying is stored and the same visitor reloading ten times
// registers once. { [theme]: { total, seen: { [hash]: lastMs } } }
const VIEWS_STATE = join(ROOT, "views.json");
const VIEW_WINDOW = 6 * 60 * 60 * 1000;   // 6h
let _viewsCache = null;
function getViews() {
  try { _viewsCache = JSON.parse(readFileSync(VIEWS_STATE, "utf8")); return _viewsCache; }
  catch (e) {
    if (existsSync(VIEWS_STATE) && _viewsCache) { console.error(`views.json unreadable, using cache: ${e?.message}`); return _viewsCache; }
    return {};
  }
}
function setViews(x) { _viewsCache = x; writeJson(VIEWS_STATE, x); }
const viewsFor = (t) => Number(getViews()[slug(t)]?.total) || 0;

/** Records a view if this client has not been counted for this theme recently.
 *  Returns the new total either way. */
function recordView(themeSlug, req) {
  const t = slug(themeSlug);
  const all = getViews();
  const entry = all[t] || (all[t] = { total: 0, seen: {} });
  const who = createHmac("sha256", REVIEW_SECRET)
    .update(`${clientIp(req)}|${req.headers["user-agent"] || ""}`)
    .digest("hex").slice(0, 16);
  const now = Date.now();
  if (entry.seen[who] && now - entry.seen[who] < VIEW_WINDOW) return entry.total;
  entry.seen[who] = now;
  // Prune anything outside the window so `seen` cannot grow without bound.
  for (const [k, ts] of Object.entries(entry.seen)) if (now - ts > VIEW_WINDOW) delete entry.seen[k];
  entry.total = (entry.total || 0) + 1;
  setViews(all);
  return entry.total;
}

// ── Creator payouts (manual: bank / crypto, admin-settled) ───────────────────
// Stripe Connect isn't available in every region and can't do crypto, so creators
// register a bank or crypto payout method and the platform settles out-of-band and
// records it. Keyed by the creator's STORE slug (works for code + builder listings).
const PAYOUTS_STATE = join(ROOT, "payouts.json");
let _payoutsCache = null;
function getPayouts() {
  try { _payoutsCache = JSON.parse(readFileSync(PAYOUTS_STATE, "utf8")); return _payoutsCache; }
  catch (e) {
    if (existsSync(PAYOUTS_STATE) && _payoutsCache) { console.error(`payouts.json unreadable, using cache: ${e?.message}`); return _payoutsCache; }
    return { methods: {}, paid: {}, requests: {} };
  }
}
function setPayouts(x) { _payoutsCache = x; writeJson(PAYOUTS_STATE, x); }

// Net (after the platform fee) a store has earned from PAID listing sales, by currency.
function netEarnedByStore(store) {
  const m = getMarket();
  const licenses = Object.values(getLicenses().keys).filter((l) => !l.revoked);
  const keep = 1 - PLATFORM_FEE_PCT / 100;
  const round2 = (n) => Math.round(n * 100) / 100;
  const totals = {};
  for (const [sl, e] of Object.entries(m.themes)) {
    if (slug(e.sourceStore || "") !== store) continue;
    const price = Number(e.price) > 0 ? Number(e.price) : 0;
    if (price <= 0) continue;
    const sales = licenses.filter((l) => l.theme === sl).length;
    if (!sales) continue;
    const currency = e.currency || "USD";
    const t = (totals[currency] ||= { currency, gross: 0, net: 0, sales: 0 });
    t.gross = round2(t.gross + price * sales);
    t.net = round2(t.net + price * sales * keep);
    t.sales += sales;
  }
  return totals; // { USD: {currency, gross, net, sales}, … }
}

// What a store is OWED right now, by currency = net earned − already paid.

/**
 * Payout requests.
 *
 * Until now a creator could add a bank account and then only wait: there was no
 * way to say "please send it", and no record that they had asked. The operator
 * had to remember to look at a page in another console. This is the missing
 * half — the creator's side of a conversation that was previously one-way.
 *
 * Deliberately NOT a new ledger. A request is an intent to be paid; `paid[]`
 * remains the only record of money actually moving, so a request can never
 * change what is owed. Marking a payment closes whatever request it satisfies,
 * and if none exists the payment still stands on its own — an operator paying
 * someone who never asked must not be blocked by bookkeeping.
 */
function payoutRequests(store) {
  return (getPayouts().requests || {})[slug(store)] || [];
}

function pendingRequest(store, currency) {
  return payoutRequests(store).find(
    (r) => r.status === "pending" && String(r.currency).toUpperCase() === String(currency).toUpperCase(),
  ) || null;
}

/** Close any pending request a payment satisfies. Never throws: see above. */
function settleRequests(x, store, currency, amount, by) {
  const list = (x.requests && x.requests[store]) || [];
  let left = Number(amount) || 0;
  for (const r of list) {
    if (r.status !== "pending") continue;
    if (String(r.currency).toUpperCase() !== String(currency).toUpperCase()) continue;
    if (left + 0.005 < Number(r.amount || 0)) continue;   // a partial payment leaves it open
    r.status = "paid";
    r.resolvedAt = Date.now();
    r.resolvedBy = by || "";
    left -= Number(r.amount || 0);
  }
}

function owedByStore(store) {
  const earned = netEarnedByStore(store);
  const paidByCur = {};
  for (const p of getPayouts().paid[store] || []) paidByCur[p.currency] = (paidByCur[p.currency] || 0) + Number(p.amount || 0);
  const out = [];
  for (const cur of new Set([...Object.keys(earned), ...Object.keys(paidByCur)])) {
    const net = earned[cur] ? earned[cur].net : 0;
    const paid = Math.round((paidByCur[cur] || 0) * 100) / 100;
    out.push({ currency: cur, net, paid, owed: Math.round((net - paid) * 100) / 100 });
  }
  return out;
}

function issueLicense(theme, email, session, pi) {
  const l = getLicenses();
  // Cryptographically-random, non-guessable suffix (was Math.random — a weak PRNG
  // whose output is recoverable and enumerable via the /owns oracle).
  const rand = randomBytes(16).toString("base64url").replace(/[-_]/g, "").toUpperCase().slice(0, 14);
  const key = `KURU-${slug(theme).toUpperCase().replace(/-/g, "").slice(0, 6)}-${rand}`;
  // `pi` (Stripe payment_intent) lets a later refund/dispute webhook find + revoke.
  l.keys[key] = { theme: slug(theme), email: email || "", session: session || "", pi: pi || "", created: Date.now() };
  setLicenses(l);
  return key;
}
function licenseValid(key, theme) {
  if (!key) return false;
  const rec = getLicenses().keys[String(key).trim()];
  return !!rec && rec.theme === slug(theme) && !rec.revoked;
}
// Append-only audit of every source (clone) pull — who (license), what, when —
// plus a per-license counter. Accountability without blocking customization.
function logSourcePull(theme, version, license, ip) {
  try {
    appendFileSync(join(ROOT, "source-pulls.jsonl"), JSON.stringify({ t: Date.now(), theme, version, license: license || null, ip }) + "\n");
    if (license) {
      const l = getLicenses();
      const rec = l.keys[String(license).trim()];
      if (rec) { rec.pulls = (rec.pulls || 0) + 1; rec.lastPull = Date.now(); setLicenses(l); }
    }
  } catch (e) { console.error(`source-pull log failed: ${e?.message}`); }
}
/** Revoke every license matching a predicate (e.g. by Stripe session or payment_intent). */
function revokeLicenses(match, reason) {
  const l = getLicenses();
  let n = 0;
  for (const r of Object.values(l.keys)) {
    if (!r.revoked && match(r)) { r.revoked = Date.now(); r.revokedReason = reason || "revoked"; n++; }
  }
  if (n) setLicenses(l);
  return n;
}
/** Idempotent issuance for a paid Stripe session — reuse an existing key if any. */
function licenseForSession(theme, email, session, pi) {
  const prior = Object.entries(getLicenses().keys).find(([, r]) => r.session === session);
  return prior ? prior[0] : issueLicense(theme, email, session, pi);
}
/** Free themes are always owned; paid themes need a valid license. */
function ownsTheme(theme, license) { return !themePrice(theme) || licenseValid(license, theme); }

/**
 * Does this email already hold a live licence for this theme?
 *
 * THE GUARD THAT WAS NOT THERE. createCheckout never consulted licenses.json,
 * so nothing stopped the same person buying the same template twice — and five
 * duplicate charges are on record because of it: apotheca three times and twice
 * for two different buyers, eventco three times.
 *
 * The marketplace now hides the Buy button for a template you own, but that is
 * a courtesy in a browser: the checkout endpoint is reachable directly, and the
 * client cannot check at all when the buyer is signed out. This is the check
 * that actually holds.
 *
 * Revoked licences do NOT count. A refunded buyer must be able to buy again —
 * blocking them would turn a refund into a permanent ban from the product.
 */
function emailOwnsTheme(theme, email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;                       // no email ⇒ nothing to match on
  const t = slug(theme);
  const hit = Object.entries(getLicenses().keys)
    .find(([, r]) => r.theme === t && !r.revoked && String(r.email || "").trim().toLowerCase() === e);
  return hit ? { key: hit[0], created: hit[1].created } : null;
}

// A paid license installs into up to LICENSE_SEATS distinct stores; re-installing
// into an already-seated store is always free. Prevents one key from being shared
// to unlimited stores while staying generous for real multi-store use.
const LICENSE_SEATS = Number(process.env.KURUMERA_LICENSE_SEATS || 5);
function consumeSeat(key, store) {
  const l = getLicenses();
  const rec = l.keys[String(key || "").trim()];
  if (!rec) return null;                        // free/invalid handled by ownsTheme
  rec.stores = rec.stores || [];
  if (rec.stores.includes(store)) return null;  // already seated → free re-install
  if (rec.stores.length >= LICENSE_SEATS) {
    return `this license has reached its ${LICENSE_SEATS}-store limit (already on: ${rec.stores.join(", ")}) — contact support to add seats`;
  }
  rec.stores.push(store);
  setLicenses(l);
  return null;
}

// ── Stripe (platform account — collects theme purchases) ─────────────────────
// Minimal REST calls (form-encoded), no SDK. Activated by KURUMERA_STRIPE_SECRET
// (sk_test_… works with Stripe test cards). Absent ⇒ purchasing is disabled.

// Currencies a creator may price in — validated so a bogus code can't be saved
// and then silently break every buyer's checkout later.
const CURRENCIES = new Set(["USD", "EUR", "GBP", "PKR", "INR", "AED", "SAR", "AUD", "CAD", "SGD", "JPY", "KRW"]);
// Stripe zero-decimal currencies take the amount as-is (no ×100). Charging JPY 100
// as 10000 would be a 100× overcharge.
const STRIPE_ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "BIF", "DJF", "GNF", "KMF", "MGA", "PYG", "RWF", "UGX", "VUV", "XAF", "XOF", "XPF"]);
function stripeAmount(price, currency) {
  return STRIPE_ZERO_DECIMAL.has(String(currency).toUpperCase()) ? Math.round(price) : Math.round(price * 100);
}

function stripeForm(obj, prefix = "") {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v && typeof v === "object") parts.push(stripeForm(v, key));
    else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return parts.join("&");
}
async function stripe(path, method, body) {
  const r = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_SECRET}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: body ? stripeForm(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error?.message || `stripe ${r.status}`);
  return d;
}
// Verify a Stripe webhook signature (t=…,v1=… → HMAC-SHA256 of `${t}.${rawBody}`).
function verifyStripeSig(rawBody, sigHeader) {
  if (!STRIPE_WEBHOOK_SECRET || !sigHeader) return false;
  const parts = Object.fromEntries(String(sigHeader).split(",").map((kv) => { const i = kv.indexOf("="); return [kv.slice(0, i), kv.slice(i + 1)]; }));
  if (!parts.t || !parts.v1) return false;
  const expected = createHmac("sha256", STRIPE_WEBHOOK_SECRET).update(`${parts.t}.${rawBody}`).digest("hex");
  try {
    const a = Buffer.from(parts.v1), b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}
async function createCheckout(theme, email) {
  const p = themePrice(theme);
  if (!p) return { ok: false, error: "this theme is free — no purchase needed" };
  if (!STRIPE_SECRET) return { ok: false, error: "purchasing isn't enabled yet (the platform owner must connect Stripe)" };
  // Refuse to charge twice. Returns the key they already hold so the caller can
  // send them to it rather than leaving them stuck on a refusal they cannot act
  // on. Only possible when we have an email up front — the builder path lets
  // Stripe collect it, so that one is still guarded client-side only.
  const already = emailOwnsTheme(theme, email);
  if (already) {
    return {
      ok: false,
      owned: true,
      license: already.key,
      error: "You already own this template — it's in Your purchases, and your licence key is there too.",
    };
  }
  const e = getMarket().themes[slug(theme)];
  const session = await stripe("/checkout/sessions", "POST", {
    mode: "payment",
    success_url: `${MARKET_APP_URL}/purchase/complete?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${MARKET_APP_URL}/purchase/cancel?theme=${encodeURIComponent(slug(theme))}`,
    "line_items[0][quantity]": 1,
    "line_items[0][price_data][currency]": (p.currency || "USD").toLowerCase(),
    "line_items[0][price_data][unit_amount]": stripeAmount(p.price, p.currency || "USD"),
    "line_items[0][price_data][product_data][name]": `${e.name || theme} theme`,
    "metadata[theme]": slug(theme),
    // The licence key is derived from this, so put it where a dispute can find
    // it: Stripe's own record, not just ours.
    "payment_intent_data[metadata][theme]": slug(theme),
    ...destinationParams(theme, p),
    ...(email ? { customer_email: email } : {}),
    // RECEIPTS. Nothing in this service sends email — no SMTP, no provider, not
    // a single mail dependency — while the buy modal said "enter your email for
    // the receipt" and the privacy policy said receipts were emailed. Both were
    // untrue. Stripe will send its own receipt for a completed payment if it is
    // told where, so this makes the existing promise true rather than adding a
    // mail stack days before launch. Only set when we actually have an address:
    // on the builder path Stripe collects it itself and fills this in.
    ...(email ? { "payment_intent_data[receipt_email]": email } : {}),
  });
  return { ok: true, url: session.url, id: session.id };
}

// ── Connect helpers ──────────────────────────────────────────────────────────
// Get-or-create the creator's Stripe Express account (keyed by their verified email).
async function ensureConnectAccount(email) {
  const c = getConnect();
  const rec = c.accounts[email];
  if (rec && rec.account) return rec.account;
  const acct = await stripe("/accounts", "POST", {
    type: "express",
    email,
    capabilities: { transfers: { requested: true } },
    metadata: { kurumera_creator: email },
  });
  c.accounts[email] = { account: acct.id, created: Date.now(), charges_enabled: false, payouts_enabled: false, details_submitted: false };
  setConnect(c);
  return acct.id;
}
// Refresh a creator's onboarding status from Stripe (cached on the record).
async function refreshConnectStatus(email) {
  const c = getConnect();
  const rec = c.accounts[email];
  if (!rec || !rec.account) return { connected: false, account: null, charges_enabled: false, payouts_enabled: false, details_submitted: false };
  try {
    const a = await stripe(`/accounts/${rec.account}`, "GET");
    rec.charges_enabled = !!a.charges_enabled;
    rec.payouts_enabled = !!a.payouts_enabled;
    rec.details_submitted = !!a.details_submitted;
    setConnect(c);
  } catch { /* keep the cached values on a transient Stripe error */ }
  return { connected: true, account: rec.account, charges_enabled: rec.charges_enabled, payouts_enabled: rec.payouts_enabled, details_submitted: rec.details_submitted };
}
// The connected account eligible to receive a listing's payout (creator onboarded + charges enabled).
function payoutAccountFor(theme) {
  const e = getMarket().themes[slug(theme)];
  const email = e && e.creatorEmail ? String(e.creatorEmail).toLowerCase() : "";
  if (!email) return null;
  const rec = getConnect().accounts[email];
  return rec && rec.account && rec.charges_enabled ? rec.account : null;
}
// Checkout params that route the creator's share to their account (minus the fee).
// Returns {} when there's no eligible creator account → charge stays platform-only.
function destinationParams(theme, p) {
  const dest = payoutAccountFor(theme);
  if (!dest) return {};
  const total = stripeAmount(p.price, p.currency || "USD");
  const fee = Math.min(total, Math.round((total * PLATFORM_FEE_PCT) / 100));
  return {
    "payment_intent_data[transfer_data][destination]": dest,
    "payment_intent_data[application_fee_amount]": fee,
    "metadata[creator_account]": dest,
  };
}
// Only allow onboarding return/refresh URLs back to our own domains (no open redirect).
function safeReturnUrl(url) {
  try {
    const u2 = new URL(String(url || ""));
    if (u2.protocol === "https:" && /(^|\.)kurumera\.com$/.test(u2.hostname)) return `${u2.origin}${u2.pathname}`;
  } catch { /* fall through */ }
  return `${MARKET_APP_URL}/creator/payouts`;
}
function licenseHtml(theme, key) {
  return `<!doctype html><meta charset=utf-8><title>Purchase complete</title>`
    + `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;color:#16211E">`
    + `<h1 style="font-size:1.5rem">✓ You now own “${theme}”</h1>`
    + `<p style="color:#586964">Keep this license key — you'll need it to install or clone the theme.</p>`
    + `<pre style="background:#0E1512;color:#37D3BE;padding:14px 16px;border-radius:8px;overflow:auto">${key}</pre>`
    + `<h3 style="margin-top:24px">Install it</h3>`
    + `<pre style="background:#0E1512;color:#D7E0DC;padding:14px 16px;border-radius:8px;overflow:auto">kurumera marketplace install ${theme} --store &lt;your-store&gt; --license ${key}</pre>`
    + `<p><a href="/marketplace">← Back to the marketplace</a></p></body>`;
}

// Fire-and-forget POST to the control plane. Never throws.
async function control(path, body) {
  if (!SERVICE_KEY) return; // fail closed: no key ⇒ don't attempt (backend rejects anyway)
  try {
    const res = await fetch(`${CONTROL_URL}/${path}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Kurumera-Service": SERVICE_KEY },
      body: JSON.stringify(body),
    });
    if (!res.ok) console.error(`control ${path} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  } catch (e) { console.error(`control ${path} failed: ${e?.message || e}`); }
}

// Ask the backend whether the developer behind `authHeader` may mutate `store`.
// FAILS CLOSED: any auth failure, unknown store, or backend outage → not allowed.
// Returns { ok, actor?, status?, error? }. `actor` is the developer's email, used
// to attribute the resulting history event.
//
// `action` (optional: push|publish|rollback|unpublish|preview|logs|status) is
// forwarded to the backend as `?action=` — additive: a plain developer JWT's
// authorization is unaffected either way, but when the caller authenticated
// with a scoped `kcli_...` CLI session token, the backend ALSO requires the
// matching `themes:*` scope on that session (ThemeAuthzView). Every call site
// below now passes the action it represents, closing the gap where a
// themes:preview-only CLI token could otherwise publish/rollback a store.
//
// `confirm` (optional bool) forwards `&confirm=true` for a destructive action
// (publish/rollback/unpublish) — ThemeAuthzView requires it, on top of scope,
// as an explicit-intent signal (not a security boundary; see
// apps.cli_auth.scopes.DESTRUCTIVE_THEME_ACTIONS). A missing confirm comes
// back as a well-formed-but-unconfirmed 400, distinct from every
// authorization failure — surfaced immediately below, never retried (it's
// not transient, retrying it 3x would just waste 1.2s for the same answer).
/**
 * Who is calling — no store required.
 *
 * A PURCHASE IS A PROPERTY OF A PERSON, NOT OF A STORE. A licence is issued
 * against the buyer's email, it covers up to LICENSE_SEATS different stores, and
 * the source download (`/market/source`) already asks for nothing but the key.
 * Yet the endpoint that lists what you bought authenticated through
 * verifyOwnership, which refuses to answer without a `store` — so a buyer who
 * has not created a store yet, which is an entirely normal state for someone who
 * has just paid for a template, got:
 *
 *     400 "no store — pass --store or run `kurumera login`"
 *
 * on the page that exists to show them the key they paid for. Store-scoped
 * MUTATIONS (install, publish, rollback, the creator's own listings) still go
 * through verifyOwnership and are unchanged — installing into a store must still
 * prove you own that store.
 *
 * This widens nothing: the caller still needs a valid token, and the response is
 * still filtered to licences matching that token's own email.
 */
async function verifyIdentity(authHeader) {
  const bearer = authHeader || "";
  if (!bearer.startsWith("Bearer ") || bearer.length < 12) {
    return { ok: false, status: 401, error: "sign in first" };
  }
  // Same retry shape as verifyOwnership: one blip reaching auth must not read as
  // "you have no purchases".
  let lastErr = "identity check unavailable";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const url = isCliToken(bearer) ? CLI_ME_URL : IDENTITY_URL + "/";
      const res = await fetch(url, { headers: { Authorization: bearer }, signal: ctrl.signal });
      clearTimeout(timer);
      const d = await res.json().catch(() => ({}));
      if (res.status === 200 && d && d.email) return { ok: true, actor: String(d.email) };
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: 401, error: "invalid or expired session — sign in again" };
      }
      lastErr = `identity check failed (${res.status})`;
    } catch (e) {
      lastErr = `identity check unreachable: ${e && e.message ? e.message : "network error"}`;
    }
  }
  return { ok: false, status: 503, error: lastErr };
}

/**
 * Every store this person staffs — the supply-side twin of verifyIdentity.
 *
 * A listing records the store it was published FROM (`sourceStore`), which is
 * correct provenance. What was wrong is that the creator dashboard then showed
 * only the listings of whichever single store the session happened to be on. In
 * production that means nine listings published from nine different stores, and
 * a creator signed into a tenth sees "no templates published yet" — a true
 * sentence that reads as a broken page.
 *
 * A creator is a person. `/auth/me/memberships/` is the backend's own answer to
 * which stores that person legitimately staffs, so listing across exactly those
 * grants nothing they could not already reach one store at a time.
 */
async function storesFor(authHeader) {
  const bearer = authHeader || "";
  if (!bearer.startsWith("Bearer ") || bearer.length < 12) return { ok: false, status: 401, error: "sign in first" };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    // A CLI session may act only on the stores it was granted, so its own list
    // is the answer, not every store the person staffs.
    const cli = isCliToken(bearer);
    const res = await fetch(cli ? CLI_ME_URL : MEMBERSHIPS_URL, { headers: { Authorization: bearer }, signal: ctrl.signal });
    clearTimeout(timer);
    if (res.status === 401 || res.status === 403) return { ok: false, status: 401, error: "invalid or expired session — sign in again" };
    const raw = await res.json().catch(() => null);
    const d = cli
      ? (raw && Array.isArray(raw.authorized_stores) ? raw.authorized_stores.map((s) => ({ slug: s })) : [])
      : raw;
    const rows = Array.isArray(d) ? d : (d && Array.isArray(d.results) ? d.results : []);
    const stores = rows.map((r) => slug(r && r.slug ? r.slug : "")).filter(Boolean);
    // An empty list is a legitimate answer (a buyer who staffs nothing), not an
    // error — the caller decides what that means.
    return { ok: true, stores };
  } catch (e) {
    return { ok: false, status: 503, error: `store list unavailable: ${e && e.message ? e.message : "network error"}` };
  }
}

async function verifyOwnership(authHeader, store, action, confirm) {
  const bearer = authHeader || "";
  if (!bearer.startsWith("Bearer ") || bearer.length < 12) {
    return { ok: false, status: 401, error: "sign in first (kurumera login)" };
  }
  if (!store) return { ok: false, status: 400, error: "no store — pass --store or run `kurumera login`" };
  // Retry a transient network blip / 5xx a couple of times (with a per-attempt
  // timeout) before failing closed — one hiccup reaching the auth backend must not
  // fail a publish/install. A definitive 200/401/403/404/400 returns immediately.
  let lastErr = "ownership check unavailable";
  const actionQs = action ? `&action=${encodeURIComponent(action)}` : "";
  const confirmQs = confirm ? "&confirm=true" : "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`${AUTHZ_URL}/?store=${encodeURIComponent(store)}${actionQs}${confirmQs}`, { headers: { Authorization: bearer }, signal: ctrl.signal });
      clearTimeout(timer);
      const d = await res.json().catch(() => ({}));
      if (res.status === 200 && d.authorized) return { ok: true, actor: d.actor };
      if (res.status === 200) return { ok: false, status: 403, error: d.detail || "not authorized for this store" };
      if (res.status === 400 && d.error === "confirmation_required") {
        return { ok: false, status: 400, error: "confirmation_required", detail: d.detail };
      }
      if (res.status === 401) return { ok: false, status: 401, error: "invalid or expired session — run `kurumera login`" };
      if (res.status === 403) {
        return {
          ok: false, status: 403,
          error: d.error === "store_not_authorized" || d.error === "missing_scope" ? d.error : (d.detail || "not authorized for this store"),
          requiredScope: d.required_scope,
          detail: d.detail,
        };
      }
      if (res.status === 404) return { ok: false, status: 404, error: d.detail || `no store "${store}"` };
      lastErr = `ownership check failed (${res.status})`;   // 5xx / unexpected → retry
    } catch (e) {
      lastErr = e?.name === "AbortError" ? "ownership check timed out" : "ownership check unavailable";
    }
  }
  return { ok: false, status: 503, error: `${lastErr} — try again shortly` };
}

// Authorize a store mutation from EITHER the trusted backend control plane
// (X-Kurumera-Service key — it already authenticated the merchant and passes the
// acting email in the body) OR a developer CLI (dev JWT, verified for ownership).
/**
 * Authorization for the platform-wide admin surfaces (payouts, analytics).
 *
 * TWO CALLERS, TWO DIFFERENT QUESTIONS.
 *
 * The operator console is Django, server-rendered, and has ALREADY decided the
 * caller is a platform superuser before the page renders. It holds the service
 * key, which is how every other trusted backend→push-service call is made. For
 * that caller the check here is not "is this email on a list" — the platform's
 * own console said yes — it is simply "is this really the platform". The actor
 * it names is recorded so the payout ledger says who marked a payment sent.
 *
 * A person calling directly with their own bearer token gets the original
 * treatment: resolve who they are, then check KURUMERA_ADMIN_EMAILS.
 *
 * The first version of this only did the second, which broke the console for a
 * reason worth writing down: superuser rows and marketplace-admin emails are
 * different sets. The signed-in superuser was info@kurumera.com, whose minted
 * token did not even authenticate at /auth/me/ (401), and whose email is not in
 * KURUMERA_ADMIN_EMAILS anyway — so the page failed twice over for a caller the
 * platform had already trusted.
 */
/** Does this request carry the platform's service key? Compared in constant
 *  time (content audit PB-15): `===` stops at the first differing character. */
function isService(req) {
  const got = String(req.headers["x-kurumera-service"] || "");
  if (!SERVICE_KEY || got.length !== SERVICE_KEY.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(SERVICE_KEY));
}

async function authorizeAdmin(req, bodyActor) {
  if (isService(req)) {
    return { ok: true, actor: String(bodyActor || "").trim() || "operator console" };
  }
  const az = await verifyIdentity(req.headers["authorization"]);
  if (!az.ok) return az;
  if (!isAdmin(az.actor)) return { ok: false, status: 403, error: "admin only" };
  return az;
}

async function authorizeMutation(req, store, bodyActor, action, confirm) {
  if (isService(req)) {
    return { ok: true, actor: bodyActor || undefined };
  }
  return verifyOwnership(req.headers["authorization"], store, action, confirm);
}

const building = new Set();

// Shared by buildVersion (a fresh push) and rebuildAndActivate (rebuilding a
// version whose build output was pruned but whose source is still retained)
// — same sandboxed npm-install-then-next-build container either way.
async function runThemeBuild(s, dir) {
  // Hand the tree to the sandbox uid so the unprivileged build can write it.
  await sh("chown", ["-R", SANDBOX_UID, dir]);
  const buildName = `kurumera-build-${s}`;
  await sh("docker", ["rm", "-f", buildName]);   // clear any stale build container
  // Ensure the isolated build network exists. It's a standalone bridge (not
  // compose-managed), so `docker system prune` deletes it whenever no build is
  // running — after which EVERY build fails with "network kurumera-build not
  // found". Recreate it on demand so a routine prune can't break builds.
  const netOk = await sh("docker", ["network", "inspect", BUILD_NET]);
  if (netOk.code !== 0) await sh("docker", ["network", "create", BUILD_NET]);
  const b = await sh("docker", [
    "run", "--rm", "--name", buildName, "--network", BUILD_NET,
    ...HARDEN, ...BUILD_LIMITS,
    "--read-only", "--tmpfs", "/tmp:size=1g",
    "-e", "HOME=/app", "-e", "npm_config_cache=/app/.npm",
    "-v", `${dir}:/app`, "-w", "/app", "node:20-alpine",
    // `npm ci` when a lockfile is present, so a REBUILD resolves the exact
    // versions the first build did. Themes depend on ranges ("^0.7.0") and ship
    // no lockfile, so a plain `npm install` resolves whatever is newest on npm
    // that day — meaning a rollback to a known-good version could rebuild
    // against newer packages than the ones it was known good with.
    //
    // `|| npm install` is the deliberate fallback: `npm ci` refuses when the
    // lock and package.json disagree, and a theme whose source predates the
    // captured lock must still build rather than fail closed.
    //
    // Then the Next.js security floor (NEXT_FLOORS): whatever the lock named,
    // `next` is raised to its line's floor before the build.
    "sh", "-c",
    "if [ -f package-lock.json ]; then npm ci --no-audit --no-fund || npm install --no-audit --no-fund; "
    + "else npm install --no-audit --no-fund; fi && node -e '" + NEXT_FLOOR_JS + "' && npx next build",
  ], { timeoutMs: BUILD_TIMEOUT_MS, killContainer: buildName });
  try { writeFileSync(join(storeDir(s), "build.log"), b.out); } catch { /* best-effort */ }
  return b;
}

// ── Upload limits (content audit AI-03) ──────────────────────────────────────
// A theme upload is unpacked HERE, by this service, on a host with the docker
// socket, before any sandbox. It used to be read with no size limit and
// unpacked with no check of what it held, so a crafted archive could carry
// links that point outside the store's folder or unpack to fill the disk.
const MAX_PUSH_BYTES = Number(process.env.PUSH_MAX_UPLOAD_MB || 100) * 1048576;
const MAX_JSON_BYTES = Number(process.env.PUSH_MAX_JSON_MB || 16) * 1048576;
const MAX_UNPACKED_BYTES = Number(process.env.PUSH_MAX_UNPACKED_MB || 600) * 1048576;
const MAX_ARCHIVE_ENTRIES = Number(process.env.PUSH_MAX_ENTRIES || 20000);

/** tar's listing of `file`, stdout only (warnings go to stderr), capped. */
function listArchive(file, verbose) {
  return new Promise((resolve) => {
    const p = spawn("tar", [verbose ? "-tvzf" : "-tzf", file], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "", over = false;
    p.stdout.on("data", (d) => {
      if (over) return;
      out += d;
      if (out.length > 16 * 1048576) { over = true; p.kill("SIGKILL"); }
    });
    p.on("close", (code) => resolve({ code: over ? 1 : code, out, over }));
    p.on("error", () => resolve({ code: 1, out: "", over: false }));
  });
}

/** Why this upload may not be unpacked, or null when it may: only plain
 *  files and folders, no absolute or `..` paths, a bounded number of entries
 *  and a bounded unpacked size. */
async function archiveProblem(file) {
  const names = await listArchive(file, false);
  if (names.over) return "the upload holds too many files";
  if (names.code !== 0) return "the upload is not a readable .tar.gz";
  const list = names.out.split("\n").filter(Boolean);
  if (list.length > MAX_ARCHIVE_ENTRIES) return `the upload holds ${list.length} files (at most ${MAX_ARCHIVE_ENTRIES})`;
  for (const n of list) {
    if (n.startsWith("/") || n.split("/").includes("..")) return `a path in the upload leaves the theme folder: ${n.slice(0, 120)}`;
  }
  const detail = await listArchive(file, true);
  if (detail.code !== 0) return "the upload is not a readable .tar.gz";
  let total = 0;
  for (const line of detail.out.split("\n")) {
    if (!line.trim()) continue;
    if (line[0] !== "-" && line[0] !== "d") return "links and special files are not allowed in a theme upload";
    const size = Number(line.trim().split(/\s+/)[2]);
    if (Number.isFinite(size)) total += size;
    if (total > MAX_UNPACKED_BYTES) return `the upload unpacks to more than ${Math.round(MAX_UNPACKED_BYTES / 1048576)} MB`;
  }
  return null;
}

/** Unpack a checked archive. Never restores owners or permissions from it. */
function unpack(file, dir) {
  return sh("tar", ["--no-same-owner", "--no-same-permissions", "-xzf", file, "-C", dir]);
}

async function buildVersion(s, buffer, actor) {
  s = slug(s);
  building.add(s);
  const v = "v" + Date.now();
  const tgz = join(storeDir(s), `${v}.tgz`);   // temp upload — always cleaned up in `finally` below
  const srcTgz = join(storeDir(s), `${v}.src.tgz`);   // the upload minus its .env files (only when it has any)
  const envTgz = join(storeDir(s), `${v}.env.tar.gz`); // just those .env files
  try {
    const st = getState();
    store(st, s).build = { status: "building", id: v };
    setState(st);

    const dir = versionDir(s, v);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(tgz, buffer);
    const problem = await archiveProblem(tgz);
    if (problem) return fail(s, v, `upload refused: ${problem}`);
    const x = await unpack(tgz, dir);
    if (x.code !== 0) return fail(s, v, "unpack failed");

    // Split the store's secrets from the source now, while the tree is still
    // exactly what was uploaded (the build adds node_modules and .next). The
    // env files stay in `dir`: the build and the running store need them.
    const envFiles = rootEnvFiles(dir);
    if (envFiles.length) {
      const src = await sh("tar", ["-czf", srcTgz, ...envFiles.map((f) => `--exclude=./${f}`), "-C", dir, "."]);
      const env = await sh("tar", ["-czf", envTgz, "-C", dir, ...envFiles.map((f) => `./${f}`)]);
      if (src.code !== 0 || env.code !== 0) return fail(s, v, "could not separate the theme's .env files");
    }

    const b = await runThemeBuild(s, dir);
    if (b.code !== 0) return fail(s, v, "build failed", b.out.slice(-800));

    // (re)start this store's preview container on the new version
    await sh("docker", ["rm", "-f", previewName(s)]);
    const r = await runContainer(previewName(s), dir);
    if (r.code !== 0) return fail(s, v, "preview host failed", r.out.slice(-800));

    const man = readManifest(dir);
    // Recorded under the STORE's own namespace (content audit PB-12): the
    // manifest name alone is shared by every store that pushed the same base
    // theme ("Kurumera Base" 0.1.0), so the platform kept ONE version record
    // for all of them. A second store's push then pointed at the first
    // store's build, listed its versions, and sent its build id on download
    // and activate. Marketplace themes keep their platform slug (installs).
    const themeSlug = slug(`${s}--${man.name || s}`).slice(0, 140);
    const semver = man.version || v;

    // Retain the original uploaded source now that the build actually
    // succeeded — see SOURCES' own comment for why this is cheap to keep
    // forever. Best-effort: a copy failure must not fail an otherwise-good
    // build; `theme pull` simply 404s for this one version if it didn't land.
    let sourceUrl = "";
    try {
      const srcDir = join(SOURCES, s);
      mkdirSync(srcDir, { recursive: true });
      // Without .env files when it had any (see ENV_FILES): this is the archive
      // `theme pull` and the dashboard download hand out. The secrets go beside
      // it, owner-only, for a rebuild of this version and nothing else.
      if (existsSync(srcTgz)) {
        copyFileSync(srcTgz, join(srcDir, `${v}.tgz`));
        copyFileSync(envTgz, envBundle(s, v));
        chmodSync(envBundle(s, v), 0o600);
      } else {
        copyFileSync(tgz, join(srcDir, `${v}.tgz`));
      }
      // Keep the lockfile npm just resolved, NEXT TO the source rather than in
      // it: the tarball is what `theme pull` hands a developer, and it should
      // stay byte-identical to what they pushed. This copy is what makes a
      // later rebuild reproduce this build instead of re-resolving ranges.
      // A few hundred KB per version, same bargain as the source itself.
      try {
        const lock = join(dir, "package-lock.json");
        if (existsSync(lock)) copyFileSync(lock, join(srcDir, `${v}.lock.json`));
      } catch { /* best-effort — a rebuild just falls back to npm install */ }
      sourceUrl = `${MARKET_PUBLIC_URL}/_push/source?store=${encodeURIComponent(s)}&version=${encodeURIComponent(v)}`;
    } catch { /* best-effort */ }

    const st2 = getState();
    const rec = store(st2, s);
    rec.versions.push(v);
    rec.build = { status: "ready", id: v, preview_url: "https://themekit.kurumera.com" };
    (rec.meta ||= {})[v] = { theme: themeSlug, name: man.name || s, version: semver };
    setState(st2);
    pruneVersions(s);   // reclaim disk from superseded builds (build-output dirs only — not _sources)

    // Mirror into the control plane: record the version + point preview at it.
    await control("version", { theme_slug: themeSlug, theme_name: man.name || s, version: semver, build_status: "success", theme_config: man, source_bundle_url: sourceUrl });
    await control("preview", { store: s, theme_slug: themeSlug, version: semver, actor_email: actor });
  } finally {
    rmSync(tgz, { force: true });
    rmSync(srcTgz, { force: true });
    rmSync(envTgz, { force: true });
    building.delete(s);
  }
}
function fail(s, v, error, log) {
  const st = getState();
  store(st, s).build = { status: "failed", id: v, error, log };
  setState(st);
}

// Bound disk use: after a successful build/install, delete version dirs the store
// no longer needs. Keep the live version, the last few builds (preview + recent
// history), and the rollback target — everything else is safe to remove.
function pruneVersions(s) {
  s = slug(s);
  const st = getState();
  const rec = store(st, s);
  const keep = new Set();
  if (rec.live) keep.add(rec.live);              // mounted by the live container
  rec.versions.slice(-3).forEach((v) => keep.add(v)); // recent builds (latest = preview)
  rec.history.slice(-2).forEach((v) => keep.add(v));  // one-step rollback target
  for (const v of rec.versions) {
    if (!keep.has(v)) { try { rmSync(versionDir(s, v), { recursive: true, force: true }); } catch { /* */ } }
  }
  rec.versions = rec.versions.filter((v) => keep.has(v));
  // Keep history honest with what's actually still on disk. This array was
  // previously never trimmed — only the last 2 entries were PROTECTED from
  // deletion above, so an older entry could silently go stale (still listed
  // here, its build long since reclaimed) and get activated by a later
  // rollback with no error, taking the live site down. rollbackStore() has
  // its own defensive check for the same reason, but fixing it here too
  // means history can't accumulate stale entries in the first place.
  rec.history = rec.history.filter((v) => rec.versions.includes(v));
  setState(getMerge(st, s, rec));
}

// Promote store <s> to a live version; run its live container on that version.
async function goLive(s, v) {
  s = slug(s);
  const dir = versionDir(s, v);
  await sh("chown", ["-R", SANDBOX_UID, dir]);   // sandboxed runtime must own its tree (e.g. market-copied artifacts)
  await sh("docker", ["rm", "-f", liveName(s)]);
  const r = await runContainer(liveName(s), dir);
  return r.code === 0;
}

async function publishStore(s, actor) {
  s = slug(s);
  const st = getState();
  const rec = store(st, s);
  const latest = rec.versions[rec.versions.length - 1];
  if (!latest) return { ok: false, error: "push a build first" };
  if (!(await goLive(s, latest))) return { ok: false, error: "host failed" };
  rec.live = latest;
  rec.history.push(latest);
  setState(getMerge(st, s, rec));
  const m = (rec.meta || {})[latest];
  if (m) await control("publish", { store: s, theme_slug: m.theme, version: m.version, actor_email: actor });
  return { ok: true, version: latest };
}

// Activate an EXACT, explicitly-named version — used by `theme rollback --version`
// and `theme activate --version`. Validates the version was actually built
// successfully for this store (present in rec.versions) before touching anything.
// Passes `to_version` through to the control plane so Django records the exact
// version push-service activated instead of independently recomputing "the
// previous version" from its own (separate) history — the two sides can't
// disagree about what happened when one of them is just told the answer.
async function goLiveVersion(s, version, actor) {
  s = slug(s);
  const st = getState();
  const rec = store(st, s);
  if (rec.versions.includes(version)) {
    // Fast path — this version's build is still on disk, no rebuild needed.
    if (!(await goLive(s, version))) return { ok: false, error: "host failed" };
    rec.live = version;
    rec.history.push(version);
    setState(getMerge(st, s, rec));
    // Django only ever learns a build's SEMVER (control("version", {version: semver,
    // ...})), never push-service's own internal "v<timestamp>" id — so that's what
    // has to travel here too, resolved from this version's own recorded meta.
    const semver = (rec.meta || {})[version]?.version;
    await control("rollback", { store: s, actor_email: actor, to_version: semver });
    return { ok: true, version, reverted: "explicit version" };
  }
  // Not in the hot/retained set (its build output was reclaimed by
  // pruneVersions) — but its ORIGINAL SOURCE is kept forever (see SOURCES),
  // the same archive `theme pull` reads. Rebuild it on demand rather than
  // just refusing, so "activate any version ever pushed" is actually true —
  // not just "activate one of the last 3."
  if (!existsSync(join(SOURCES, s, `${version}.tgz`))) {
    return { ok: false, status: 404, error: "version_not_found", detail: `No build or retained source for "${version}" on "${s}".` };
  }
  const key = `${s}:${version}`;
  if (rebuilding.has(key)) {
    return { ok: true, status: 202, rebuilding: true, version, detail: "Already rebuilding this version — poll status, it'll go live automatically." };
  }
  // Deliberately NOT awaited: a rebuild is a full npm-install + next-build,
  // the same duration as an ordinary `theme push` — too long to hold one
  // HTTP request open for. Reuses the exact status field `theme push`'s own
  // polling already reads, so the CLI needs no new polling mechanism.
  rebuildAndActivate(s, version, actor);
  return {
    ok: true, status: 202, rebuilding: true, version,
    detail: "Rebuilding from retained source (this can take a minute) — poll status, then it'll go live automatically.",
  };
}

const rebuilding = new Set();

async function rebuildAndActivate(s, version, actor) {
  const key = `${s}:${version}`;
  rebuilding.add(key);
  const st0 = getState();
  store(st0, s).build = { status: "building", id: version };
  setState(st0);
  try {
    const dir = versionDir(s, version);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // Retained sources from before the upload check are checked here too.
    const retained = join(SOURCES, s, `${version}.tgz`);
    const problem = await archiveProblem(retained);
    if (problem) return fail(s, version, `retained source refused: ${problem}`);
    const x = await unpack(retained, dir);
    if (x.code !== 0) return fail(s, version, "unpack failed (retained source)");
    // This version's own .env files, kept out of the source (see ENV_FILES).
    if (existsSync(envBundle(s, version))) {
      const e = await sh("tar", ["-xzf", envBundle(s, version), "-C", dir]);
      if (e.code !== 0) return fail(s, version, "unpack failed (retained .env files)");
    }

    // Put back the lockfile this version was built with, so the rebuild
    // resolves the same dependency versions rather than today's newest. A
    // version published before this was captured has none; it builds with
    // `npm install` as it always did, and the lock is captured from then on.
    try {
      const kept = join(SOURCES, s, `${version}.lock.json`);
      if (existsSync(kept)) copyFileSync(kept, join(dir, "package-lock.json"));
    } catch { /* best-effort */ }

    const b = await runThemeBuild(s, dir);
    if (b.code !== 0) return fail(s, version, "rebuild failed", b.out.slice(-800));

    // Freeze this version from here on. A theme published before lock capture
    // existed has nothing to restore, so its FIRST rebuild still resolves
    // ranges — that one drift is unavoidable, the original resolution was
    // never recorded. Capturing it now means every rebuild after this one
    // reproduces this build exactly.
    try {
      const lock = join(dir, "package-lock.json");
      const keep = join(SOURCES, s, `${version}.lock.json`);
      if (existsSync(lock) && !existsSync(keep)) copyFileSync(lock, keep);
    } catch { /* best-effort */ }

    // Re-admit it to the hot set so goLive can mount it, and so it survives
    // the next prune the same way any other recent build would.
    const st1 = getState();
    const rec1 = store(st1, s);
    if (!rec1.versions.includes(version)) rec1.versions.push(version);
    setState(st1);

    if (!(await goLive(s, version))) return fail(s, version, "host failed after rebuild");

    const st2 = getState();
    const rec2 = store(st2, s);
    rec2.live = version;
    rec2.history.push(version);
    rec2.build = { status: "ready", id: version, preview_url: "https://themekit.kurumera.com" };
    setState(getMerge(st2, s, rec2));
    const semver = (rec2.meta || {})[version]?.version;
    await control("rollback", { store: s, actor_email: actor, to_version: semver });
  } finally {
    rebuilding.delete(key);
  }
}

// ── Moving live stores onto the Next.js floor ────────────────────────────────
// The floor protects every build from now on, but a store already live keeps
// serving the build it was made with. refloorStore rebuilds what a store
// serves: its live version's folder (source, lockfile and the store's own .env
// files; or a marketplace install's copy, which has none), without
// node_modules and .next, built as a NEW version with the floor applied. The
// store is switched only once that build has succeeded and the new container
// answers; if it does not, the old version is put straight back. Recorded on
// the backend as a publish of the same theme version (StoreThemeEvent, with
// the person who ran it) and in this service's log. Run it with
// `bash ops/next-floor.sh`, which reports first and changes nothing without --apply.

/** Every live store's Next.js release against the floor, plus the
 *  marketplace artifacts buyers install and previews run. Read-only. */
function nextFloorReport() {
  const st = getState();
  const stores = [];
  for (const [s, rec] of Object.entries(st.stores)) {
    if (!rec.live) continue;
    const dir = versionDir(s, rec.live);
    const next = nextVersionIn(dir);
    const gaps = next ? floorGaps(dir) : [];
    const latest = rec.versions[rec.versions.length - 1];
    const meta = (rec.meta || {})[rec.live] || {};
    stores.push({
      store: s,
      live: rec.live,
      theme: meta.theme || null,
      theme_version: meta.version || null,
      next: next || null,
      sharp: pkgVersionIn(dir, "sharp") || null,
      status: !next ? "unknown" : gaps.length ? "below_floor" : NEXT_FLOORS[next.split(".")[0]] ? "ok" : "no_patched_line",
      gaps,
      // A newer build that is not live yet: refloor leaves it alone, and
      // publishing it as it is would bring its own Next.js back.
      pending: latest && latest !== rec.live
        ? { id: latest, next: nextVersionIn(versionDir(s, latest)) || null, gaps: floorGaps(versionDir(s, latest)) }
        : null,
    });
  }
  const market = [];
  for (const [theme, e] of Object.entries(getMarket().themes)) {
    if (e.type === "builder") continue;
    const version = servedVersion(e);
    const dir = version ? marketDir(theme, version) : "";
    const next = dir ? nextVersionIn(dir) : "";
    market.push({ theme, version: version || null, next: next || null, gaps: next ? floorGaps(dir) : [] });
  }
  return { floors: NEXT_FLOORS, sharp_floor: SHARP_FLOOR, stores, market };
}

async function refloorStore(s, actor) {
  s = slug(s);
  if (!s) return { ok: false, status: 400, error: "store required" };
  if (building.has(s)) return { ok: false, status: 409, error: "a build is in progress for this store; try again in a few minutes" };
  const from = store(getState(), s).live;
  if (!from) return { ok: false, status: 404, error: "this store has no live code theme" };
  const fromDir = versionDir(s, from);
  const before = nextVersionIn(fromDir), sharpBefore = pkgVersionIn(fromDir, "sharp");
  if (!before) return { ok: false, status: 409, error: "cannot read the Next.js release of the live build" };
  const gapsBefore = floorGaps(fromDir);
  if (!gapsBefore.length) {
    return { ok: true, unchanged: true, next: before,
      detail: NEXT_FLOORS[before.split(".")[0]] ? "already at or above the floor" : "no patched release on this Next.js line" };
  }

  building.add(s);
  const v = "v" + Date.now();
  const dir = versionDir(s, v);
  const drop = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } };
  try {
    mkdirSync(dir, { recursive: true });
    const c = await sh("sh", ["-c",
      `tar -C '${fromDir}' --exclude=node_modules --exclude=.next --exclude=.npm -cf - . | tar -C '${dir}' --no-same-owner -xf -`]);
    if (c.code !== 0) { drop(); return { ok: false, error: "could not copy the live version", log: c.out.slice(-400) }; }

    const b = await runThemeBuild(s, dir);
    const after = nextVersionIn(dir);
    if (b.code !== 0 || !after || nextFloorFor(after)) {
      drop();
      return { ok: false, error: b.code !== 0 ? "the rebuild failed; the store still serves its old build" : `the rebuild has next ${after || "missing"}`,
        log: b.out.slice(-800) };
    }

    // The live version may have moved while this built (a publish, a rollback).
    if (store(getState(), s).live !== from) {
      drop();
      return { ok: false, status: 409, error: "the live version changed during the rebuild; nothing was switched" };
    }
    if (!(await goLive(s, v)) || !(await waitReady(liveName(s), s, 60_000))) {
      await goLive(s, from);
      drop();
      return { ok: false, error: "the rebuilt version did not answer; the old one is back" };
    }

    const st = getState();
    const rec = store(st, s);
    const meta = (rec.meta || {})[from];
    (rec.meta ||= {})[v] = meta ? { ...meta } : { name: s };
    const wasLatest = rec.versions[rec.versions.length - 1] === from;
    // Keep a newer, unpublished build last, so `theme publish` still means it.
    if (wasLatest) rec.versions.push(v); else rec.versions.splice(rec.versions.length - 1, 0, v);
    rec.live = v;
    rec.history.push(v);
    if (wasLatest) rec.build = { status: "ready", id: v, preview_url: "https://themekit.kurumera.com" };
    setState(getMerge(st, s, rec));

    // The preview showed the live build: move it too, or a stopped preview
    // container would wake on the old one.
    if (wasLatest && (await containerExists(previewName(s))) !== null) {
      await sh("docker", ["rm", "-f", previewName(s)]);
      await runContainer(previewName(s), dir);
    }

    // So `theme pull --version` and a later rebuild of this version work: the
    // same source and .env files as the version it replaces, and the lockfile
    // this build resolved. A marketplace install has no retained source.
    try {
      const srcDir = join(SOURCES, s);
      if (existsSync(join(srcDir, `${from}.tgz`))) {
        copyFileSync(join(srcDir, `${from}.tgz`), join(srcDir, `${v}.tgz`));
        if (existsSync(envBundle(s, from))) { copyFileSync(envBundle(s, from), envBundle(s, v)); chmodSync(envBundle(s, v), 0o600); }
        if (existsSync(join(dir, "package-lock.json"))) copyFileSync(join(dir, "package-lock.json"), join(srcDir, `${v}.lock.json`));
      }
    } catch { /* best-effort */ }

    const sharpAfter = pkgVersionIn(dir, "sharp");
    const left = floorGaps(dir);   // only a sharp gap can be left (Next.js did not accept the sharp floor)
    console.log(`next floor: ${s} ${from} -> ${v}, next ${before} -> ${after}, sharp ${sharpBefore || "-"} -> ${sharpAfter || "-"}, by ${actor}`);
    if (meta && meta.theme && meta.version) {
      await control("publish", { store: s, theme_slug: meta.theme, version: meta.version, actor_email: actor });
    }
    pruneVersions(s);
    return { ok: true, from, version: v, next_before: before, next: after, sharp_before: sharpBefore || null,
      sharp: sharpAfter || null, gaps_left: left, preview_moved: wasLatest };
  } finally {
    building.delete(s);
  }
}

async function rollbackStore(s, actor, version) {
  s = slug(s);
  if (version) return goLiveVersion(s, version, actor);
  const st = getState();
  const rec = store(st, s);
  // The target one step back — validated against rec.versions BEFORE we touch
  // anything. pruneVersions() only protects the last TWO history entries from
  // disk deletion; it never trims the history ARRAY itself, so an OLDER entry
  // can go stale (its on-disk build long since reclaimed) while still sitting
  // here. Activating a stale entry used to "succeed" — `docker run -d`
  // returns exit 0 even when the mounted directory is empty/missing, so
  // goLive()'s own success check couldn't catch it — while actually taking
  // the live site down with no error surfaced. Treat a stale target exactly
  // like "no previous version" rather than silently guessing further back.
  const prev = rec.history.length >= 2 ? rec.history[rec.history.length - 2] : null;
  if (prev && rec.versions.includes(prev)) {
    if (!(await goLive(s, prev))) return { ok: false, error: "host failed" };
    rec.history.pop();
    rec.live = prev;
    setState(getMerge(st, s, rec));
    // Pass the resolved semver through, same as an explicit-version
    // activation (goLiveVersion) — so a PLAIN rollback can't disagree with
    // Django's own independently-computed "previous" any more than an
    // explicit one can.
    const semver = (rec.meta || {})[prev]?.version;
    await control("rollback", { store: s, actor_email: actor, to_version: semver });
    return { ok: true, version: prev, reverted: "previous version" };
  }
  // No prior code version to restore. This USED TO silently fall back to
  // unpublishStore (visual builder) — a store owner running a routine
  // `theme rollback` could wake up on the builder with no warning that the
  // theme TYPE, not just the version, had changed. Crossing to the builder is
  // still one command away (`kurumera theme publish --off`), but it's no longer
  // something an ordinary rollback can do by accident.
  return {
    ok: false, status: 409, error: "no_previous_version",
    detail: "No prior code version to roll back to. Run `kurumera theme publish --off` to switch this store to the visual builder.",
  };
}

// A store deleted for good on the platform: take its site down and remove
// everything this service holds for it — the live and preview containers, its
// state.json record, every built version, its retained sources and its
// checkpoint. Marketplace listings (_market, _shots, _designs) are keyed by
// THEME, not store, and belong to the theme's developer, so they stay.
//
// Only the backend calls this (service key; see the /_push/forget route), in
// the middle of deleting the store, so there is deliberately no control() call
// back to it: the store is going, and an "unpublish" event written now would
// be deleted with it a moment later. The backend's own deletion log line is
// the record, and it names what this returned.
async function forgetStore(s, actor) {
  s = slug(s);
  if (!s) return { ok: false, status: 400, error: "store is required" };
  if (building.has(s)) return { ok: false, status: 409, error: "a build is in progress for this store; try again in a few minutes" };
  const st = getState();
  const rec = st.stores[s];
  const removed = [];
  for (const name of [liveName(s), previewName(s)]) {
    if (await containerExists(name)) { await sh("docker", ["rm", "-f", name]); removed.push(`container ${name}`); }
  }
  for (const path of [storeDir(s), join(SOURCES, s), join(CHECKPOINTS, `${s}.tgz`)]) {
    if (existsSync(path)) { rmSync(path, { recursive: true, force: true }); removed.push(path.slice(ROOT.length + 1)); }
  }
  if (rec) {
    const fresh = getState();
    delete fresh.stores[s];
    setState(fresh);
    removed.push("state.json record");
  }
  console.log(`forgot store ${s} (by ${actor || "service"}): ${removed.join(", ") || "nothing held"}`);
  return { ok: true, was_live: rec?.live || null, removed };
}

async function unpublishStore(s, actor) {
  s = slug(s);
  const st = getState();
  const rec = store(st, s);
  rec.live = null;
  rec.history = [];
  setState(getMerge(st, s, rec));
  await sh("docker", ["rm", "-f", liveName(s)]);
  await control("unpublish", { store: s, actor_email: actor });
  return { ok: true };
}
function getMerge(st, s, rec) { st.stores[slug(s)] = rec; return st; }

// ── Reconciliation ───────────────────────────────────────────────────────────
// The DB is the durable source of truth; this loop keeps runtime + DB converged:
//   1. self-heal — if a store should be live but its container isn't running,
//      bring it back up (survives crashes/reboots);
//   2. converge — re-assert each store's real live/preview to the control plane,
//      which idempotently repairs any drift a failed write-through left behind.
async function containerRunning(name) {
  const r = await sh("docker", ["inspect", "-f", "{{.State.Running}}", name]);
  return r.code === 0 && r.out.trim() === "true";
}

let reconciling = false;
async function reconcile() {
  if (reconciling) return { skipped: "already running" };
  reconciling = true;
  const report = { stores: 0, healed: [] };
  try {
    const st = getState();
    for (const s of Object.keys(st.stores)) {
      const rec = st.stores[s];
      report.stores++;
      // 1. self-heal the live container -- only one that is GONE (or dead).
      //    A stopped ("exited") container is how scale-to-zero leaves an idle
      //    store (reap(), below), and wakeStore() starts it on the next request.
      //    Healing those here re-created ~32 stores every ten minutes on the
      //    builder (15 Oct 2026: rm -f + chown -R + a new container each), and
      //    the restart never touch()ed them, so reap() stopped them again 30
      //    minutes later: a loop that undid scale-to-zero all day.
      const liveState = rec.live ? await containerExists(liveName(s)) : "running";
      if (rec.live && (liveState === null || liveState === "dead")) {
        const ok = await goLive(s, rec.live);
        report.healed.push({ store: s, restarted: ok });
      }
      // 2. converge the DB with the runtime's real state
      const liveMeta = rec.live ? (rec.meta || {})[rec.live] : null;
      const latest = rec.versions[rec.versions.length - 1];
      const prevMeta = latest ? (rec.meta || {})[latest] : null;
      await control("reconcile", {
        store: s,
        host: HOST_NAME,
        mode: rec.live ? "code" : "builder",
        live: liveMeta ? { theme: liveMeta.theme, theme_name: liveMeta.name, version: liveMeta.version } : null,
        preview: prevMeta ? { theme: prevMeta.theme, theme_name: prevMeta.name, version: prevMeta.version } : null,
      });
    }
  } finally {
    reconciling = false;
  }
  return report;
}

// ── Scale-to-zero ────────────────────────────────────────────────────────────
// A per-store `next start` container costs ~100–200MB, but most stores are idle
// most of the time. So we STOP a store's container after it goes idle and START
// it again on the next request (a ~1–3s cold start), letting one box hold far
// more stores than it could keep hot. Containers are stopped (not removed) so the
// wake is a fast `docker start`, and their restart policy is honoured on reboot.
const IDLE_MS = Number(process.env.KURUMERA_IDLE_MS || 30 * 60 * 1000);   // reap after 30m idle
const WAKE_READY_MS = Number(process.env.KURUMERA_WAKE_READY_MS || 20 * 1000);

// Last-access is kept in memory (hot path — no disk write per request). A boot
// grace period means containers running at startup aren't reaped until they've
// actually been idle for IDLE_MS since boot.
const BOOT_TIME = Date.now();
const access = new Map();   // "<slug>:live" | "<slug>:preview" -> last access ms
function touch(s, kind = "live") { access.set(`${slug(s)}:${kind}`, Date.now()); }
async function containerExists(name) {
  const r = await sh("docker", ["inspect", "-f", "{{.State.Status}}", name]);
  return r.code === 0 ? r.out.trim() : null;   // "running" | "exited" | null(absent)
}
// Poll the container on its REAL serving path (GET /?store=<slug> with the store
// Host) until it returns a non-5xx — i.e. it genuinely resolves the store and
// serves, not just "the port is open". A bare HEAD / has no store and always
// 500s ("No store resolved"), which would falsely look ready on cold start.
function waitReady(name, slug, ms = WAKE_READY_MS) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.request(
        { hostname: name, port: 3000, path: `/?store=${encodeURIComponent(slug)}`, method: "GET", timeout: 3000,
          headers: { host: `${slug}.kurumera.com` } },
        (r) => {
          r.resume();
          if (r.statusCode && r.statusCode < 500) return resolve(true);      // serving for real
          return Date.now() < deadline ? setTimeout(tick, 400) : resolve(false);
        },
      );
      req.on("error", () => (Date.now() < deadline ? setTimeout(tick, 400) : resolve(false)));
      req.on("timeout", () => { req.destroy(); Date.now() < deadline ? setTimeout(tick, 400) : resolve(false); });
      req.end();
    };
    tick();
  });
}
// Ensure a store's live container is running; start (or recreate) it if not.
async function wakeStore(s) {
  s = slug(s);
  const rec = store(getState(), s);
  if (!rec.live) return { status: "no-live" };
  touch(s, "live");
  const name = liveName(s);
  const status = await containerExists(name);
  if (status === "running") return { status: "warm" };
  if (status === "exited" || status === "created") {
    const r = await sh("docker", ["start", name]);
    if (r.code !== 0) await goLive(s, rec.live);       // start failed → recreate
  } else {
    await goLive(s, rec.live);                          // absent → recreate
  }
  const ready = await waitReady(name, s);
  return { status: ready ? "woken" : "starting" };
}
// Same, for a store's preview container (dev-facing, reaped just like live).
/** Escape a value for HTML text. `slug()` normalises; it does not sanitise. */
function esc(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function wakePreview(s) {
  s = slug(s);
  touch(s, "preview");
  const name = previewName(s);
  const status = await containerExists(name);
  if (status === "running") return true;
  if (status === "exited" || status === "created") {
    await sh("docker", ["start", name]);
    return waitReady(name, s);
  }
  return false;   // absent (never built) — nothing to wake
}
// Ensure a marketplace theme's preview container is running — run its latest
// registry artifact on demand (scale-to-zero, reaped like store previews).
function marketDemo(theme) { const e = getMarket().themes[slug(theme)]; return (e && slug(e.demoStore)) || DEMO_STORE; }
async function wakeMarketPreview(theme) {
  theme = slug(theme);
  const e = getMarket().themes[theme];
  // Preview what a buyer would get -- the approved version, not an unreviewed
  // push. A preview showing code nobody has cleared is a review gate with a
  // hole in it.
  const previewVersion = servedVersion(e);
  if (!e || !previewVersion) return false;
  const demo = marketDemo(theme);
  touch(theme, "market");
  const name = marketName(theme);
  const status = await containerExists(name);
  if (status === "running") return true;
  if (status === "exited" || status === "created") {
    await sh("docker", ["start", name]);
    return waitReady(name, demo);
  }
  const dir = marketDir(theme, previewVersion);
  if (!existsSync(dir)) return false;
  // KURUMERA_DEMO=1 tells the theme to serve its seeded demo catalogue (a mock
  // client, no live merchant) — set ONLY on the marketplace-preview container, so
  // a listing preview shows demo products instead of a real store's. Live and
  // dev-preview containers never get this flag.
  const r = await runContainer(name, dir, ["-e", "KURUMERA_DEMO=1"]);
  if (r.code !== 0) return false;
  return waitReady(name, demo);
}
// Stop containers idle longer than IDLE_MS (scale to zero). Live and preview are
// tracked independently so a hot preview doesn't keep the live container up.
let reaping = false;
async function reap() {
  if (reaping) return;
  reaping = true;
  const stopped = [];
  try {
    const st = getState();
    const now = Date.now();
    for (const s of Object.keys(st.stores)) {
      for (const [kind, name] of [["live", liveName(s)], ["preview", previewName(s)]]) {
        const last = access.get(`${s}:${kind}`) || BOOT_TIME;   // grace: unaccessed-since-boot ⇒ measured from boot
        if (now - last > IDLE_MS && (await containerExists(name)) === "running") {
          await sh("docker", ["stop", "-t", "5", name]);
          stopped.push(name);
        }
      }
    }
    // Marketplace preview containers scale to zero the same way.
    for (const theme of Object.keys(getMarket().themes)) {
      const name = marketName(theme);
      const last = access.get(`${theme}:market`) || BOOT_TIME;
      if (now - last > IDLE_MS && (await containerExists(name)) === "running") {
        await sh("docker", ["stop", "-t", "5", name]);
        stopped.push(name);
      }
    }
  } finally {
    reaping = false;
  }
  if (stopped.length) console.log("reaped (scaled to zero):", JSON.stringify(stopped));
  return stopped;
}

// ── Marketplace ────────────────────────────────────────────────────────────
// A developer publishes a store's latest BUILT version into a shared registry;
// any store can install it (copied into that store's own version history, then
// made live — so installs stay per-store isolated and roll back independently).
// Fail SAFE, not open: if the file exists but momentarily won't parse, return the
// last good in-memory copy rather than an empty market (which would make every
// paid theme read as free/ownable). Only a truly missing file yields empty.
let _marketCache = null;
function getMarket() {
  try { _marketCache = JSON.parse(readFileSync(MARKET_STATE, "utf8")); return _marketCache; }
  catch (e) {
    if (existsSync(MARKET_STATE) && _marketCache) { console.error(`market.json unreadable, using cache: ${e?.message}`); return _marketCache; }
    return { themes: {} };
  }
}
function setMarket(m) { _marketCache = m; writeJson(MARKET_STATE, m); }

function copyDir(src, dest) {
  return sh("sh", ["-c", `rm -rf '${dest}' && mkdir -p '${dest}' && cp -a '${src}/.' '${dest}/'`]);
}

// Publish store <s>'s latest ready build to the registry as <theme>@<version> (immutable).
async function publishToMarket(s, meta) {
  const creatorEmail = (meta && meta.creatorEmail) || "";
  s = slug(s);
  const theme = slug(meta.name || s);
  const version = String(meta.version || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!theme) return { ok: false, error: "theme name required (set `name` in theme.config)" };
  if (!version) return { ok: false, error: "version required (set `version` in theme.config)" };

  const st = getState();
  const rec = store(st, s);
  const latest = rec.versions[rec.versions.length - 1];
  if (!latest) return { ok: false, error: "no build to publish — run `kurumera theme push` first" };
  if (rec.build.status !== "ready") return { ok: false, error: `latest build is "${rec.build.status}", not ready` };

  const dest = marketDir(theme, version);
  const m = getMarket();
  const entry = (m.themes[theme] ||= { name: meta.name || theme, description: "", author: "", latest: null, versions: [] });
  // Ownership lock: once a slug belongs to a store, only THAT store may publish new
  // versions to it. Without this, any store owner could publish `name: "Apotheca"`,
  // reassign sourceStore to themselves, and repoint `latest` at their own artifact
  // — a listing-takeover / supply-chain vector.
  if (entry.sourceStore && slug(entry.sourceStore) !== s) {
    return { ok: false, status: 409, error: `the theme name "${theme}" is already taken by another creator — choose a different \`name\` in theme.config` };
  }
  if (entry.versions.some((v) => v.version === version)) {
    return { ok: false, error: `${theme}@${version} is already published — bump the version in theme.config` };
  }

  const c = await copyDir(versionDir(s, latest), dest);
  if (c.code !== 0) return { ok: false, error: "failed to stage artifact", log: c.out.slice(-400) };
  // The creator's secrets stay with the creator's store. This copy is what
  // every buyer installs and every clone downloads (see ENV_FILES).
  stripEnvFiles(dest);

  const md = readMarketMeta(versionDir(s, latest));   // richer listing meta from the artifact's theme.config
  entry.sourceStore = s;   // who owns this listing → gates creator-dashboard edits
  entry.name = meta.name || entry.name;
  if (meta.description || md.description) entry.description = meta.description || md.description;
  if (meta.author || md.author) entry.author = meta.author || md.author;
  // Request body (e.g. the dashboard's "Publish to marketplace" form) wins over
  // whatever's baked into the pushed artifact's theme.config — same validation
  // publishDesignToMarket already applies for builder-type listings.
  if (meta.price != null && Number.isFinite(Number(meta.price))) entry.price = Math.min(999999, Math.max(0, Number(meta.price)));
  else if (md.price != null) entry.price = md.price;
  if (typeof meta.currency === "string" && CURRENCIES.has(meta.currency.toUpperCase())) entry.currency = meta.currency.toUpperCase();
  else if (md.currency) entry.currency = md.currency;
  if (Array.isArray(meta.tags) && meta.tags.length) entry.tags = meta.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 12);
  else if (md.tags && md.tags.length) entry.tags = md.tags;
  if (typeof meta.category === "string" && meta.category) entry.category = meta.category.toLowerCase().trim().slice(0, 40);
  else if (md.category) entry.category = md.category;
  if (md.demoStore) entry.demoStore = md.demoStore;
  entry.versions.push({ version, id: latest, published: Date.now(), installs: 0 });
  entry.latest = version;

  /*
   * THE MODERATION GATE, which code themes were not subject to at all.
   *
   * publishDesignToMarket has always set this. This function never did, and
   * marketListing() treats an ABSENT status as approved -- so every code theme
   * ever published went straight into the public catalogue, and none of them
   * could appear in the review queue, which filters on "submitted". The queue
   * was not empty because nothing had been submitted; it was empty because
   * nothing could ever be.
   *
   * Same rule as the design path, deliberately: a platform admin publishes
   * approved, anyone else is submitted for review, and a listing already
   * approved stays approved when its creator pushes a new version. That last
   * clause is a real gap -- a new version is new distributable code and is not
   * re-reviewed -- but it is existing behaviour on the design path and
   * changing moderation policy is not mine to decide unilaterally. Tracked
   * separately.
   */
  if (creatorEmail) entry.creatorEmail = creatorEmail;   // the review queue shows who submitted it
  if (isAdmin(creatorEmail)) {
    // A platform admin's push is reviewed by definition, so it goes live.
    entry.status = "approved";
    entry.approvedVersion = version;
  } else {
    // Anyone else: the push waits for review. `approvedVersion` is left where
    // it is, so a listing that was already cleared keeps serving that version
    // and stays on sale while this one is looked at. A listing with no
    // approvedVersion yet simply stays out of the catalogue until first
    // approval, which is the original gate.
    entry.status = "submitted";
  }

  setMarket(m);
  return { ok: true, theme, version, status: entry.status };
}

// Install <theme>@<version> into store <s>: copy the registry artifact into a new
// per-store version, then make it live. Returns the new store version id.
async function installFromMarket(s, theme, version, actor, license) {
  s = slug(s); theme = slug(theme);
  const m = getMarket();
  const entry = m.themes[theme];
  if (!entry) return { ok: false, error: `no marketplace theme "${theme}"` };
  if (!ownsTheme(theme, license)) {
    return { ok: false, status: 402, error: `"${entry.name || theme}" is a paid theme — buy it, then install with --license <key>` };
  }
  // Enforce the per-license store seat limit for paid themes.
  const seatErr = consumeSeat(license, s);
  if (seatErr) return { ok: false, status: 403, error: seatErr };
  // "latest" means the latest APPROVED version. An explicit version is still
  // honoured -- that path is how an admin installs something deliberately.
  const ver = version && version !== "latest" ? String(version) : servedVersion(entry);
  const found = entry.versions.find((v) => v.version === ver);
  if (!found) return { ok: false, error: `${theme}@${ver} not found` };

  const src = marketDir(theme, ver);
  const newV = "v" + Date.now();
  const dest = versionDir(s, newV);
  const c = await copyDir(src, dest);
  if (c.code !== 0) return { ok: false, error: "failed to copy artifact", log: c.out.slice(-400) };
  // A listing staged before .env files were kept out of listings may still
  // carry its creator's; never run a buyer's store with them.
  stripEnvFiles(dest);

  const st = getState();
  const rec = store(st, s);
  rec.versions.push(newV);
  rec.build = { status: "ready", id: newV, source: `${theme}@${ver}` };
  (rec.meta ||= {})[newV] = { theme, name: entry.name || theme, version: ver };
  setState(getMerge(st, s, rec));

  if (!(await goLive(s, newV))) return { ok: false, error: "host failed" };
  const st2 = getState();
  const rec2 = store(st2, s);
  rec2.live = newV;
  rec2.history.push(newV);
  setState(getMerge(st2, s, rec2));

  found.installs = (found.installs || 0) + 1;
  setMarket(m);
  pruneVersions(s);   // reclaim disk from superseded store versions
  // Ensure the version record exists in the DB, then mark it live as an install.
  await control("version", { theme_slug: theme, theme_name: entry.name || theme, version: ver, build_status: "success" });
  await control("install", { store: s, theme_slug: theme, version: ver, actor_email: actor });
  return { ok: true, store: s, theme, version: ver, storeVersion: newV };
}

// ── Builder designs (type=builder marketplace listings) ──────────────────────
// A visual builder design is sold as a JSON package (BuilderTemplatePackage), not
// a built code artifact. It's stored at _designs/<slug>.json and listed like a code
// theme but with type="builder". Full zod validation runs client-side in the
// builder; here we do a structural + size gate (this service has no TS/zod).
// Generous cap (designs may embed images inline). It's an abuse backstop, not a
// product limit — bump KURUMERA_MAX_DESIGN_MB if real themes need more.
const MAX_DESIGN_MB = Number(process.env.KURUMERA_MAX_DESIGN_MB || 50);
const MAX_DESIGN_BYTES = MAX_DESIGN_MB * 1024 * 1024;
// Code blocks never travel in a marketplace design (content audit XS-01, 18 Nov
// 2026). A design is previewed on the builder's own origin and installed into
// OTHER stores, so a creator's Custom JavaScript (or Custom HTML with cleaning
// off) would run where buyers' and merchants' sessions live. Refused when a
// design is published, and stripped when one is served (designs stored before
// this check).
function isDesignCodeNode(n) {
  if (!n || typeof n !== "object") return false;
  if (n.type === "custom-js") return true;
  return n.type === "custom-html" && !!n.props && (n.props.sanitize === false || n.props.sanitize === "false");
}
function designNodeMaps(pkg) {
  const maps = [];
  for (const page of Array.isArray(pkg && pkg.pages) ? pkg.pages : []) if (page && page.nodes) maps.push(page.nodes);
  for (const g of Array.isArray(pkg && pkg.globalSections) ? pkg.globalSections : []) if (g && g.nodes) maps.push(g.nodes);
  return maps;
}
function designCodeNodeIds(pkg) {
  const ids = [];
  for (const nodes of designNodeMaps(pkg)) {
    for (const [id, n] of Object.entries(nodes)) if (isDesignCodeNode(n)) ids.push(id);
  }
  return ids;
}
function stripDesignCode(pkg) {
  const copy = JSON.parse(JSON.stringify(pkg));
  for (const nodes of designNodeMaps(copy)) {
    const dropped = new Set();
    for (const [id, n] of Object.entries(nodes)) {
      if (!n || typeof n !== "object") continue;
      if (n.type === "custom-js") { dropped.add(id); delete nodes[id]; continue; }
      if (n.type === "custom-html") n.props = { ...(n.props || {}), sanitize: true };
    }
    if (dropped.size) {
      for (const n of Object.values(nodes)) {
        if (n && Array.isArray(n.children)) n.children = n.children.filter((c) => !dropped.has(c));
      }
    }
  }
  for (const page of Array.isArray(copy.pages) ? copy.pages : []) {
    if (page && Array.isArray(page.rootNodeIds) && page.nodes) page.rootNodeIds = page.rootNodeIds.filter((id) => id in page.nodes);
  }
  return copy;
}

function validateDesignPackage(pkg) {
  if (!pkg || typeof pkg !== "object") return "missing design package";
  if (typeof pkg.schemaVersion !== "string" || !pkg.schemaVersion.trim()) return "package missing schemaVersion";
  if (typeof pkg.name !== "string" || !pkg.name.trim()) return "package missing name";
  if (!Array.isArray(pkg.pages) || pkg.pages.length === 0) return "package needs at least one page";
  if (!pkg.theme || typeof pkg.theme !== "object") return "package missing theme";
  if (!Array.isArray(pkg.media)) return "package missing media manifest";
  const size = Buffer.byteLength(JSON.stringify(pkg));
  if (size > MAX_DESIGN_BYTES) return `design too large (${Math.round(size / 1024)}KB, max ${MAX_DESIGN_MB}MB)`;
  const code = designCodeNodeIds(pkg);
  if (code.length) {
    return `a design shared on the marketplace cannot contain Custom JavaScript, or Custom HTML with cleaning turned off. Remove block ${code[0]}${code.length > 1 ? ` and ${code.length - 1} more` : ""}, then publish again.`;
  }
  return null;
}

// Publish a builder design package as a type=builder listing owned by store <s>.
function publishDesignToMarket(s, pkg, meta) {
  s = slug(s);
  const theme = slug(pkg.name);
  if (!theme) return { ok: false, error: "design name is required" };
  const m = getMarket();
  const existing = m.themes[theme];
  if (existing) {
    // Ownership lock — only the owning store may republish this slug.
    if (existing.sourceStore && slug(existing.sourceStore) !== s) {
      return { ok: false, status: 409, error: `the name "${theme}" is already taken by another creator — choose a different name` };
    }
    // A builder design must not clobber an existing code-theme slug.
    if (existing.type !== "builder" && (existing.versions?.length || existing.type === "code")) {
      return { ok: false, status: 409, error: `"${theme}" already exists as a code theme — choose a different name` };
    }
  }
  const entry = (m.themes[theme] ||= { name: pkg.name, description: "", author: "", latest: null, versions: [], type: "builder" });
  writeJson(designPath(theme), pkg);   // atomic; source of truth for preview + install
  const version = String(Date.now());
  entry.type = "builder";
  entry.sourceStore = s;
  entry.name = pkg.name;
  entry.author = (meta && meta.author) || entry.author || s;
  // Verified creator email → routes design-sale payouts to their connected account.
  if (meta && meta.creatorEmail) entry.creatorEmail = String(meta.creatorEmail).toLowerCase();
  // Moderation: an admin's listing goes live immediately; everyone else's enters the
  // review queue. An already-approved listing stays approved across edits.
  entry.status = isAdmin(meta && meta.creatorEmail) ? "approved" : (entry.status === "approved" ? "approved" : "submitted");
  if (typeof pkg.description === "string" && pkg.description) entry.description = pkg.description.slice(0, 400);
  else if (meta && typeof meta.description === "string") entry.description = meta.description.slice(0, 400);
  if (meta && meta.price != null && Number.isFinite(Number(meta.price))) entry.price = Math.min(999999, Math.max(0, Number(meta.price)));
  if (meta && typeof meta.currency === "string" && CURRENCIES.has(meta.currency.toUpperCase())) entry.currency = meta.currency.toUpperCase();
  if (meta && Array.isArray(meta.tags)) entry.tags = meta.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 12);
  if (meta && typeof meta.category === "string") entry.category = meta.category.toLowerCase().trim().slice(0, 40);
  // Capture the design's primary colour for a branded cover placeholder (until a
  // rendered screenshot exists). Validated as a hex string.
  entry.coverColor = (pkg.theme && typeof pkg.theme.primaryColor === "string" && /^#[0-9a-fA-F]{3,8}$/.test(pkg.theme.primaryColor)) ? pkg.theme.primaryColor : "";
  entry.versions.push({ version, published: Date.now(), installs: 0 });
  entry.latest = version;
  setMarket(m);
  return { ok: true, theme, version, type: "builder", status: entry.status };
}

// Fire-and-forget cover capture: render the listing's live preview in a throwaway
// Playwright container and write _shots/<slug>.jpg (coverUrl then serves it, and
// cards prefer it over the live iframe). MUST NOT block or fail a publish — a
// missing cover just falls back to the live iframe.
const _capturing = new Set();
function captureCover(theme) {
  const s = slug(theme);
  if (!s || _capturing.has(s)) return;          // don't stack captures for one slug
  _capturing.add(s);
  const name = `kurumera-shot-${s}`;
  sh("docker", ["rm", "-f", name]).finally(() => {
    sh("docker", [
      "run", "--rm", "--name", name, "--network", NET,
      "-e", "SHOTS_DIR=/shots",
      "-e", `ONLY=${s}`,
      "-e", `BUILDER_ORIGIN=${BUILDER_ORIGIN}`,
      "-e", `KURUMERA_MARKET_URL=${MARKET_PUBLIC_URL}`,
      "-v", `${SHOTS}:/shots`,
      "-v", `${CAPTURE_NODE_MODULES}:/app/node_modules`,
      "-v", `${CAPTURE_SCRIPT_HOST}:/app/capture.mjs`,
      "-w", "/app",
      PLAYWRIGHT_IMAGE, "node", "/app/capture.mjs",
    ], { timeoutMs: 150000, killContainer: name })
      .then((r) => console.log(`[cover] ${s} exit=${r.code}${r.code ? " :: " + r.out.slice(-300) : ""}`))
      .finally(() => _capturing.delete(s));
  });
}

/**
 * The version the public gets.
 *
 * `latest` is the newest version a creator has PUSHED. `approvedVersion` is the
 * newest one a human has cleared. They are the same until a creator pushes an
 * update, and during that window the difference is the whole point: the
 * catalogue keeps serving the version that was reviewed while the new one waits
 * in the queue.
 *
 * Without this split, review was per-listing rather than per-version — a clean
 * v1 cleared review and v2 shipped to every buyer unlooked-at. The alternative
 * (send the listing back to pending) would take a live product off sale every
 * time its creator fixed a typo.
 *
 * Falls back to `latest` for listings that predate the field, which the backfill
 * fills in; without the fallback an un-backfilled listing would serve nothing.
 */
function servedVersion(e) {
  return (e && (e.approvedVersion || e.latest)) || null;
}

/** Has this listing ever been cleared? Governs whether the public sees it. */
function isPubliclyListed(e) {
  return !!(e && (e.approvedVersion || e.status === "approved"));
}

function marketListing() {
  const m = getMarket();
  return Object.entries(m.themes)
    // Visible once it has EVER been cleared -- not "is the newest push
    // approved". A creator pushing an update must not take their own live
    // product off sale; the catalogue keeps serving the approved version while
    // the new one waits in the queue. `status` tracks the newest push, which is
    // what the review queue reads.
    .filter(([, e]) => isPubliclyListed(e))
    .map(([themeSlug, e]) => ({
    slug: themeSlug, name: e.name, description: e.description, author: e.author,
    // The approved version, not the newest push -- this is what a buyer
    // installs, so it is what the catalogue must advertise.
    latest: servedVersion(e), versions: e.versions.map((v) => v.version),
    installs: e.versions.reduce((n, v) => n + (v.installs || 0), 0),
    price: Number(e.price) > 0 ? Number(e.price) : 0,
    currency: e.currency || "USD",
    tags: e.tags || [], category: e.category || "", demoStore: e.demoStore || "",
    coverImage: coverUrl(themeSlug), type: e.type || "code", coverColor: e.coverColor || "",
    // Folded in, not a second request: cards and the hero need it, and one
    // extra fetch per surface to render a star row is not worth it.
    rating: ratingFor(themeSlug),
    views: viewsFor(themeSlug),
  }));
}

function livePublishedStores() {
  const st = getState();
  return Object.entries(st.stores).filter(([, r]) => r.live).map(([s]) => s);
}
function cookieStore(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)kurumera_store=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function cookieMarket(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)kurumera_market=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
// A theme preview's /_next/* asset requests carry no ?market, but their Referer
// is the previewing page (…/?market=<theme>) — a cookie-free stickiness signal.
/**
 * The framework's landing page.
 *
 * `no-store`: the page now differs per visitor, and more importantly a
 * cached copy would be served for "/" INSIDE a preview too — the browser does
 * not know that a click on the store's Home link should reach the store. The
 * page is 17 KB; not caching it costs nothing worth having.
 */
function serveLanding(res) {
  let html;
  try {
    html = readFileSync(join(import.meta.dirname, "landing.html"), "utf8");
  } catch {
    return false;
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Cookie, Sec-Fetch-Site",
  });
  res.end(html);
  return true;
}

function marketFromReferer(req) {
  const m = (req.headers.referer || "").match(/[?&]market=([a-z0-9-]+)/i);
  return m ? slug(m[1]) : "";
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const p = u.pathname;
  const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  // Bodies are read up to a limit (content audit AI-03): over it the request
  // is answered 413 and dropped, and the handler never runs.
  const readBody = (limit = MAX_JSON_BYTES) => new Promise((resolve) => {
    const c = []; let n = 0, over = false;
    if (Number(req.headers["content-length"] || 0) > limit) {
      over = true;
      json(413, { error: `request too large (limit ${Math.round(limit / 1048576)} MB)` });
      req.destroy();
      return;
    }
    req.on("data", (d) => {
      if (over) return;
      n += d.length;
      if (n > limit) {
        over = true; c.length = 0;
        try { json(413, { error: `request too large (limit ${Math.round(limit / 1048576)} MB)` }); } catch { /* already answered */ }
        req.destroy();
        return;
      }
      c.push(d);
    });
    req.on("end", () => { if (!over) resolve(Buffer.concat(c)); });
  });

  // ── Public developer guide (served from the mounted /ops dir) ────────────────
  if (p === "/guide" || p === "/guide/") {
    try {
      const html = readFileSync(join(import.meta.dirname, "guide.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
      return res.end(html);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("guide not found");
    }
  }
  // ── Merchant guide: customizing the checkout (served from the mounted /ops dir) ─
  if (p === "/checkout-guide" || p === "/checkout-guide/") {
    try {
      const html = readFileSync(join(import.meta.dirname, "checkout-guide.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
      return res.end(html);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("checkout guide not found");
    }
  }

  // ── Public storefront API reference (served from the mounted /ops dir) ───────
  if (p === "/api" || p === "/api/" || p === "/api-reference" || p === "/api-reference/") {
    try {
      const html = readFileSync(join(import.meta.dirname, "api-reference.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
      return res.end(html);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("api reference not found");
    }
  }

  // ── Public theme marketplace (browse/preview/install — served from /ops) ─────
  if (p === "/marketplace" || p === "/marketplace/" || p === "/market" || p === "/market/") {
    try {
      const html = readFileSync(join(import.meta.dirname, "marketplace.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120" });
      return res.end(html);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("marketplace not found");
    }
  }

  // ── API ──────────────────────────────────────────────────────────────────
  if (p.endsWith("/_push/published")) return json(200, { stores: livePublishedStores() });
  // Both routes below previously had NO auth at all (confirmed: nothing but
  // push.ts/preview.ts polls /status and logs.ts polls /logs, both of which
  // already send an Authorization header when signed in) — closed here so a
  // build log (which can contain store-identifying details) isn't world-readable.
  if (p.endsWith("/_push/status")) {
    const s = u.searchParams.get("store") || "";
    verifyOwnership(req.headers["authorization"], s, "status").then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      /*
       * The build status, plus whether this store has a MARKETPLACE listing.
       *
       * Pushing builds a new version of the store's own theme. It does not
       * touch the listing — that is `marketplace publish`, a separate step, and
       * deliberately so: a creator iterating on their own store should not be
       * shipping each attempt to everyone who bought from them.
       *
       * But nothing ever said so. A creator with a listing pushed a fix, ran
       * `theme publish`, saw it live on their own store, and reasonably assumed
       * buyers had it. They did not, and there was no signal anywhere that the
       * listing had fallen behind. The CLI prints this after a build.
       */
      const mk = getMarket().themes;
      const owned = Object.entries(mk).find(([, e]) => slug(e.sourceStore || "") === s);
      const listing = owned
        ? {
            theme: owned[0],
            // What buyers get today. Not necessarily the newest push --
            // an update waits for review (see approvedVersion).
            listedVersion: servedVersion(owned[1]),
            pendingReview: owned[1].status === "submitted",
          }
        : null;
      return json(200, { ...store(getState(), s).build, ...(listing ? { marketplace: listing } : {}) });
    });
    return;
  }
  if (p.endsWith("/_push/versions")) {
    // GET /_push/versions?store=<slug> — every version this store has ANY
    // record of, newest first. Every entry here is inherently type:"code"
    // (this endpoint only knows about push-service-tracked builds; it has
    // nothing to say about a store currently in builder mode).
    //
    // "hot" ones (in rec.versions) have their build still on disk — activating
    // one is immediate. "archived" ones only have their retained SOURCE left
    // (see SOURCES) — activating one triggers goLiveVersion's rebuild-on-
    // demand path instead of failing. Listing both here is what makes that
    // path actually discoverable rather than something you have to already
    // know the id for.
    const s = u.searchParams.get("store") || "";
    verifyOwnership(req.headers["authorization"], s, "versions").then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const rec = store(getState(), slug(s));
      const hot = new Set(rec.versions);
      let archivedIds = [];
      try {
        archivedIds = readdirSync(join(SOURCES, slug(s)))
          .filter((f) => f.endsWith(".tgz") && !hot.has(f.slice(0, -4)))
          .map((f) => f.slice(0, -4));
      } catch { /* no _sources dir yet for this store — fine, no archived entries */ }
      // The preview container serves the latest pushed version that built
      // (header comment). Until 24 Dec 2026 this list marked only the live one,
      // so "which version is in preview?" had no answer (agent audit A3).
      const preview = (rec.build && rec.build.status === "ready" && rec.build.id && hot.has(rec.build.id))
        ? rec.build.id
        : (rec.versions[rec.versions.length - 1] || null);
      const versions = [...rec.versions, ...archivedIds].reverse().map((v) => ({
        id: v,
        type: "code",
        live: v === rec.live,
        preview: v === preview,
        archived: !hot.has(v),
        ...(rec.meta || {})[v],   // { theme, name, version } — semver + display name, when known
      }));
      return json(200, { store: slug(s), live: rec.live, preview, versions });
    });
    return;
  }
  if (p.endsWith("/_push/source")) {
    // GET /_push/source?store=<slug>&version=<id> — the retained ORIGINAL
    // uploaded source (no node_modules/.next) for one version (see SOURCES'
    // own comment). Two accepted callers: a CLI bearer token (verifyOwnership,
    // same as every other route here), OR the trusted service key — the
    // dashboard's download proxy uses this second path, since the merchant's
    // browser has its own dashboard JWT but no CLI bearer token of its own to
    // present. Mirrors authorizeMutation's existing service-key-first check.
    // Never a public/pre-signed URL either way, despite what source_bundle_url
    // in the DB looks like.
    const s = u.searchParams.get("store") || "";
    const version = String(u.searchParams.get("version") || "").replace(/[^a-zA-Z0-9._-]/g, "");
    const az0 = (isService(req))
      ? Promise.resolve({ ok: true })
      : verifyOwnership(req.headers["authorization"], s, "pull");
    az0.then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      if (!version) return json(400, { error: "version is required" });
      const file = join(SOURCES, slug(s), `${version}.tgz`);
      if (!existsSync(file)) {
        return json(404, { error: "source_not_found", detail: `No retained source for "${slug(s)}@${version}".` });
      }
      res.writeHead(200, {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${slug(s)}-${version}.tgz"`,
      });
      const rs = createReadStream(file);
      rs.pipe(res);
      rs.on("error", () => { try { res.end(); } catch { /* */ } });
    });
    return;
  }

  // ── Background auto-save (`theme dev`'s checkpoint interval) ────────────────
  // Inert disaster-recovery storage for LOCAL, un-pushed edits — see the
  // CHECKPOINTS const comment. Never builds, never touches rec.versions/
  // rec.live, never calls control() — a checkpoint cycle is invisible to the
  // Django control plane entirely (verified: no control() call anywhere below).
  if (p.endsWith("/_push/checkpoint") && req.method === "POST") {
    const s = slug(req.headers["x-kurumera-store"] || "");
    verifyOwnership(req.headers["authorization"], s, "checkpoint").then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      if (!s) return json(400, { error: "no store — pass --store or run `kurumera login`" });
      readBody(MAX_PUSH_BYTES).then((buf) => {   // an archive, like a push (AI-03)
        if (!buf || !buf.length) return json(400, { error: "empty checkpoint body" });
        mkdirSync(CHECKPOINTS, { recursive: true });
        const tmp = join(CHECKPOINTS, `.${s}.${randomBytes(6).toString("hex")}.tmp`);
        writeFileSync(tmp, buf);
        renameSync(tmp, join(CHECKPOINTS, `${s}.tgz`));   // atomic swap — a reader never sees a half-written file
        json(200, { ok: true, store: s, bytes: buf.length, updatedAt: new Date().toISOString() });
      });
    });
    return;
  }
  if (p.endsWith("/_push/checkpoint/status")) {
    const s = slug(u.searchParams.get("store") || "");
    verifyOwnership(req.headers["authorization"], s, "checkpoint").then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const file = join(CHECKPOINTS, `${s}.tgz`);
      if (!existsSync(file)) return json(200, { exists: false });
      const st = statSync(file);
      json(200, { exists: true, updatedAt: st.mtime.toISOString(), bytes: st.size });
    });
    return;
  }
  if (p.endsWith("/_push/checkpoint") && req.method === "GET") {
    const s = slug(u.searchParams.get("store") || "");
    const az0 = (isService(req))
      ? Promise.resolve({ ok: true })
      : verifyOwnership(req.headers["authorization"], s, "checkpoint");
    az0.then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const file = join(CHECKPOINTS, `${s}.tgz`);
      if (!existsSync(file)) return json(404, { error: "no_checkpoint", detail: `No checkpoint retained for "${s}".` });
      res.writeHead(200, {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${s}-checkpoint.tgz"`,
      });
      const rs = createReadStream(file);
      rs.pipe(res);
      rs.on("error", () => { try { res.end(); } catch { /* */ } });
    });
    return;
  }

  if (p.endsWith("/_push/logs")) {
    const s = u.searchParams.get("store") || "";
    // The dashboard asks with the service key, on behalf of a merchant the
    // backend already authenticated (PB-20); the CLI with its own sign-in.
    const az0 = isService(req) ? Promise.resolve({ ok: true }) : verifyOwnership(req.headers["authorization"], s, "logs");
    az0.then((az) => {
      if (!az.ok) { res.writeHead(az.status || 403, { "Content-Type": "text/plain" }); return res.end(az.error || "not authorized"); }
      let log = "";
      try { log = readFileSync(join(storeDir(s), "build.log"), "utf8"); } catch { /* none */ }
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end(log || "No build logs yet — run `kurumera theme push`.");
    });
    return;
  }

  // ── Wake (hot path, called by the builder proxy before rewriting) ────────────
  // Public + fast: only starts an already-published store's container, and is a
  // near no-op when warm. Records access so the reaper leaves hot stores alone.
  if (p.endsWith("/_push/wake")) {
    wakeStore(u.searchParams.get("store") || "").then((r) => json(200, r), () => json(200, { status: "error" }));
    return;
  }

  // ── Reconcile (service key only) — heal containers + converge the DB ─────────
  if (p.endsWith("/_push/reconcile")) {
    if (!isService(req)) return json(403, { error: "service key required" });
    reconcile().then((r) => json(200, r));
    return;
  }

  // ── Marketplace ────────────────────────────────────────────────────────────
  if (p.endsWith("/_push/market") && req.method === "GET") return json(200, { themes: marketListing() });
  if (p.endsWith("/_push/market/info")) {
    const t = slug(u.searchParams.get("theme") || "");
    const e = getMarket().themes[t];
    if (!e) return json(404, { error: `no marketplace theme "${t}"` });
    // Explicit public projection — never spread the raw entry (it holds the internal
    // owner store `sourceStore` and per-version build ids).
    return json(200, {
      slug: t, name: e.name, description: e.description || "", author: e.author || "",
      latest: e.latest, versions: (e.versions || []).map((v) => ({ version: v.version, installs: v.installs || 0 })),
      installs: (e.versions || []).reduce((n, v) => n + (v.installs || 0), 0),
      price: Number(e.price) > 0 ? Number(e.price) : 0, currency: e.currency || "USD",
      tags: e.tags || [], category: e.category || "", demoStore: e.demoStore || "", coverImage: coverUrl(t), type: e.type || "code", coverColor: e.coverColor || "",
      rating: ratingFor(t),
      views: viewsFor(t),
    });
  }
  // ── Reviews ────────────────────────────────────────────────────────────────
  // Public read. Newest first, capped — a listing page does not need 400 rows,
  // and the aggregate (which is complete) is what the UI leads with.
  if (p.endsWith("/_push/market/reviews") && req.method === "GET") {
    const t = slug(u.searchParams.get("theme") || "");
    if (!t) return json(400, { error: "theme required" });
    if (!getMarket().themes[t]) return json(404, { error: `no marketplace theme "${t}"` });
    const byId = getReviews()[t] || {};
    const reviews = Object.entries(byId)
      .map(([id, r]) => ({
        // The reviewer id is an HMAC or a store slug; neither is published.
        // "Verified" is the only claim about identity that this data supports.
        id: id.slice(0, 4) + "…",
        rating: Number(r.rating) || 0,
        title: r.title || "",
        body: r.body || "",
        at: r.at || 0,
        verified: !!r.verified,
        by: r.by || "",
      }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 50);
    return json(200, { theme: t, ...ratingFor(t), reviews });
  }

  // Record a listing view. POST so a crawler prefetching links cannot inflate it.
  if (p.endsWith("/_push/market/view") && req.method === "POST") {
    const t = slug(u.searchParams.get("theme") || "");
    if (!t || !getMarket().themes[t]) return json(404, { error: "unknown theme" });
    if (rateLimited(`view:${clientIp(req)}`, 60, 60_000)) return json(200, { views: viewsFor(t) });
    return json(200, { views: recordView(t, req) });
  }

  // Marketplace-wide totals — real counts, for the home page.
  if (p.endsWith("/_push/market/ratings") && req.method === "GET") {
    const views = Object.values(getViews()).reduce((n, e) => n + (Number(e?.total) || 0), 0);
    const m = getMarket();
    const creators = new Set(Object.values(m.themes)
      .filter((e) => !e.status || e.status === "approved")
      .map((e) => String(e.author || "").toLowerCase()).filter(Boolean)).size;
    return json(200, { ...ratingTotals(), views, creators, templates: marketListing().length });
  }

  // Write. VERIFIED ONLY: a valid license for this theme, or a store that has
  // it installed (ownership of that store proved against the control plane).
  if (p.endsWith("/_push/market/review") && req.method === "POST") {
    if (rateLimited(`review:${clientIp(req)}`, 10, 60_000)) return json(429, { error: "too many requests" });
    readBody().then(async (buf) => {
      let b = {};
      try { b = JSON.parse(buf.toString("utf8") || "{}"); } catch { return json(400, { error: "invalid JSON" }); }
      const t = slug(b.theme || "");
      if (!t || !getMarket().themes[t]) return json(404, { error: `no marketplace theme "${t}"` });

      const rating = Math.round(Number(b.rating));
      if (!(rating >= 1 && rating <= 5)) return json(400, { error: "rating must be 1-5" });

      const license = String(b.license || "").trim();
      const store = slug(b.store || "");

      // A store claim has to be PROVED, or anyone could review as anyone.
      let storeOk = "";
      if (store) {
        const own = await verifyOwnership(req.headers.authorization, store, "", false);
        if (own.ok) storeOk = store;
        else if (!license) return json(own.status || 403, { error: own.error || "not authorized for this store" });
      }

      const reviewer = reviewerFor(t, license, storeOk);
      if (!reviewer) {
        return json(403, {
          error: "only people who own this template can review it",
          detail: "Provide the license key issued with your purchase, or sign in with a store that has it installed.",
        });
      }

      const all = getReviews();
      const forTheme = all[t] || (all[t] = {});
      const prior = forTheme[reviewer];
      forTheme[reviewer] = {
        rating,
        title: cleanText(b.title, REVIEW_MAX_TITLE),
        body: cleanText(b.body, REVIEW_MAX_BODY),
        // Keep the FIRST posting time on an edit: "reviewed on" should not
        // silently move a two-year-old review to today because a typo was fixed.
        at: prior?.at || Date.now(),
        edited: prior ? Date.now() : 0,
        verified: true,
        by: storeOk || "",
      };
      setReviews(all);
      return json(200, { ok: true, edited: !!prior, ...ratingFor(t) });
    });
    return;
  }

  // Serve a theme's static screenshot thumbnail (populated by the capture script).
  if (p.endsWith("/_push/market/shot")) {
    const t = slug(u.searchParams.get("theme") || "");
    const fp = shotPath(t);
    if (!existsSync(fp)) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
    return res.end(readFileSync(fp));
  }
  // Serve a builder design's package JSON — the source the builder's read-only
  // render route loads to produce the live preview. Public (a published listing is
  // already public); only builder listings have a package.
  if (p.endsWith("/_push/market/design") && req.method === "GET") {
    const t = slug(u.searchParams.get("theme") || "");
    const e = getMarket().themes[t];
    if (!e || e.type !== "builder") { res.writeHead(404, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "no builder design" })); }
    const fp = designPath(t);
    if (!existsSync(fp)) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "design not found" })); }
    let pkg;
    try { pkg = JSON.parse(readFileSync(fp, "utf8")); }
    catch { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "design unreadable" })); }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" });
    // Stripped on the way out too: designs stored before the publish check (XS-01).
    return res.end(JSON.stringify(stripDesignCode(pkg)));
  }
  // Does the caller own this theme? (free ⇒ always; paid ⇒ needs a valid license)
  if (p.endsWith("/_push/market/owns")) {
    if (rateLimited(`owns:${clientIp(req)}`)) return json(429, { error: "too many requests — slow down" });
    const t = slug(u.searchParams.get("theme") || "");
    return json(200, { theme: t, paid: !!themePrice(t), owned: ownsTheme(t, u.searchParams.get("license") || "") });
  }
  // Record a builder-design install into a store (count + seat). The buyer must own
  // the target store (verified auth). Paid ⇒ a valid, owned license is required and
  // one of its store seats is consumed (already-seated stores re-install for free).
  if (p.endsWith("/_push/market/design-installed") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      const theme = slug(body.theme || "");
      const store = slug(body.store || "");
      const m = getMarket();
      const e = m.themes[theme];
      if (!e || e.type !== "builder") return json(404, { error: "no builder design" });
      const az = await verifyOwnership(req.headers["authorization"], store);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      if (themePrice(theme)) {
        const license = String(body.license || "").trim();
        if (!licenseValid(license, theme)) return json(403, { error: "a valid license is required to install this paid design" });
        const seatErr = consumeSeat(license, store);   // no-op if this store is already seated
        if (seatErr) return json(403, { error: seatErr });
      }
      const v = (e.versions || []).find((x) => x.version === e.latest) || (e.versions || [])[(e.versions || []).length - 1];
      if (v) { v.installs = (v.installs || 0) + 1; setMarket(m); }
      // Remember the version this store now has → powers "update available" later.
      const inst = getInstalled();
      (inst[store] ||= {})[theme] = { version: e.latest, at: Date.now() };
      setInstalled(inst);
      json(200, { ok: true });
    });
    return;
  }
  // What version of a design has this store installed, vs. the latest? (auth-gated)
  if (p.endsWith("/_push/market/installed") && req.method === "GET") {
    const store = slug(u.searchParams.get("store") || "");
    const theme = slug(u.searchParams.get("theme") || "");
    verifyOwnership(req.headers["authorization"], store).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const e = getMarket().themes[theme];
      if (!e) return json(404, { error: "no such listing" });
      const versions = e.versions || [];
      const rec = (getInstalled()[store] || {})[theme];
      const installedVersion = rec ? rec.version : null;
      json(200, {
        theme,
        installedVersion,
        installedAt: rec ? rec.at : 0,
        installedVersionNo: installedVersion ? versions.findIndex((v) => v.version === installedVersion) + 1 : 0,
        latestVersion: e.latest,
        latestVersionNo: versions.length,
        updateAvailable: !!(installedVersion && installedVersion !== e.latest),
      });
    });
    return;
  }
  // A signed-in buyer's purchases — matched to their VERIFIED account email
  // (resolved from the token via store authz; `actor` is the proven email). No
  // email-guessing, so one user can never read another's license keys.
  if (p.endsWith("/_push/market/purchases") && req.method === "GET") {
    // NO STORE. What you bought is a fact about you, not about a store you may
    // or may not have created yet — see verifyIdentity. `?store=` is still
    // accepted and ignored so older CLIs and the deployed web app keep working.
    verifyIdentity(req.headers["authorization"]).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const email = String(az.actor || "").toLowerCase();
      if (!email) return json(200, { email: "", purchases: [] });
      const m = getMarket();
      const purchases = Object.entries(getLicenses().keys)
        .filter(([, r]) => !r.revoked && String(r.email || "").toLowerCase() === email)
        .map(([key, r]) => { const e = m.themes[r.theme]; return { theme: r.theme, name: (e && e.name) || r.theme, key, created: r.created || 0 }; })
        .sort((a, b) => b.created - a.created);
      json(200, { email, purchases });
    });
    return;
  }
  // ── Creator dashboard: list + edit a creator's own listings ──────────────────
  // A creator authenticates with their Kurumera token and manages the listings
  // published from a store they own (verified against the backend authz).
  if (p.endsWith("/_push/market/mine") && req.method === "GET") {
    // `?store=` is now an optional FILTER, not the identity. Omit it and you get
    // everything you have published, from every store you staff — see storesFor.
    const only = slug(u.searchParams.get("store") || "");
    storesFor(req.headers["authorization"]).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const mineStores = only ? az.stores.filter((x) => x === only) : az.stores;
      // Asking for a store you do not staff is a refusal, not an empty list.
      if (only && !mineStores.length) return json(403, { error: "not authorized for this store" });
      const allow = new Set(mineStores);
      const m = getMarket();
      const mine = Object.entries(m.themes)
        .filter(([, e]) => allow.has(slug(e.sourceStore)))
        .map(([s, e]) => ({
          // Which store this was published from. The dashboard needs it per row:
          // update/unpublish still authorize against the OWNING store, so a row
          // cannot be edited using whichever store the session happens to be on.
          sourceStore: slug(e.sourceStore),
          // The creator dashboard had no artwork to show, so it fell back to
          // scaling a LIVE iframe of the theme into a thumbnail — which wakes a
          // container per card and renders the whole page at 20% to fit. The
          // cover is already captured and already what every other surface uses.
          coverImage: e.coverImage || "",
          slug: s, name: e.name, description: e.description || "", author: e.author || "",
          price: Number(e.price) > 0 ? Number(e.price) : 0, currency: e.currency || "USD",
          tags: e.tags || [], category: e.category || "", latest: e.latest,
          installs: (e.versions || []).reduce((n, v) => n + (v.installs || 0), 0),
        }));
      // `store` kept for the deployed dashboard and older CLIs; `stores` is the
      // honest answer now that a creator is not pinned to one.
      json(200, { store: only || (mineStores[0] || ""), stores: mineStores, themes: mine });
    });
    return;
  }
  if (p.endsWith("/_push/market/update") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      const theme = slug(body.theme || "");
      const m = getMarket();
      const entry = m.themes[theme];
      if (!entry) return json(404, { error: `no marketplace theme "${theme}"` });
      // Authorize ONLY against the recorded owner store — never a caller-supplied
      // store, which would let a non-owner edit (e.g. set price 0) any listing that
      // is missing sourceStore. If ownership isn't recorded, force a re-publish.
      const store = slug(entry.sourceStore || "");
      if (!store) return json(400, { error: "this listing has no owner store recorded — re-publish it once to claim ownership" });
      const az = await verifyOwnership(req.headers["authorization"], store, "market_update");
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      // Apply only the editable listing fields, validated.
      if (typeof body.description === "string") entry.description = body.description.slice(0, 400);
      if (body.price != null && Number.isFinite(Number(body.price))) entry.price = Math.min(999999, Math.max(0, Number(body.price)));
      if (typeof body.currency === "string" && CURRENCIES.has(body.currency.toUpperCase())) entry.currency = body.currency.toUpperCase();
      if (Array.isArray(body.tags)) entry.tags = body.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 12);
      if (typeof body.category === "string") entry.category = body.category.toLowerCase().trim().slice(0, 40);
      setMarket(m);
      json(200, { ok: true, theme, price: entry.price || 0, currency: entry.currency, description: entry.description, tags: entry.tags, category: entry.category });
    });
    return;
  }
  // Delist a listing from the registry (owner-only). Existing installs are unaffected.
  if (p.endsWith("/_push/market/unpublish") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      const theme = slug(body.theme || "");
      const m = getMarket();
      const entry = m.themes[theme];
      if (!entry) return json(404, { error: `no marketplace theme "${theme}"` });
      const store = slug(entry.sourceStore || "");
      if (!store) return json(400, { error: "this listing has no owner store recorded — re-publish it once to claim ownership" });
      const az = await verifyOwnership(req.headers["authorization"], store, "market_unpublish");
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      delete m.themes[theme];
      setMarket(m);
      json(200, { ok: true, theme, delisted: true });
    });
    return;
  }
  // Start a purchase — returns a Stripe Checkout URL for a paid theme.
  if (p.endsWith("/_push/market/checkout") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      if (!body.theme) return json(400, { ok: false, error: "theme is required" });
      try { json(200, await createCheckout(slug(body.theme), body.email)); }
      catch (e) { json(400, { ok: false, error: e.message || "checkout failed" }); }
    });
    return;
  }
  // Creator payouts — begin/continue Stripe Connect Express onboarding. Returns a
  // one-time Stripe-hosted onboarding URL. Auth: the creator must own `store`.
  if (p.endsWith("/_push/market/connect/start") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      if (!STRIPE_SECRET) return json(400, { error: "payouts aren't enabled yet (platform Stripe not configured)" });
      const store = slug(body.store || "");
      const az = await verifyOwnership(req.headers["authorization"], store);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const email = String(az.actor || "").toLowerCase();
      if (!email) return json(400, { error: "no verified email on your account" });
      const ret = safeReturnUrl(body.return_to);
      try {
        const account = await ensureConnectAccount(email);
        const link = await stripe("/account_links", "POST", {
          account, refresh_url: `${ret}?connect=refresh`, return_url: `${ret}?connect=done`, type: "account_onboarding",
        });
        json(200, { ok: true, url: link.url });
      } catch (e) { json(502, { error: e.message || "couldn't start onboarding" }); }
    });
    return;
  }
  // Creator payouts — onboarding status for the signed-in creator (+ platform fee %).
  if (p.endsWith("/_push/market/connect/status") && req.method === "GET") {
    const store = slug(u.searchParams.get("store") || "");
    verifyOwnership(req.headers["authorization"], store).then(async (az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const st = await refreshConnectStatus(String(az.actor || "").toLowerCase());
      json(200, { ...st, platformFeePct: PLATFORM_FEE_PCT });
    });
    return;
  }
  // Creator earnings — the signed-in creator's own listings with installs + paid
  // sales, gross/net (after the platform fee), grouped by currency, + payout status.
  if (p.endsWith("/_push/market/earnings") && req.method === "GET") {
    const store = slug(u.searchParams.get("store") || "");
    verifyOwnership(req.headers["authorization"], store).then(async (az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const email = String(az.actor || "").toLowerCase();
      const m = getMarket();
      const licenses = Object.values(getLicenses().keys).filter((l) => !l.revoked);
      const keep = 1 - PLATFORM_FEE_PCT / 100;
      const round2 = (n) => Math.round(n * 100) / 100;
      const listings = Object.entries(m.themes)
        .filter(([, e]) => slug(e.sourceStore || "") === store)
        .map(([sl, e]) => {
          const price = Number(e.price) > 0 ? Number(e.price) : 0;
          const currency = e.currency || "USD";
          const installs = (e.versions || []).reduce((n, v) => n + (v.installs || 0), 0);
          const sales = price > 0 ? licenses.filter((l) => l.theme === sl).length : 0;
          const gross = round2(price * sales);
          return { slug: sl, name: e.name || sl, type: e.type || "code", price, currency, installs, sales, gross, net: round2(gross * keep) };
        })
        .sort((a, b) => b.gross - a.gross || b.installs - a.installs);
      const totals = {};
      let installsAll = 0;
      for (const r of listings) {
        installsAll += r.installs;
        if (r.sales > 0) {
          const t = (totals[r.currency] ||= { currency: r.currency, sales: 0, gross: 0, net: 0 });
          t.sales += r.sales; t.gross = round2(t.gross + r.gross); t.net = round2(t.net + r.net);
        }
      }
      const method = getPayouts().methods[store] || null;
      json(200, { listings, totals: Object.values(totals), installs: installsAll, platformFeePct: PLATFORM_FEE_PCT, payoutMethod: method, owed: owedByStore(store), payoutRequests: payoutRequests(store) });
    });
    return;
  }
  // Creator payout method — get the bank/crypto method on file + what's owed.
  if (p.endsWith("/_push/market/payout/method") && req.method === "GET") {
    const store = slug(u.searchParams.get("store") || "");
    verifyOwnership(req.headers["authorization"], store).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      json(200, {
        method: getPayouts().methods[store] || null,
        owed: owedByStore(store),
        requests: payoutRequests(store),
      });
    });
    return;
  }
  // Creator asks to be paid what they are owed. See the note on payoutRequests.
  if (p.endsWith("/_push/market/payout/request") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      const store = slug(body.store || "");
      const az = await verifyOwnership(req.headers["authorization"], store);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });

      const x = getPayouts();
      // Nowhere to send it is a refusal, not a request. Asking to be paid with
      // no account on file produces a queue entry nobody can action.
      if (!x.methods[store]) {
        return json(400, { error: "Add a payout account first — there is nowhere to send the money yet." });
      }

      const currency = String(body.currency || "USD").toUpperCase().slice(0, 8);
      const owed = owedByStore(store).find((o) => o.currency === currency);
      const outstanding = owed ? Number(owed.owed) || 0 : 0;
      if (outstanding <= 0) return json(400, { error: `Nothing outstanding in ${currency}.` });

      // Default to everything owed; a smaller explicit amount is allowed, a
      // larger one is not — a request must never exceed the balance behind it.
      const asked = body.amount === undefined || body.amount === null || body.amount === ""
        ? outstanding
        : Number(body.amount);
      if (!Number.isFinite(asked) || asked <= 0) return json(400, { error: "amount must be greater than zero" });
      if (asked - outstanding > 0.005) {
        return json(400, { error: `You can request at most ${outstanding} ${currency}.` });
      }

      if (pendingRequest(store, currency)) {
        return json(409, { error: `A ${currency} payout request is already pending.` });
      }

      const entry = {
        id: `pr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        currency,
        amount: Math.round(asked * 100) / 100,
        at: Date.now(),
        by: az.actor || "",
        note: String(body.note || "").slice(0, 200),
        status: "pending",
      };
      (x.requests ||= {});
      (x.requests[store] ||= []).push(entry);
      setPayouts(x);
      console.log(`payout requested: ${store} ${entry.amount} ${currency} by ${entry.by}`);
      json(200, { ok: true, request: entry, requests: payoutRequests(store) });
    });
    return;
  }
  // Creator payout method — save/replace it (bank or crypto).
  if (p.endsWith("/_push/market/payout/method") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      const store = slug(body.store || "");
      const az = await verifyOwnership(req.headers["authorization"], store);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const type = body.type === "crypto" ? "crypto" : body.type === "bank" ? "bank" : "";
      const f = (body.fields && typeof body.fields === "object") ? body.fields : {};
      const S = (k) => String(f[k] || "").trim().slice(0, 120);
      let fields, label;
      if (type === "bank") {
        const accountName = S("accountName"), bankName = S("bankName"), accountNumber = S("accountNumber"), iban = S("iban");
        if (!accountName || !bankName || !(accountNumber || iban)) return json(400, { error: "bank payout needs account name, bank name, and an account number or IBAN" });
        fields = { accountName, bankName, accountNumber, iban, swift: S("swift"), country: S("country") };
        const tail = (accountNumber || iban).replace(/\s+/g, "").slice(-4);
        label = `${bankName} ••••${tail}`;
      } else if (type === "crypto") {
        const network = S("network"), address = S("address");
        if (!network || !address) return json(400, { error: "crypto payout needs a network and a wallet address" });
        fields = { network, address };
        label = `${network} ${address.slice(0, 6)}…${address.slice(-4)}`;
      } else {
        return json(400, { error: "payout type must be 'bank' or 'crypto'" });
      }
      const x = getPayouts();
      x.methods[store] = { type, fields, label, updatedAt: Date.now() };
      setPayouts(x);
      json(200, { ok: true, method: x.methods[store] });
    });
    return;
  }
  // Admin: every store that has earned, with what it's owed + its payout method.
  if (p.endsWith("/_push/market/admin/payouts") && req.method === "GET") {
    // Identity, not store ownership. This lists what EVERY creator on the
    // platform is owed; making it depend on a store the admin happens to staff
    // gated a platform-wide view behind an unrelated tenant, and refused
    // outright (400 "no store") for an admin whose session carried none.
    // `isAdmin` is still the real gate, and it is unchanged.
    authorizeAdmin(req, u.searchParams.get("actor")).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const m = getMarket();
      const stores = [...new Set(Object.values(m.themes).map((e) => slug(e.sourceStore || "")).filter(Boolean))];
      const payouts = getPayouts();
      const rows = stores.map((s) => ({
        store: s,
        owed: owedByStore(s),
        method: payouts.methods[s] || null,
        paidHistory: payouts.paid[s] || [],
        requests: (payouts.requests || {})[s] || [],
        author: (Object.values(m.themes).find((e) => slug(e.sourceStore || "") === s) || {}).author || "",
      })).filter((r) => r.owed.some((o) => o.net > 0));
      json(200, { rows, platformFeePct: PLATFORM_FEE_PCT });
    });
    return;
  }
  // Admin: record an out-of-band payout to a store (reduces what it's owed).
  if (p.endsWith("/_push/market/admin/payouts/mark") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      // Same reasoning as the GET: `body.store` was the caller's own store and
      // had nothing to do with `target`, the store being paid.
      const az = await authorizeAdmin(req, body.actor_email);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const target = slug(body.target || "");
      const currency = String(body.currency || "USD").toUpperCase().slice(0, 8);
      const amount = Number(body.amount);
      if (!target) return json(400, { error: "target store is required" });
      if (!Number.isFinite(amount) || amount <= 0) return json(400, { error: "amount must be > 0" });
      const x = getPayouts();
      (x.paid[target] ||= []).push({ currency, amount: Math.round(amount * 100) / 100, at: Date.now(), by: az.actor, note: String(body.note || "").slice(0, 200) });
      // Close whatever request this payment answers, so the creator's page stops
      // saying "pending" the moment the money is recorded as sent.
      settleRequests(x, target, currency, amount, az.actor);
      setPayouts(x);
      json(200, { ok: true, owed: owedByStore(target) });
    });
    return;
  }
  // Platform analytics — marketplace-wide totals (admin only). Templates by type,
  // installs, sales + gross/fee revenue by currency, creators, top templates.
  if (p.endsWith("/_push/market/admin/analytics") && req.method === "GET") {
    // Marketplace-wide totals — same store-vs-identity fix as the payouts above.
    authorizeAdmin(req, u.searchParams.get("actor")).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const m = getMarket();
      const licenses = Object.values(getLicenses().keys).filter((l) => !l.revoked);
      const round2 = (n) => Math.round(n * 100) / 100;
      const byType = { code: 0, builder: 0 };
      const revenue = {};
      const creators = new Set();
      let installs = 0;
      const perTemplate = [];
      for (const [sl, e] of Object.entries(m.themes)) {
        byType[e.type === "builder" ? "builder" : "code"]++;
        if (e.sourceStore) creators.add(slug(e.sourceStore));
        const ins = (e.versions || []).reduce((n, v) => n + (v.installs || 0), 0);
        installs += ins;
        const price = Number(e.price) > 0 ? Number(e.price) : 0;
        const currency = e.currency || "USD";
        const sales = price > 0 ? licenses.filter((l) => l.theme === sl).length : 0;
        const gross = round2(price * sales);
        if (sales > 0) {
          const t = (revenue[currency] ||= { currency, sales: 0, gross: 0, fee: 0 });
          t.sales += sales; t.gross = round2(t.gross + gross); t.fee = round2(t.fee + gross * PLATFORM_FEE_PCT / 100);
        }
        perTemplate.push({ slug: sl, name: e.name || sl, type: e.type || "code", installs: ins, sales, gross, currency });
      }
      json(200, {
        templates: perTemplate.length, byType, installs, creators: creators.size,
        revenue: Object.values(revenue), platformFeePct: PLATFORM_FEE_PCT,
        topByInstalls: [...perTemplate].sort((a, b) => b.installs - a.installs).slice(0, 10),
        topByRevenue: perTemplate.filter((t) => t.sales > 0).sort((a, b) => b.gross - a.gross).slice(0, 10),
      });
    });
    return;
  }
  // Moderation queue — builder listings awaiting review (admin only).
  if (p.endsWith("/_push/market/admin/review/queue") && req.method === "GET") {
    // Reviewing the public catalogue is a platform job, not a store one — the
    // same store-vs-identity fix already applied to payouts and analytics. It
    // also lets the operator console reach this with its service key.
    authorizeAdmin(req, u.searchParams.get("actor")).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const m = getMarket();
      const pending = Object.entries(m.themes)
        .filter(([, e]) => e.status === "submitted")
        .map(([sl, e]) => ({
          slug: sl, name: e.name || sl, type: e.type || "code", author: e.author || "",
          creatorEmail: e.creatorEmail || "", price: Number(e.price) > 0 ? Number(e.price) : 0,
          currency: e.currency || "USD", category: e.category || "", tags: e.tags || [],
          coverImage: coverUrl(sl), submitted: (e.versions || [])[(e.versions || []).length - 1]?.published || 0,
        }))
        .sort((a, b) => b.submitted - a.submitted);
      json(200, { pending });
    });
    return;
  }
  // Approve / reject a listing (admin only). Approved → public; rejected → hidden.
  if (p.endsWith("/_push/market/admin/review") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      const az = await authorizeAdmin(req, body.actor_email);
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail });
      const theme = slug(body.theme || "");
      const action = String(body.action || "");
      if (action !== "approve" && action !== "reject") return json(400, { error: "action must be approve or reject" });
      const m = getMarket();
      const e = m.themes[theme];
      if (!e) return json(404, { error: "no such listing" });
      e.status = action === "approve" ? "approved" : "rejected";
      // Approval attaches to a VERSION, not to the listing. Promoting it here
      // is what puts the reviewed code in front of buyers; until this line
      // runs, the catalogue is still serving the previously approved one.
      if (action === "approve") e.approvedVersion = e.latest;
      // A decision with no decider is not a review. Kept on the listing so the
      // queue can show who cleared it and when.
      e.reviewedAt = Date.now();
      e.reviewedBy = az.actor || "";
      if (action === "reject") e.reviewNote = String(body.note || "").slice(0, 300);
      setMarket(m);
      console.log(`listing ${action}d: ${theme} by ${e.reviewedBy}`);
      json(200, { ok: true, theme, status: e.status });
    });
    return;
  }
  // Stripe webhook — the source of truth: issues a license on a completed payment
  // (survives the buyer closing the tab) and revokes on refund/dispute. Disabled
  // (400) until KURUMERA_STRIPE_WEBHOOK_SECRET is configured, so it ships inert.
  if (p.endsWith("/_push/market/webhook") && req.method === "POST") {
    readBody().then((buf) => {
      const raw = buf.toString("utf8");
      if (!verifyStripeSig(raw, req.headers["stripe-signature"])) return json(400, { error: "invalid signature" });
      let evt = {}; try { evt = JSON.parse(raw); } catch { return json(400, { error: "bad json" }); }
      try {
        const obj = evt.data && evt.data.object;
        if (evt.type === "checkout.session.completed" && obj && obj.payment_status === "paid") {
          const theme = slug((obj.metadata && obj.metadata.theme) || "");
          if (theme) licenseForSession(theme, obj.customer_email || (obj.customer_details && obj.customer_details.email) || "", obj.id, obj.payment_intent || "");
        } else if ((evt.type === "charge.refunded" || evt.type === "charge.dispute.created") && obj && obj.payment_intent) {
          const n = revokeLicenses((r) => r.pi && r.pi === obj.payment_intent, evt.type);
          if (n) console.log(`revoked ${n} license(s) for ${evt.type} pi=${obj.payment_intent}`);
          // Reverse the creator's payout (destination transfer) on a FULL refund or a
          // dispute, so a refunded sale un-pays the creator. Idempotent: an already-
          // reversed transfer (e.g. dashboard refund with reverse_transfer) errors
          // benignly. Partial refunds are left for manual handling.
          const fullRefund = evt.type !== "charge.refunded" || (obj.amount && obj.amount_refunded >= obj.amount);
          const tid = obj.transfer ? (typeof obj.transfer === "string" ? obj.transfer : obj.transfer.id || "") : "";
          if (tid && fullRefund && STRIPE_SECRET) {
            stripe(`/transfers/${tid}/reversals`, "POST", {})
              .then(() => console.log(`reversed transfer ${tid} for ${evt.type}`))
              .catch((e) => console.log(`transfer reversal ${tid} skipped: ${e?.message}`));
          }
        }
      } catch (e) { console.error(`webhook ${evt.type}: ${e?.message}`); }
      json(200, { received: true });   // always ack so Stripe doesn't retry-storm
    });
    return;
  }
  // Stripe success redirect — verify payment, issue a license, show it.
  if (p.endsWith("/_push/market/complete") && req.method === "GET") {
    const sid = u.searchParams.get("session_id") || "";
    (async () => {
      try {
        if (!STRIPE_SECRET || !sid) throw new Error("missing session");
        const sess = await stripe(`/checkout/sessions/${encodeURIComponent(sid)}`, "GET");
        if (sess.payment_status !== "paid") throw new Error("payment not completed");
        const theme = slug((sess.metadata && sess.metadata.theme) || "");
        const key = licenseForSession(theme, sess.customer_email || (sess.customer_details && sess.customer_details.email) || "", sid, sess.payment_intent || "");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(licenseHtml(theme, key));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<body style="font-family:system-ui;padding:40px;max-width:520px;margin:auto"><h2>Purchase couldn't be verified</h2><p style="color:#586964">${e.message || ""}</p><p><a href="/marketplace">Back to the marketplace</a></p></body>`);
      }
    })();
    return;
  }
  // JSON variant for the marketplace app's branded success page: verify the paid
  // session, idempotently issue the license, and return the key + install command.
  if (p.endsWith("/_push/market/license") && req.method === "GET") {
    const sid = u.searchParams.get("session_id") || "";
    (async () => {
      try {
        if (!STRIPE_SECRET || !sid) return json(400, { ok: false, error: "missing session" });
        const sess = await stripe(`/checkout/sessions/${encodeURIComponent(sid)}`, "GET");
        if (sess.payment_status !== "paid") return json(402, { ok: false, error: "payment not completed" });
        const theme = slug((sess.metadata && sess.metadata.theme) || "");
        const key = licenseForSession(theme, sess.customer_email || (sess.customer_details && sess.customer_details.email) || "", sid, sess.payment_intent || "");
        const e = getMarket().themes[theme];
        json(200, { ok: true, theme, name: (e && e.name) || theme, key, email: sess.customer_email || (sess.customer_details && sess.customer_details.email) || "" });
      } catch (e) { json(400, { ok: false, error: e.message || "could not verify purchase" }); }
    })();
    return;
  }
  // Clone-to-edit: stream a marketplace theme's SOURCE as a tarball (no runtime
  // artifacts) so a developer can `curl … | tar xz` it, edit, and re-publish.
  if (p.endsWith("/_push/market/source") && req.method === "GET") {
    const t = slug(u.searchParams.get("theme") || "");
    const e = getMarket().themes[t];
    if (!e) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end(`no marketplace theme "${t}"`); }
    if (!ownsTheme(t, u.searchParams.get("license") || "")) {
      res.writeHead(402, { "Content-Type": "text/plain" });
      return res.end(`"${e.name || t}" is a paid theme — buy it, then clone with ?license=<key>`);
    }
    const raw = u.searchParams.get("version");
    const ver = raw && raw !== "latest" ? String(raw).replace(/[^a-zA-Z0-9._-]/g, "") : servedVersion(e);
    const dir = marketDir(t, ver);
    if (!existsSync(dir)) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end(`${t}@${ver} not found`); }
    logSourcePull(t, ver, u.searchParams.get("license") || "", clientIp(req));
    res.writeHead(200, { "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${t}-${ver}.tar.gz"` });
    const tar = spawn("tar", ["-czf", "-", "-C", dir,
      "--exclude=node_modules", "--exclude=.next", "--exclude=.git", "--exclude=dist",
      "--exclude=.turbo", "--exclude=.npm", "--exclude=.cache",
      ...ENV_FILES.map((f) => `--exclude=./${f}`), "."],
      { stdio: ["ignore", "pipe", "ignore"] });
    tar.stdout.pipe(res);
    tar.on("error", () => { try { res.end(); } catch { /* */ } });
    req.on("close", () => { try { tar.kill(); } catch { /* */ } });
    return;
  }
  if (p.endsWith("/_push/market/publish") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      const s = slug(body.store);
      const az = await authorizeMutation(req, s, body.actor_email, "market_publish");   // trusted service key (dashboard) or dev CLI bearer
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      // az.actor, never body.creatorEmail: the publisher is who authenticated,
      // not who the request claims to be.
      const r = await publishToMarket(s, { ...body, creatorEmail: az.actor });
      // Capture a cover here TOO, not just on the builder-design path below.
      //
      // captureCover was wired only to /publish-design, so every CODE theme —
      // which is currently the entire public catalogue — shipped with
      // coverImage:"" forever. The marketplace then had no image to show and
      // fell back to framing the live theme in an iframe on every card, which
      // is why its home page mounts 16 cross-origin iframes, several of the
      // same theme. The capture pipeline itself was never broken: run by hand
      // it succeeds in ~20s and produces a 64 KB jpg.
      //
      // Same contract as the builder path: fire-and-forget, never blocks or
      // fails a publish, and a missing cover still falls back to the iframe.
      if (r && r.ok !== false) {
        try { captureCover(r.theme || body.theme || s); } catch { /* cover is best-effort */ }
      }
      json(r.ok === false ? (r.status || 400) : 200, r);
    });
    return;
  }
  // Publish a visual builder design (JSON package) as a type=builder listing.
  if (p.endsWith("/_push/market/publish-design") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { return json(400, { error: "bad json" }); }
      const s = slug(body.store || "");
      const az = await authorizeMutation(req, s, body.actor_email);   // creator JWT or trusted service key
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const perr = validateDesignPackage(body.pkg);
      if (perr) return json(400, { error: perr });
      const r = publishDesignToMarket(s, body.pkg, { ...body, author: body.author || az.actor, creatorEmail: az.actor });
      if (r && r.ok !== false && r.theme) { try { captureCover(r.theme); } catch { /* cover is best-effort */ } }
      json(r.ok === false ? (r.status || 400) : 200, r);
    });
    return;
  }
  if (p.endsWith("/_push/market/install") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      if (!body.theme) return json(400, { error: "theme is required" });
      const s = slug(body.store);
      const az = await authorizeMutation(req, s, body.actor_email, "market_install");   // merchant (backend) or dev (CLI)
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      const r = await installFromMarket(s, body.theme, body.version, az.actor, body.license);
      json(r.ok === false ? (r.status || 400) : 200, { ...r, stores: livePublishedStores() });
    });
    return;
  }

  if (p.endsWith("/_push/push") && req.method === "POST") {
    const s = slug(req.headers["x-kurumera-store"] || "");
    verifyOwnership(req.headers["authorization"], s, "push").then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
      if (building.has(s)) return json(409, { error: "a build is already in progress for this store" });
      readBody(MAX_PUSH_BYTES).then((buf) => { json(200, { id: "queued", status: "building" }); buildVersion(s, buf, az.actor); });
    });
    return;
  }

  // Platform admin only (the service key or an admin's token): which live
  // stores serve a Next.js below the security floor (GET, read-only), and
  // moving one store onto it (POST {store, actor_email}). See refloorStore and
  // ops/next-floor.sh. A POST holds the request open for the whole rebuild.
  if (p.endsWith("/_push/admin/next-floor") && req.method === "GET") {
    authorizeAdmin(req).then((az) => {
      if (!az.ok) return json(az.status || 403, { error: az.error });
      json(200, nextFloorReport());
    });
    return;
  }
  if (p.endsWith("/_push/admin/next-floor") && req.method === "POST") {
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      const az = await authorizeAdmin(req, body.actor_email);
      if (!az.ok) return json(az.status || 403, { error: az.error });
      // Who ran it goes into the store's theme history: a person, not "operator console".
      if (!String(az.actor || "").includes("@")) return json(400, { error: "actor_email required: the person running this" });
      const r = await refloorStore(body.store, az.actor);
      json(r.status || (r.ok === false ? 400 : 200), { store: slug(body.store), ...r });
    });
    return;
  }

  // Backend only (the service key, never a CLI session): the store is being
  // deleted for good. See forgetStore().
  if (p.endsWith("/_push/forget") && req.method === "POST") {
    if (!isService(req)) return json(403, { error: "service key required" });
    readBody().then(async (buf) => {
      let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
      const r = await forgetStore(body.store, body.actor_email);
      json(r.status || (r.ok === false ? 400 : 200), { store: slug(body.store), ...r });
    });
    return;
  }

  for (const [suffix, fn, action] of [
    ["/_push/publish", publishStore, "publish"],
    ["/_push/rollback", rollbackStore, "rollback"],
    ["/_push/unpublish", unpublishStore, "unpublish"],
  ]) {
    if (p.endsWith(suffix) && req.method === "POST") {
      readBody().then(async (buf) => {
        let body = {}; try { body = JSON.parse(buf.toString() || "{}"); } catch { /* */ }
        const s = slug(body.store);
        // publish/rollback/unpublish are exactly scopes.DESTRUCTIVE_THEME_ACTIONS
        // on the backend — confirm is forwarded unconditionally when the CLI
        // sent it; the trusted service key (backend control plane) path never
        // needs it (authorizeMutation short-circuits before this reaches
        // ThemeAuthzView at all for that caller).
        const az = await authorizeMutation(req, s, body.actor_email, action, body.confirm === true);
        if (!az.ok) return json(az.status || 403, { error: az.error, detail: az.detail, required_scope: az.requiredScope });
        // `version`, when present, only means anything to rollbackStore (explicit
        // `theme rollback --version`/`theme activate --version`) — publishStore
        // and unpublishStore simply ignore the extra argument.
        const r = await fn(s, az.actor, body.version);
        // r.status wins whenever the callee set one explicitly (e.g. 202 for
        // "rebuilding, not done yet" on an ok:true result) — every existing
        // ok:true result leaves .status unset, so this changes nothing for them.
        json(r.status || (r.ok === false ? 400 : 200), { store: s, ...r, stores: livePublishedStores() });
      });
      return;
    }
  }

  // ── Marketplace live preview: ?market=<theme> renders the theme (against a
  //    demo store) so shoppers see it live before installing. Sticky via cookie
  //    + Referer so the theme's absolute /_next/* assets hit the same container.
  //    Explicit ?store below wins and clears the market cookie. ────────────────
  const qMarket = slug(u.searchParams.get("market") || "");
  const qStore = slug(u.searchParams.get("store") || "");

  // ── Front door ─────────────────────────────────────────────────────────────
  // A preview sets `kurumera_store` (or `kurumera_market`) so that links inside
  // it keep resolving without ?store=. That cookie is a session cookie, and a
  // browser that restores its session keeps it indefinitely — so typing
  // themekit.kurumera.com weeks later opened whichever shop was last previewed,
  // with nothing on screen to say why. Reported exactly that way.
  //
  // The browser already says which case this is. `Sec-Fetch-Site: same-origin`
  // is a navigation from a page on this host — the store's own Home link
  // inside a preview — and must keep reaching the store. Anything else (typed,
  // bookmarked, linked from elsewhere, or a client too old to send the header)
  // is someone arriving at the front door, and gets the landing page.
  if (p === "/" && !qStore && !qMarket && (req.method === "GET" || req.method === "HEAD")
      && req.headers["sec-fetch-site"] !== "same-origin") {
    if (serveLanding(res)) return;
  }
  const mkt = qMarket || (!qStore && (cookieMarket(req) || marketFromReferer(req)));

  /*
   * Every page proxied below is a COPY: a store's preview (often a version that
   * is not even published) or a marketplace theme on demo data. Google indexed
   * those copies — "Roasted Flax Seeds | The Plants Mall" was a search result
   * at themekit.kurumera.com/products/…, not at theplantsmall.com, though the
   * page's canonical link names theplantsmall.com. A canonical is only a hint;
   * this header is an instruction, and it is what makes Google drop the copy
   * and keep the store's own address. The landing page above is not a copy
   * and stays indexable.
   */
  const PREVIEW_ROBOTS = "noindex, nofollow";

  /*
   * A builder design is not a code theme: it has no artifact and no container,
   * so there is nothing here to start. Without this branch it fell through to
   * the proxy below, failed, and was reported as a cold start -- leaving the
   * visitor on "Warming up the ... preview" refreshing every two seconds
   * forever. An endless wait is a worse answer than an error, because nothing
   * about it ever tells you to stop waiting.
   *
   * The marketplace itself already routes these correctly (`livePreviewUrl`
   * sends type=builder to the builder app). This only catches the links that
   * do not come from it: hand-typed URLs, and anything saved before a listing
   * was republished as a builder design.
   */
  if (mkt && (getMarket().themes[mkt] || {}).type === "builder") {
    res.writeHead(302, { Location: `${BUILDER_ORIGIN}/market-preview/${encodeURIComponent(mkt)}`, "Cache-Control": "no-store" });
    return res.end();
  }

  if (mkt && getMarket().themes[mkt]) {
    wakeMarketPreview(mkt).finally(() => {
      const preq = http.request(
        { hostname: marketName(mkt), port: 3000, path: req.url, method: req.method,
          headers: { ...req.headers, host: `${marketDemo(mkt)}.kurumera.com` } },
        (pr) => {
          const cookies = [].concat(pr.headers["set-cookie"] || []);
          if (qMarket) cookies.push(`kurumera_market=${encodeURIComponent(mkt)}; Path=/; SameSite=Lax`);
          const h = { ...pr.headers, "x-robots-tag": PREVIEW_ROBOTS }; if (cookies.length) h["set-cookie"] = cookies;
          res.writeHead(pr.statusCode || 502, h);
          pr.pipe(res);
        },
      );
      // Cold start (scale-to-zero): the container is booting. Auto-refresh so an
      // embedded preview iframe heals itself once the theme is ready.
      preq.on("error", () => {
        res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Retry-After": "2" });
        res.end(`<!doctype html><meta http-equiv="refresh" content="2"><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#586964;background:#F5F7F6"><p>Warming up the “${mkt}” preview…</p></body>`);
      });
      req.pipe(preq);
    });
    return;
  }

  // ── PREVIEW proxy (store+version scoped, wake-on-request) ──────────────────
  const s = qStore || slug(cookieStore(req));
  if (!s) {
    // No store to preview. The root is the framework's front door — serve the
    // landing page rather than the 400 dead end this used to be. Any other
    // path still answers 400, because it was asking for a store's page.
    if (p === "/" && serveLanding(res)) return;
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
    return res.end("<h1>Add ?store=&lt;slug&gt;, or start at <a href='/'>the framework home</a>.</h1>");
  }
  // `woke` distinguishes the two failures that were previously identical: a
  // container that is booting (true) from a store that was never built (false).
  wakePreview(s).catch(() => false).then((woke) => {
    const preq = http.request(
      { hostname: previewName(s), port: 3000, path: req.url, method: req.method, headers: { ...req.headers, host: `${s}.kurumera.com` } },
      (pr) => {
        const cookies = [].concat(pr.headers["set-cookie"] || []);
        if (qStore) cookies.push("kurumera_market=; Path=/; Max-Age=0");   // leaving any market preview
        const h = { ...pr.headers, "x-robots-tag": PREVIEW_ROBOTS }; if (cookies.length) h["set-cookie"] = cookies;
        res.writeHead(pr.statusCode || 502, h);
        pr.pipe(res);
      },
    );

    /*
     * This used to be a flat `502` carrying an explanatory <h1>.
     *
     * Nobody ever read that <h1>. Cloudflare intercepts a 502 from the origin
     * and serves its OWN "Bad gateway / Host Error" page instead, so the one
     * useful sentence was thrown away at the edge and every visitor -- whatever
     * had actually gone wrong -- saw the site itself appear to be down. It also
     * poisoned the marketplace: cover screenshots are captured by loading the
     * preview, so listings ended up with Cloudflare's error page baked in as
     * their artwork.
     *
     * So: never 502 here. Three distinct outcomes, three honest answers.
     */
    preq.on("error", () => {
      // 1. Right name, wrong parameter. `?store=` addresses a merchant's own
      //    pushed theme; `?market=` addresses a marketplace listing. The two
      //    namespaces overlap, so a listing slug asked for as a store is a
      //    typo with an obvious intent -- serve what they meant.
      if (getMarket().themes[s]) {
        res.writeHead(302, { Location: `/?market=${encodeURIComponent(s)}`, "Cache-Control": "no-store" });
        return res.end();
      }

      // 2. The store exists and its container is still coming up. Same
      //    treatment as the market path: refresh until it answers, so an
      //    embedded iframe heals itself instead of needing a human.
      if (woke) {
        res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Retry-After": "2", "Cache-Control": "no-store" });
        return res.end(`<!doctype html><meta http-equiv="refresh" content="2"><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#586964;background:#F5F7F6"><p>Warming up the &ldquo;${esc(s)}&rdquo; preview&hellip;</p></body>`);
      }

      // 3. There is genuinely no such store. 404, and say so in words a person
      //    can act on rather than a gateway error they cannot.
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>No preview for ${esc(s)}</title><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#1f2a27;background:#F5F7F6"><main style="max-width:32rem;padding:2rem;text-align:center"><h1 style="font-size:1.35rem;margin:0 0 .6rem">No preview for &ldquo;${esc(s)}&rdquo;</h1><p style="margin:0 0 1.2rem;color:#586964;line-height:1.55">Nothing has been published to this store yet. Run <code style="background:#e6ebe9;padding:.15em .4em;border-radius:4px">kurumera theme push</code> from your theme, or browse the marketplace for one to start from.</p><a href="https://marketplace.kurumera.com" style="display:inline-block;background:#1f2a27;color:#fff;text-decoration:none;font-weight:600;padding:.6rem 1.1rem;border-radius:8px">Browse themes</a></main></body>`);
    });
    req.pipe(preq);
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`kurumera push-service (per-store) on :${PORT}`));

// Periodic reconciliation: self-heal live containers + converge the DB. Runs a
// few seconds after boot (heal anything that died while we were down), then on an
// interval. Best-effort — never throws into the loop.
const RECONCILE_MS = Number(process.env.KURUMERA_RECONCILE_MS || 5 * 60 * 1000);
const kickReconcile = () => {
  reconcile().then(
    (r) => { if (r.healed?.length) console.log("reconcile healed:", JSON.stringify(r.healed)); },
    (e) => console.error("reconcile failed:", e?.message || e),
  );
  reap().catch((e) => console.error("reap failed:", e?.message || e));   // scale idle stores to zero
};
setTimeout(kickReconcile, 15 * 1000);
setInterval(kickReconcile, RECONCILE_MS);

// Heartbeat: tell the control plane this host is alive + how many stores it runs.
// Faster than reconcile so a dead host is detected within ~90s (3 missed beats).
const HEARTBEAT_MS = Number(process.env.KURUMERA_HEARTBEAT_MS || 30 * 1000);
const beat = () => {
  const st = getState();
  const stores_count = Object.values(st.stores).filter((r) => r.live).length;
  return control("host/heartbeat", { host: HOST_NAME, stores_count, meta: { reconcile_ms: RECONCILE_MS } });
};
setTimeout(beat, 3 * 1000);
setInterval(beat, HEARTBEAT_MS);
