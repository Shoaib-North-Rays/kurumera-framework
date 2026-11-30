import type { ReactNode } from "react";

// The cart page is a client component, which cannot export metadata, so its
// metadata lives here. A cart is private to the visitor: keep it out of Google
// (links on it are still followed).
export const metadata = { title: "Your cart", robots: { index: false, follow: true } };

export default function CartLayout({ children }: { children: ReactNode }) {
  return children;
}
