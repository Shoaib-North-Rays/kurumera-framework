import { notFound } from "next/navigation";
import { KurumeraError, type Product } from "@kurumera/storefront";
import { getStore } from "@/lib/kurumera";
import { getStoreOrigin, getStoreCurrency, pageMetadata, productJsonLd, metaDescription, firstText, jsonLd } from "@/lib/seo";
import { ProductGallery, type GalleryItem } from "@/components/ProductGallery";
import { Price } from "@/components/Price";
import { AddToCart } from "@/components/AddToCart";
import { TrackOutOfStock, TrackProductView } from "@/components/Analytics";
import { TruckIcon, RefreshIcon, ShieldIcon } from "@/components/Icon";

/**
 * The gallery, pictures and videos in the merchant's order. `media` is the
 * platform's ordered gallery (2026-11); a platform that does not send it still
 * sends `images`, and a product with neither falls back to its featured image.
 */
function galleryItems(product: Product): GalleryItem[] {
  // Only ever an https player or file from the platform, never a script URL.
  const safe = (url: string | null | undefined) => (url && /^(https:\/\/|\/)/.test(url) ? url : "");
  const firstPicture = safe(product.images?.[0]?.src ?? product.featured_image?.src);

  if (product.media?.length) {
    const items: GalleryItem[] = [];
    for (const m of product.media) {
      if (m.type === "image") {
        const src = safe(m.src);
        if (src) items.push({ kind: "image", id: m.id, src, alt: m.alt ?? "" });
        continue;
      }
      const embedUrl = m.provider === "upload" ? "" : safe(m.embed_url);
      const src = m.provider === "upload" ? safe(m.src) : "";
      if (!embedUrl && !src) continue;   // nothing playable
      items.push({
        kind: "video", id: m.id, title: m.title, embedUrl, src, mimeType: m.mime_type,
        poster: safe(m.thumbnail) || firstPicture,
      });
    }
    if (items.length) return items;
  }
  const images = product.images?.length ? product.images : product.featured_image ? [product.featured_image] : [];
  return images.flatMap((im) => {
    const src = safe(im.src);
    return src ? [{ kind: "image" as const, id: im.id, src, alt: im.alt ?? "" }] : [];
  });
}

/** The product, or null when it does not exist (shared by metadata and page). */
async function loadProduct(handle: string): Promise<Product | null> {
  const kurumera = await getStore();
  try {
    return await kurumera.products.getByHandle(handle);
  } catch (e) {
    if (e instanceof KurumeraError && e.status === 404) return null;
    throw e;
  }
}

/** Own SEO title/description, falling back to the title and the plain-text description. */
export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const product = await loadProduct(handle);
  if (!product) return { title: "Product not found", robots: { index: false, follow: true } };
  const first = galleryItems(product).find((g) => g.kind === "image");
  return pageMetadata({
    path: `/products/${product.handle || handle}`,
    title: firstText(product.seo_title, product.title),
    description: metaDescription(firstText(product.seo_description) || product.body_html || product.description),
    image: firstText(product.seo_image_url, first && first.kind === "image" ? first.src : ""),
    imageAlt: firstText(product.seo_image_alt, product.title),
    noindex: product.noindex === true,
  });
}

/** product template */
export default async function ProductPage({
  params,
}: {
  params: Promise<{ handle: string }>;
}) {
  const { handle } = await params;
  const product = await loadProduct(handle);
  if (!product) notFound();

  // Product JSON-LD. The platform's own (seo_jsonld) wins when it sends one;
  // it already carries a rating from approved reviews. Otherwise build it.
  const [origin, currency] = await Promise.all([getStoreOrigin(), getStoreCurrency()]);
  const url = `${origin}/products/${product.handle || handle}`;
  const platformLd = product.seo_jsonld && typeof product.seo_jsonld === "object" ? product.seo_jsonld : null;
  const extra = product as unknown as { rating_average?: unknown; review_count?: unknown };
  const structured = platformLd ?? (origin ? productJsonLd({
    url,
    name: product.title,
    description: metaDescription(product.body_html || product.description),
    images: galleryItems(product).flatMap((g) => (g.kind === "image" ? [g.src] : [])),
    price: String(product.min_price),
    currency,
    available: !!product.available,
    ratingValue: typeof extra.rating_average === "number" ? extra.rating_average : undefined,
    reviewCount: typeof extra.review_count === "number" ? extra.review_count : undefined,
  }) : null);

  // Resolve a variant to add to the cart. The base template adds the first
  // available variant; a theme with multiple options should render a selector.
  const p = product as unknown as {
    variants?: { id?: string | number; available?: boolean }[];
    default_variant_id?: string | number;
    variant_id?: string | number;
  };
  const variants = p.variants ?? [];
  const chosen = variants.find((v) => v.available) ?? variants[0];
  const defaultVariantId = String(
    chosen?.id ?? p.default_variant_id ?? p.variant_id ?? "",
  ) || undefined;
  const hasVariants = variants.length > 1;

  return (
    <article className="pdp">
      {structured ? (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(structured) }} />
      ) : null}
      {/* PRODUCT_VIEW. Renders nothing; deduped per product so re-rendering on
          variant or quantity changes does not re-count the view. */}
      <TrackProductView productId={String(product.id)} handle={handle} />
      <ProductGallery items={galleryItems(product)} title={product.title} />
      <div className="pdp__info">
        <h1 className="pdp__title">{product.title}</h1>
        <Price amount={product.min_price} compareAt={product.min_compare_at_price} />
        {product.body_html ? (
          <div className="pdp__body" dangerouslySetInnerHTML={{ __html: product.body_html }} />
        ) : null}
        {/* OUT_OF_STOCK_VIEW — demand on something that cannot be bought.
            Rendered only when it is actually unavailable. */}
        {product.available ? null : (
          <TrackOutOfStock productId={String(product.id)} handle={product.handle} variantId={defaultVariantId} />
        )}
        <AddToCart variantId={defaultVariantId} available={!!product.available} />
        {hasVariants && (
          <p className="pdp__variant-note">
            This product has multiple options — extend this template with a variant selector.
          </p>
        )}
        <div className="trust">
          <div className="trust__row"><TruckIcon /> <span><b>Free shipping</b> on qualifying orders</span></div>
          <div className="trust__row"><RefreshIcon /> <span><b>Easy returns</b> within 30 days</span></div>
          <div className="trust__row"><ShieldIcon /> <span><b>Secure checkout</b> — encrypted payment</span></div>
        </div>
      </div>
    </article>
  );
}
