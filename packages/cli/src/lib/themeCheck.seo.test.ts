import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkTheme } from "./themeCheck.js";

/**
 * Search-engine basics. All four are warnings: a theme already live is never
 * blocked, it is told what it is missing.
 */

const made: string[] = [];
function theme(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "kurumera-seo-"));
  made.push(dir);
  writeFileSync(join(dir, "theme.config.ts"), `export default { name: "t", version: "1.0.0", framework: "nextjs" };\n`);
  writeFileSync(join(dir, "package.json"), `{"name":"t","dependencies":{"@kurumera/storefront":"^0.8.0"}}\n`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const hits = (dir: string, rule: string) => checkTheme(dir).findings.filter((f) => f.rule === rule);

afterEach(() => {
  for (const d of made.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* */ } }
});

const PRODUCT = "app/products/[handle]/page.tsx";
const NOINDEX = `export const metadata = { robots: { index: false, follow: true } };\nexport default function P() { return null; }\n`;

describe("theme check: SEO", () => {
  it("warns when the product route has no generateMetadata", () => {
    const f = hits(theme({ [PRODUCT]: `export default function P() { return <h1>Price</h1>; }` }), "product-metadata");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("warning");
    expect(f[0].file).toBe(PRODUCT);
  });

  it("accepts generateMetadata on the product route", () => {
    const dir = theme({ [PRODUCT]: `export async function generateMetadata() { return {}; }\nexport default function P() { return null; }` });
    expect(hits(dir, "product-metadata")).toHaveLength(0);
  });

  it("warns for search, cart and checkout routes without a noindex", () => {
    const dir = theme({
      "app/search/page.tsx": `export default function S() { return null; }`,
      "app/cart/page.tsx": `"use client";\nexport default function C() { return null; }`,
      "app/checkout/page.tsx": `export const metadata = { title: "Checkout" };\nexport default function K() { return null; }`,
    });
    expect(hits(dir, "noindex-private-route").map((f) => f.file).sort()).toEqual([
      "app/cart/page.tsx", "app/checkout/page.tsx", "app/search/page.tsx",
    ]);
  });

  it("accepts a noindex in the page, or in a layout beside a client page", () => {
    const dir = theme({
      "app/search/page.tsx": NOINDEX,
      "app/cart/page.tsx": `"use client";\nexport default function C() { return null; }`,
      "app/cart/layout.tsx": `export const metadata = { robots: { index: false, follow: true } };\nexport default function L({ children }: any) { return children; }`,
    });
    expect(hits(dir, "noindex-private-route")).toHaveLength(0);
  });

  it("warns when no canonical is set anywhere in layout, home or product", () => {
    const dir = theme({ "app/layout.tsx": `export const metadata = { title: "x" };`, "app/page.tsx": `export default function H() { return null; }` });
    expect(hits(dir, "canonical")).toHaveLength(1);
  });

  it("finds a canonical built in a shared helper the route imports", () => {
    const dir = theme({
      "lib/seo.ts": `export const meta = (u: string) => ({ alternates: { canonical: u } });`,
      "app/page.tsx": `import { meta } from "@/lib/seo";\nexport const generateMetadata = () => meta("/");\nexport default function H() { return null; }`,
    });
    expect(hits(dir, "canonical")).toHaveLength(0);
  });

  it("warns when the product route emits no Product JSON-LD, and accepts it when it does", () => {
    expect(hits(theme({ [PRODUCT]: `export default function P() { return null; }` }), "product-jsonld")).toHaveLength(1);
    const ok = theme({ [PRODUCT]: `export default function P() { return <script type="application/ld+json" />; }` });
    expect(hits(ok, "product-jsonld")).toHaveLength(0);
  });

  it("never turns these into errors", () => {
    const r = checkTheme(theme({ [PRODUCT]: `export default function P() { return null; }` }));
    for (const rule of ["product-metadata", "canonical", "product-jsonld"]) {
      for (const f of r.findings.filter((x) => x.rule === rule)) expect(f.severity).toBe("warning");
    }
  });
});
