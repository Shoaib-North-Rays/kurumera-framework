import type { ProductListItem } from "@kurumera/storefront";
import { getStore } from "@/lib/kurumera";
import { pageMetadata, metaDescription, firstText } from "@/lib/seo";
import { ProductCard } from "@/components/ProductCard";
import { TrackCollectionView } from "@/components/Analytics";

export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const kurumera = await getStore();
  const collection = await kurumera.collections.getByHandle(handle).catch(() => null);
  if (!collection) return { title: "Collection not found", robots: { index: false, follow: true } };
  return pageMetadata({
    path: `/collections/${collection.handle || handle}`,
    title: firstText(collection.seo_title, collection.title),
    description: metaDescription(firstText(collection.seo_description) || collection.description),
    image: firstText(collection.seo_image_url, collection.image),
    imageAlt: firstText(collection.seo_image_alt, collection.title),
    noindex: collection.noindex === true,
  });
}

/** collection template */
export default async function CollectionPage({
  params,
}: {
  params: Promise<{ handle: string }>;
}) {
  const { handle } = await params;
  const kurumera = await getStore();
  const collection = await kurumera.collections.getByHandle(handle);

  const products: ProductListItem[] = Array.isArray(collection.products)
    ? collection.products
    : (collection.products?.results ?? []);

  return (
    <section className="section">
      {/* COLLECTION_VIEW. Renders nothing; deduped per collection. */}
      <TrackCollectionView collectionId={String(collection.id)} handle={handle} />
      <div className="section__head">
        <h1 className="section__title">{collection.title}</h1>
        <span className="section__count">{products.length} product{products.length === 1 ? "" : "s"}</span>
      </div>
      {collection.description ? (
        <div className="prose collection__desc" dangerouslySetInnerHTML={{ __html: collection.description }} />
      ) : null}
      <div className="grid">
        {products.map((p) => (
          <ProductCard key={p.id} product={p} />
        ))}
      </div>
    </section>
  );
}
