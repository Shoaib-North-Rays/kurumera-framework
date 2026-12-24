# Building a Kurumera store with the CLI (full-control / code path)

> **Which package?** The CLI is the npm package `@kurumera/cli`. Run any command
> below as `npx @kurumera/cli@latest <command>` (no install step), or install it
> once with `npm i -g @kurumera/cli` and type `kurumera <command>`. The PyPI
> package `kurumera` is a different product (the Python SDK for store tools) and
> has no theme commands: do not `pip install` it for theme work.

This is the guide for the **second** way to build a Kurumera store: a real
Next.js codebase, scaffolded and deployed with the `kurumera` CLI — full
control over markup, components, and logic, as opposed to the visual
drag-and-drop builder (JSON page documents, edited through MCP tools like
`generate_site`/`apply_page_edits`).

**Use this path when the merchant wants:** custom layouts or interactions the
builder's component set can't express, a developer/agent-owned codebase they
can extend indefinitely, or to build a theme to sell on the Kurumera
marketplace. **Use the visual builder instead when:** the merchant wants to
self-edit pages by hand later with no code, or just wants something live fast
from a small set of proven sections.

If you're an AI agent and it's not obvious which the user wants, ask them —
in one sentence: *"Do you want a drag-and-drop site you (or the merchant) can
keep editing visually, or a real codebase with full control that a developer
maintains?"* Don't guess silently; the two paths produce different, largely
non-interchangeable artifacts (`StoreTheme.mode` is `builder` or `code`,
all-or-nothing per store).

Auth is a separate concern with its own doc — **read `AUTHENTICATION.md`
first** if the agent isn't already signed in. Everything below assumes
`kurumera stores list` already succeeds.

## The end-to-end workflow

```bash
kurumera theme init my-store        # scaffold from the base theme
cd my-store
npm install
kurumera theme dev --store <slug>   # run against the store's REAL live data, http://localhost:3000
# … edit the code …
kurumera theme check                # validate before pushing — fix any ✗ errors
kurumera theme push                 # upload; the platform builds it; blocks until built or ~10min timeout
kurumera theme preview --store <slug>   # optional — opens the built, unpublished preview
kurumera theme publish --store <slug> --yes   # make it the store's LIVE theme: ask the merchant first (step 7)
```

Each step in order, in more detail:

### 1. `kurumera theme init <name>`

Copies the base theme template into `./<name>` and renames `package.json`.
Prints the exact next steps (`cd`, `npm install`, `theme dev`) — no other
setup is needed. Run this once per project, not per session.

### 2. `kurumera theme dev --store <slug>`

Runs `next dev` against the **real, live data** of an existing store (its
actual products, collections, branding) — not a mock. Auto-installs
`node_modules` on first run if missing. Sets `KURUMERA_TENANT=<slug>` (or
`KURUMERA_STOREFRONT_TOKEN` if `--token` is passed) and `KURUMERA_API_URL` on
the child process automatically — you don't need to hand-write a `.env.local`
for this step. Serves at `http://localhost:3000`.

If `--store` is omitted, it falls back to the default store from
`kurumera login`. If the agent has shell access but no browser, it still
can't *see* the rendered page — read the component/section source instead of
trying to visually inspect `localhost:3000`, or ask the human to look.

**Auto-save while you edit.** `theme dev` also checkpoints the working
directory in the background every few minutes (an inert, disaster-recovery-
only snapshot — never a build, never a version, never anything that could go
live). This exists specifically for you, the agent: if your workspace/sandbox
is destroyed mid-session **before you've ever run a successful `theme push`**,
the edits would otherwise be gone with zero recovery — `theme push`'s own
permanent source retention only kicks in *after* a push succeeds at least
once. If that happens, recover with:
```bash
kurumera theme checkpoint restore --store <slug>
```
(`kurumera theme checkpoint status --store <slug>` checks whether one exists
and how recent it is, without downloading it.) Still push for real as soon as
a change is worth keeping — a checkpoint is a safety net, not a substitute
for `theme push`'s permanent, immutable retention.

### 3. Editing the theme

The scaffolded project (from `base-theme/`) has this shape:

```
theme.config.ts        theme manifest — name/version/routes/settings (see below)
middleware.ts           resolves the store from the request host/?store=
app/
  layout.tsx             root layout — exports metadata (SEO), renders Header/Footer
  page.tsx                home
  products/[handle]/     PDP — required route
  collections/[handle]/  PLP — required route
  cart/                   required route
  search/                 required route
  pages/[handle]/         CMS page template — required route
  not-found.tsx           custom 404 (optional but recommended)
components/              Header, Footer, ProductCard, AddToCart, Price, CartCount,
                          AnnouncementBar, MobileMenu, Newsletter, Icon
sections/                FeaturedCollections, FeaturedProducts, ValueProps
lib/
  kurumera.ts             getStore() — builds the per-request SDK client (below)
  settings.ts             ThemeSettings type + defaults — the merchant-editable surface
  demo-fetch.ts            mock data client, active only when KURUMERA_DEMO=1
  cart-client.ts          client-side cart hook/state
```

**The required routes are load-bearing** — `theme check` fails the push if
any of `app/page.tsx`, `app/products/[handle]/page.tsx`,
`app/collections/[handle]/page.tsx`, `app/cart/page.tsx`,
`app/search/page.tsx`, `app/pages/[handle]/page.tsx` are missing. Renaming or
removing them (rather than editing their contents) breaks the theme.

**Reading store data — always through `lib/kurumera.ts`'s `getStore()`**,
never a hand-rolled `fetch`:

```ts
import { getStore } from "@/lib/kurumera";

const kurumera = await getStore();
const products = await kurumera.products.list({ limit: 12 });
const product  = await kurumera.products.getByHandle(handle);
const bestSellers = await kurumera.products.bestSellers();
const deals    = await kurumera.products.deals();
const collections = await kurumera.collections.list();
const collection  = await kurumera.collections.getByHandle(handle);
const bySlot   = await kurumera.collections.getBySlot("featured");
const results  = await kurumera.search.query(q);           // → { query, limit, products, collections }
const page     = await kurumera.pages.getByHandle(handle);   // CMS page
const menus    = await kurumera.navigation.all();             // → Record<handle, Menu>
const config   = await kurumera.config.get();                 // branding, contact, SEO defaults
```

Cart is a separate client-side surface (`kurumera.cart.create/get/addLine/
updateLine/...` — POST/GET/PATCH/DELETE on `/cart/<token>/...`); see
`lib/cart-client.ts` for the existing hook pattern to extend rather than
re-plumbing it.

**Merchant-editable presentation** lives in `lib/settings.ts`'s
`ThemeSettings` (colors, fonts, logo, announcement bar, hero copy/CTAs, value
props, featured-section titles) — populated from `ShopSettings.theme` via
`getStoreConfig()`, always filled with defaults so an uncustomized store
renders exactly like the template. Read settings through this module, don't
duplicate the merge/defaulting logic.

**Arbitrary editable content — `@kurumera/editable`.** `ThemeSettings` above
covers one FIXED, built-in set of fields. For anything else — a testimonial
list, a CMS-style block of copy on a custom page, an about-page hero — wrap
it in a component from `@kurumera/editable` instead of hand-writing it:

```tsx
import { EditableText, EditableImage, EditableRepeater } from "@kurumera/editable";

<EditableText field="about.heading" defaultValue="Our story" as="h1" />
<EditableImage field="about.heroImage" defaultSrc="/img/about.jpg" defaultAlt="Our team" />

<EditableRepeater
  field="about.testimonials"
  defaultItems={[{ quote: "Great products.", author: "A. Merchant" }]}
  itemDefaults={{ quote: "New testimonial", author: "Customer name" }}
  itemClassName="testimonial-card"
>
  {(item) => (
    <>
      <EditableText field={item.fieldFor("quote")} defaultValue={item.data.quote} />
      <EditableText field={item.fieldFor("author")} defaultValue={item.data.author} as="p" />
    </>
  )}
</EditableRepeater>
```

`field` is any dotted key you choose (`"about.heading"`, not a fixed schema —
`theme.config.ts` doesn't need to declare it). A shopper always gets plain,
semantic markup — no wrapper elements, no hydration, no editor behaviour
(though the editor code itself is still in the route bundle, ~5.5 kB gzipped
and roughly flat however many fields you wrap — see the perf note at the end
of this section); a merchant sees hover/click editing UI ONLY when
viewing the store through the dashboard's "Edit content" screen (a real
draft, autosaved, never live until the merchant clicks Publish there — no
rebuild). This is a **separate system from `ThemeSettings`** — don't wrap a
field that's already driven by `getSettings()` (e.g. don't put
`EditableText` around `hero.title`), or the two will fight over which value
wins. Use `ThemeSettings` for the built-in presentation fields it already
covers; use `@kurumera/editable` for everything else.

Full primitive list: `EditableText`, `EditableRichText`, `EditableImage`,
`EditableBackgroundImage`, `EditableButton`, `EditableLink`, `EditableVideo`,
`EditableSection` (hide/show a whole block), `EditableRepeater`, and
`useEditableField()` (the hook the primitives are built on, for a field
shape none of them cover).

**Importing `useEditableField()`/`EditableProvider` yourself — use
`@kurumera/editable/client`, not the bare package.** The 9 primitives above
(imported from plain `"@kurumera/editable"`) are Server Components that
internally read request headers — fine everywhere you'd normally use them
(page/section files), but if your OWN `"use client"` component imports
`useEditableField` from the bare `"@kurumera/editable"` entry, the build
fails with *"You're importing a component that needs next/headers"* — even
though the hook itself doesn't touch headers, because it'd be reached
through the same module graph as the primitives that do. Import it from the
dedicated client-safe entry instead:
```tsx
"use client";
import { useEditableField } from "@kurumera/editable/client";
```
A plain `import type { ... } from "@kurumera/editable"` (types only, no
runtime import) is always safe from either entry.

A few notes on the less obvious primitives:

```tsx
import { EditableBackgroundImage, EditableButton, EditableVideo } from "@kurumera/editable";

{/* IS the container — not a wrapper around one you'd otherwise write */}
<EditableBackgroundImage field="home.hero.bg" defaultSrc="/img/hero.jpg" className="hero">
  <h1>Welcome</h1>
</EditableBackgroundImage>

<EditableButton field="home.hero.cta" defaultLabel="Shop now" defaultHref="/search" className="btn btn--primary" />

{/* provider is auto-detected from a pasted YouTube/Vimeo URL, or "file" for an upload */}
<EditableVideo field="home.hero.video" defaultSrc="/video/hero.mp4" muted autoPlay loop />
```

`EditableButton` and `EditableLink` share the exact same `{label, href}`
field shape and editing UI — reach for `EditableButton` for a styled CTA,
`EditableLink` for an inline text link; they're kept as separate exports
because they're expected to diverge (e.g. a link-only "open in new tab"
toggle) even though today they're ~identical. `EditableVideo` renders a
plain `<video>` or a plain iframe embed in the live path — native elements,
no player library.

**Worked example in the scaffold:** `sections/Testimonials.tsx` (shipped with
every `theme init`) uses `EditableSection` + `EditableRepeater` +
`EditableText` together on a real, rendered section. Read it and copy the
shape rather than inventing your own.

**Perf note (measured, not theoretical):** wrapping fields puts the editor
leaves' code in that route's client bundle — about **5.5 kB gzipped**, and
roughly flat whether you wrap five fields or fifty. Shoppers download it but
never execute it (no hydration, no listeners, no fetches). This is a Next.js
constraint: a Server Component statically imports its client leaf, and
dynamically importing a Client Component *from* a Server Component is
explicitly unsupported for code splitting. So: wrap what a merchant will
realistically want to edit, and don't blanket-wrap a latency-critical
landing route "just in case."

**Local dev vs. production data:** `getStore()` resolves the tenant from the
request's subdomain (`<slug>.kurumera.com`) in production, or from
`KURUMERA_TENANT`/`KURUMERA_STOREFRONT_TOKEN` env vars for local dev (which
`theme dev` sets for you automatically — see above). If you ever run `next
dev` directly instead of `kurumera theme dev`, or run a **pulled/downloaded**
theme (`theme pull`, or a dashboard download), you must set
`KURUMERA_TENANT=<slug>` in `.env.local` yourself, or you'll hit: *"No store
resolved for this request."* — this is expected, not a bug.

**Styling: Tailwind CSS is built in.** Use utilities in any `className`
(`grid md:grid-cols-3 gap-6 p-8`). The theme's own design lives in
`app/globals.css`; `app/tailwind.css` is imported after it, so a utility wins
over the theme's class on the same element (`className="card p-10"`).
Prefer the store's own design names over fixed colours — they follow what the
merchant sets in the admin customizer:

| Tailwind class | Reads |
|---|---|
| `bg-accent`, `text-accent-ink` | the store's accent colour |
| `text-ink`, `text-muted`, `text-faint`, `text-sale` | text colours |
| `bg-bg`, `bg-paper`, `border-line`, `border-line-strong` | surfaces and borders |
| `font-sans`, `font-display` | the store's body and heading fonts |
| `rounded-store`, `shadow-store`, `shadow-store-lg`, `max-w-store` | corner radius, shadows, page width |

Tailwind's reset (preflight) is off so the base theme's look is unchanged;
add `@import "tailwindcss/preflight.css" layer(base);` as the first line of
`app/tailwind.css` only if you are styling everything from scratch. A theme
created before Tailwind was added gets it with
`kurumera theme upgrade --merge --deps --apply`, then `npm install`.

**Product videos.** `components/ProductGallery.tsx` shows a product's
pictures and videos in the merchant's order, from `product.media` (falling
back to `product.images`). A video shows its cover and a play button; the
provider's player (YouTube no-cookie, Vimeo) loads only when the shopper
presses play, and an uploaded video plays in a `<video>`. Keep it that way if
you restyle it: loading the players with the page costs every visitor
hundreds of KB.

**Subscription plans.** `/plans` (`app/plans/page.tsx` +
`components/PlanPicker.tsx`) lists the store's plans with a month / year
switch and starts checkout on the store's own Stripe through
`kurumera.subscriptions.checkout()` — the theme holds no key. It answers 404
for a store that sells no plans, so it is safe to ship in every theme; the
merchant links to it from their menu. Show a refusal's `detail` as it is —
it is written for the shopper.

A store with its own app can send a signed-in user to `/plans?ref=<signed
reference>`: the page passes it to checkout as `clientReferenceId`, Stripe
keeps it on the session, and the app's own webhook learns which of its users
paid. Only letters, digits and `. _ ~ -` (up to 200) are passed on, so the
app should sign with base64url; anything else is dropped. In the marketplace
preview (`KURUMERA_DEMO=1`) the page shows the plans from `lib/demo-data.ts`
(`demoPlans`) and choosing one says checkout is switched off.

### 4. `kurumera theme check`

Run this before every push — `theme push` runs it too and refuses to upload
on an error. Categories:
**contract** (the six required routes above, a custom 404), **config**
(`theme.config.ts` present with `name`/`version`/`framework: "nextjs"`),
**dependencies** (`@kurumera/storefront` must be present; a server framework,
`next-auth`, database drivers and native packages — `express`, `pg`,
`mongoose`, `puppeteer`, `sharp`, `bcrypt`, etc. — are forbidden; integration
SDKs such as `stripe`, `nodemailer`, `jsonwebtoken` and the AWS SDK are fine),
**security** (no Node built-ins like `fs`/`child_process`/`net`/`http`
imported anywhere, no `eval`/`new Function`),
**commerce** (the PDP should show a price and an add-to-cart control),
**seo** (root layout should export `metadata`), **env** (warns when code
reads a variable no deployed `.env` file sets, when a `"use client"` file
reads a non-`NEXT_PUBLIC_` variable, and when a `NEXT_PUBLIC_` name looks like
a secret; warnings only).

### Connecting your own services (chat widgets, email, payments, …)

A widget that only needs a script tag (Tawk.to, Crisp, Intercom, …) works as a
`next/script` in a component, with its public site ID in a `NEXT_PUBLIC_`
variable.

When a service needs a secret key, put it in `.env.production` (or `.env`) at
the theme root and read it in server code — a route handler under `app/api/`,
a server action (`"use server"`), or a server component:

```ts
// app/api/chat/route.ts
export async function POST(req: Request) {
  const r = await fetch("https://api.example-chat.com/v1/reply", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.CHAT_API_KEY}` },
    body: await req.text(),
  });
  return new Response(r.body, { status: r.status });
}
```

`theme push` uploads the `.env` files Next.js loads in production (`.env`,
`.env.production`, `.env.local`, `.env.production.local`); the platform
builds and runs this store with them. They are never part of the source that
`theme pull` or a dashboard download returns, never copied into a marketplace
listing, and never given to a buyer's store. Anything named `NEXT_PUBLIC_…` is
built into the JavaScript every visitor downloads — never give a secret that
prefix. `.env.local` is uploaded too (Next.js loads it in production), so keep
local-only values in `.env.development.local` instead.

Only `✗` errors block a push; `⚠` warnings are advisory. Fix errors, then
re-run until it prints "✓ theme check passed."

### 5. `kurumera theme push`

Tars the current directory (excluding `node_modules`/`.next`/`.git`/`dist`),
uploads it, and **blocks** (with a spinner) until the platform's build
finishes or ~10 minutes elapse — you'll get a clear "✓ Built" or
"✗ Build failed" before the command returns, so you always know the outcome
before doing anything else. On success it prints the exact next command
(`kurumera theme publish …`). If it times out mid-build it's still running
server-side — `kurumera theme preview` picks up the result.

### 6. `kurumera theme preview --store <slug>` (optional)

Opens the just-built, **unpublished** version rendered against the real
store — useful to sanity-check before going live. Prints the URL either way
(it also tries to open a real browser, which won't do anything useful in a
headless agent sandbox — just relay the printed URL to the human).

### 7. `kurumera theme publish --store <slug> --yes`

Makes the just-pushed build the store's live theme. `--off` reverts the
store to the visual builder instead (an intentional escape hatch — this is
the one operation that crosses back to the other mode).

`publish`, `rollback` and `activate` change what shoppers see, so they ask
first. Without a terminal (an agent sandbox, CI) they refuse unless the
command carries `--yes`: add it only once the human has agreed to go live.
To read a command's options, run `kurumera --help`; `--help` never runs a
command.

## After the store is live

- `kurumera theme rollback --store <slug> [--version <id>] --yes` — restore the
  previous live version, or an exact retained one.
- `kurumera theme activate --store <slug> --version <id> --yes` — make an exact
  version live (works even for a version whose build was pruned from hot
  storage — it rebuilds from the permanently retained source first).
- Both change what shoppers see, so, like `publish`, they ask "y/N" in a
  terminal and refuse without one unless `--yes` is given. Add it only once
  the merchant has agreed.
- `kurumera theme versions --store <slug>` — every retained version, with the
  ids the two commands above expect.
- `kurumera theme pull --store <slug> --version <id> [--out <dir>]` —
  download an exact version's original source to a new folder. Auto-writes
  `.env.local` with `KURUMERA_TENANT=<slug>` so `npm install && npm run dev`
  works immediately. Use this once at least one push succeeded — it's a real,
  permanent, immutable version, unlike a checkpoint.
- `kurumera theme checkpoint restore --store <slug> [--out <dir>]` /
  `kurumera theme checkpoint status --store <slug>` — recover the most recent
  auto-saved in-progress snapshot from `theme dev` (see step 2). Only useful
  for edits that never made it into a real push — once pushed, use
  `theme pull` instead.
- `kurumera theme logs --store <slug>` — latest build log, for debugging a
  failed push.

## Selling the theme (optional)

`kurumera marketplace publish --store <slug>` lists the just-built theme in
the Kurumera marketplace for other merchants to install
(`marketplace install <theme>[@version] --store <slug>`). `marketplace list`/
`info`/`mine`/`update`/`unpublish` manage listings; needs the
`marketplace:publish` scope (see `AUTHENTICATION.md`'s scopes table).

## Common mistakes to avoid

- Don't hand-roll `fetch()` calls to the platform API — always go through
  `getStore()`'s SDK client, or `theme check` will flag the raw import and
  you'll lose the auth/tenant-resolution handling it does for you.
- Don't add a database or a server framework — a theme has no storage of its
  own and Next.js is already the server; `theme check`'s forbidden-dependency
  list catches them. Services you call over HTTP are fine (see "Connecting
  your own services").
- Don't put a secret in a `NEXT_PUBLIC_` variable, or in source code — keep
  it in `.env.production` and read it only in server code.
- Don't skip `theme check` "to save time" — a failing push wastes a full
  build cycle finding out the same thing the local check would have told you
  in seconds.
- Don't publish before previewing at least once if the change is
  non-trivial — `theme preview` costs nothing and catches rendering issues
  before a real customer sees them.
- Don't treat auto-save checkpoints as a substitute for pushing — they're a
  disaster-recovery net for a workspace that dies mid-session, not permanent
  storage. Push real progress as soon as it's worth keeping; a checkpoint can
  be overwritten by the next one and isn't versioned.
- Don't hand-write your own hover/click editing UI for merchant-editable
  copy — wrap the field in `@kurumera/editable`'s `EditableText`/
  `EditableImage`/etc. instead. Writing plain JSX around it (no wrapper) means
  the merchant can never edit it from the dashboard at all — that's the
  system's actual safety boundary, not an oversight to work around.
