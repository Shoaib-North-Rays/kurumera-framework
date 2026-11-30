import "./globals.css";
import "./tailwind.css";   // after globals.css, so a Tailwind utility wins over the theme's own class
import type { ReactNode } from "react";
import { AnnouncementBar } from "@/components/AnnouncementBar";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { getSettings, themeCssVars } from "@/lib/settings";
import { getStoreConfig, getTenantSlug } from "@/lib/kurumera";
import { getStoreOrigin, firstText, metaDescription } from "@/lib/seo";
import { maybeRedirectToCanonicalDomain } from "@/lib/canonicalRedirect";
import { PageViews, SessionTracking } from "@/components/Analytics";
import { WhatsAppChatButton } from "@/components/WhatsAppChatButton";
import { EditableProvider } from "@kurumera/editable/client";
import { resolveEditableContent } from "@kurumera/editable/server";

// The store is resolved per-request (multi-tenant), so every route renders
// dynamically — never statically prerendered at build with no store context.
export const dynamic = "force-dynamic";

// Title + favicon follow the store's own branding (settings), not a fixed name.
export async function generateMetadata() {
  const [s, cfg, origin] = await Promise.all([getSettings(), getStoreConfig(), getStoreOrigin()]);
  const branding = (cfg?.branding && typeof cfg.branding === "object" ? cfg.branding : {}) as Record<string, unknown>;
  const description = metaDescription(firstText(branding.description, branding.tagline)) || "A storefront powered by Kurumera.";
  return {
    // Relative image URLs resolve against the store's own address, not the Host.
    ...(origin ? { metadataBase: new URL(origin) } : {}),
    // Pages set a plain title; the store name is added here.
    title: { default: s.storeName, template: `%s | ${s.storeName}` },
    description,
    openGraph: { siteName: s.storeName },
    ...(s.faviconUrl ? { icons: { icon: s.faviconUrl } } : {}),
  };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Search-engine consolidation: if this store has a live custom domain and the
  // request came in on a platform host (<slug>.kurumera.com, themekit), send a
  // 308 to the custom domain. Awaited first, before any render. Reuses the
  // request-cached tenant-config below, so it adds no fetch. No-op for a store
  // with no custom domain, and for editor / ?store= preview renders.
  await maybeRedirectToCanonicalDomain();

  // getStoreConfig() is the same request-cached tenant-config getSettings()
  // reads, so the chat button's setting costs no extra request.
  const [s, tenantSlug, editable, storeConfig] = await Promise.all([
    getSettings(),
    getTenantSlug(),
    resolveEditableContent(),
    getStoreConfig(),
  ]);
  const css = themeCssVars(s);
  return (
    <html lang="en">
      <body>
        {/* window.__TENANT__: client-side commerce (cart/account) calls the
            platform API directly from the browser and needs its own copy of
            the resolved slug — see getTenantSlug() in lib/kurumera.ts. */}
        {tenantSlug ? (
          <script
            dangerouslySetInnerHTML={{
              __html:
                `window.__TENANT__=${JSON.stringify({ slug: tenantSlug }).replace(/</g, "\\u003c")};` +
                // window.__KURUMERA__ adds what the analytics client needs, and
                // carries the single switch that keeps preview traffic out of a
                // merchant's funnel: the marketplace preview container runs with
                // KURUMERA_DEMO=1 against a fake tenant. Setting it once here
                // means no individual call site has to remember to check it.
                `window.__KURUMERA__=${JSON.stringify({
                  tenant: tenantSlug,
                  apiUrl: process.env.KURUMERA_API_URL || undefined,
                  analytics: process.env.KURUMERA_DEMO !== "1",
                }).replace(/</g, "\\u003c")}`,
            }}
          />
        ) : null}
        {/* Per-store presentation overrides (colors / fonts / radius). */}
        {css ? <style dangerouslySetInnerHTML={{ __html: css }} /> : null}
        {/* Kurumera Editable Components — seeded from the SAME request-scoped
            resolveEditableContent() every EditableText/EditableImage/etc.
            Server Component also calls independently (React cache()-dedupes
            to one network call per request). See @kurumera/editable's docs
            for why this needs to be a two-tier (Server + Context) setup. */}
        <EditableProvider
          mode={editable.mode}
          editToken={editable.editToken}
          tenant={editable.tenant}
          apiUrl={editable.apiUrl}
          fields={editable.fields}
        >
          <AnnouncementBar />
          <Header />
          {/* PAGE_VIEW on load and on every client-side navigation. Renders
              nothing; mounted here so a route change anywhere is counted. */}
          <PageViews />
          {/* SESSION_START / SESSION_END — a visit's duration and bounce.
              Mounted once here, like PageViews. */}
          <SessionTracking />
          <main className="site-main">{children}</main>
          <Footer />
          {/* The store's "Message us on WhatsApp" button, when the merchant
              turned it on in the admin. The raw setting goes in; the client
              component reads it (see the note there on why). */}
          <WhatsAppChatButton setting={storeConfig?.whatsapp_chat ?? null} />
        </EditableProvider>
      </body>
    </html>
  );
}
