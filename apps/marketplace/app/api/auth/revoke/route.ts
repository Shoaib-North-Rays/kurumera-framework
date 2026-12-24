import { NextRequest, NextResponse } from "next/server";
import { AUTH_ORIGIN } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Sign-out ends the session on Kurumera too, not just in this browser: the
 * backend revokes the CLI session that owns the given access or refresh token
 * (and records it). Always answers 200 — the backend does the same, so a
 * sign-out can't be used to test whether a token is valid.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { token?: unknown };
  const token = typeof body.token === "string" ? body.token : "";
  if (token) {
    try {
      await fetch(`${AUTH_ORIGIN}/api/v1/cli/device/revoke/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
        cache: "no-store",
      });
    } catch { /* best effort: the local sign-out still happens */ }
  }
  return NextResponse.json({ ok: true });
}
