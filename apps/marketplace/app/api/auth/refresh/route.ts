import { NextRequest, NextResponse } from "next/server";
import { AUTH_ORIGIN } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Renew the marketplace's sign-in. Since 24 Dec 2026 Kurumera's sign-in page
 * gives the marketplace a scoped CLI session (an hour-long `kcli_` token plus
 * a refresh token) instead of the person's whole dashboard session. This
 * trades the refresh token for a new pair, server-side so the browser never
 * makes a cross-site call. The backend rotates the refresh token every time.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { refresh?: unknown };
  const refresh = typeof body.refresh === "string" ? body.refresh : "";
  if (!refresh) return NextResponse.json({ error: "refresh is required" }, { status: 400 });
  try {
    const r = await fetch(`${AUTH_ORIGIN}/api/v1/cli/device/token/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh }),
      cache: "no-store",
    });
    const d = await r.json().catch(() => ({}));
    return NextResponse.json(d, { status: r.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "sign-in service unreachable" }, { status: 502 });
  }
}
