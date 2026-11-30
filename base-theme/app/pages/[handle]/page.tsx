import { notFound } from "next/navigation";
import { KurumeraError } from "@kurumera/storefront";
import { getStore } from "@/lib/kurumera";
import { pageMetadata, metaDescription, firstText } from "@/lib/seo";

export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const kurumera = await getStore();
  const page = await kurumera.pages.getByHandle(handle).catch(() => null);
  if (!page) return { title: "Page not found", robots: { index: false, follow: true } };
  const p = page as unknown as Record<string, unknown>;
  return pageMetadata({
    path: `/pages/${typeof p.handle === "string" && p.handle ? p.handle : handle}`,
    title: firstText(p.seo_title, p.title),
    description: metaDescription(firstText(p.seo_description) || p.body_html),
    image: firstText(p.seo_image_url),
  });
}

/** page template — CMS content pages (about, contact, policies…) */
export default async function CmsPage({
  params,
}: {
  params: Promise<{ handle: string }>;
}) {
  const { handle } = await params;
  const kurumera = await getStore();

  let page;
  try {
    page = await kurumera.pages.getByHandle(handle);
  } catch (e) {
    if (e instanceof KurumeraError && e.status === 404) notFound();
    throw e;
  }

  const html = (page.body_html as string) ?? "";
  return (
    <article className="section prose">
      <h1 className="section__title">{page.title}</h1>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </article>
  );
}
