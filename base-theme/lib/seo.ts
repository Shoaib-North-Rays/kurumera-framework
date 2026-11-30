import type { Metadata } from "next";
import { getStoreConfig, getTenantSlug } from "./kurumera";

/**
 * SEO helpers shared by every indexable route (home, product, collection,
 * content pages), so canonical + Open Graph + Twitter are built one way.
 *
 * The store's public address follows the same rule as lib/canonicalRedirect.ts:
 * its live custom domain from tenant-config, else <slug>.<root domain>. It is
 * NEVER the Host header — one deployed container answers on several hosts, and
 * a canonical built from the request would point duplicates at themselves.
 */
const ROOT = (process.env.KURUMERA_ROOT_DOMAIN || "kurumera.com").toLowerCase();

/** `https://<domain-or-slug.root>`, no trailing slash. "" when it cannot be known. */
export async function getStoreOrigin(): Promise<string> {
  const cfg = await getStoreConfig();
  const tenant = (cfg?.tenant && typeof cfg.tenant === "object" ? cfg.tenant : {}) as { domain?: unknown };
  const domain = typeof tenant.domain === "string" ? tenant.domain.trim().toLowerCase() : "";
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return `https://${domain}`;
  const slug = (await getTenantSlug()).trim().toLowerCase();
  return /^[a-z0-9-]+$/.test(slug) ? `https://${slug}.${ROOT}` : "";
}

/** The store's ISO currency code from tenant-config ("" when absent). */
export async function getStoreCurrency(): Promise<string> {
  const cfg = await getStoreConfig();
  const commerce = (cfg?.commerce && typeof cfg.commerce === "object" ? cfg.commerce : {}) as { currency_code?: unknown };
  return typeof commerce.currency_code === "string" ? commerce.currency_code.toUpperCase() : "";
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  ndash: "–", mdash: "—", hellip: "…",
};

/** HTML to plain text: tags removed, entities decoded, whitespace collapsed. */
export function plainText(html: unknown): string {
  if (typeof html !== "string") return "";
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** A meta description from HTML or text: plain, and cut at ~160 characters on a word. */
export function metaDescription(source: unknown, max = 160): string {
  const text = plainText(source);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length).trimEnd()}…`;
}

/** The first non-empty string of the candidates. */
export const firstText = (...c: unknown[]): string =>
  c.map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean) ?? "";

function absoluteUrl(origin: string, url: string): string {
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return origin && url.startsWith("/") ? `${origin}${url}` : "";
}

/**
 * Metadata for one indexable page: absolute canonical on the store's own
 * address (path only, never a query string), Open Graph, and a Twitter card
 * that is large-image only when there is an image.
 */
export async function pageMetadata(opts: {
  path: string;
  title: string;
  description?: string;
  image?: string;
  imageAlt?: string;
  type?: "website" | "article";
  noindex?: boolean;
}): Promise<Metadata> {
  const origin = await getStoreOrigin();
  const url = origin ? `${origin}${opts.path}` : opts.path;
  const image = absoluteUrl(origin, opts.image ?? "");
  const description = opts.description || undefined;
  return {
    title: opts.title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: opts.type ?? "website",
      title: opts.title,
      description,
      url,
      ...(image ? { images: [{ url: image, alt: opts.imageAlt || opts.title }] } : {}),
    },
    twitter: {
      card: image ? "summary_large_image" : "summary",
      title: opts.title,
      description,
      ...(image ? { images: [image] } : {}),
    },
    ...(opts.noindex ? { robots: { index: false, follow: true } } : {}),
  };
}

/** JSON-LD as a script body: `<` escaped so a product title cannot close the tag. */
export const jsonLd = (data: unknown): string => JSON.stringify(data).replace(/</g, "\u003c");

/** schema.org Product + Offer. Rating only when the product carries real reviews. */
export function productJsonLd(p: {
  url: string; name: string; description: string; images: string[]; sku?: string;
  price: string; currency: string; available: boolean; ratingValue?: number; reviewCount?: number;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    url: p.url,
    ...(p.description ? { description: p.description } : {}),
    ...(p.images.length ? { image: p.images } : {}),
    ...(p.sku ? { sku: p.sku } : {}),
    offers: {
      "@type": "Offer",
      url: p.url,
      price: p.price,
      ...(p.currency ? { priceCurrency: p.currency } : {}),
      availability: p.available ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
    },
    ...(p.ratingValue && p.reviewCount && p.reviewCount > 0
      ? { aggregateRating: { "@type": "AggregateRating", ratingValue: p.ratingValue, reviewCount: p.reviewCount } }
      : {}),
  };
}
