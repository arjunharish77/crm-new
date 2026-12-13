import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { listPlatformAuditRows, parsePlatformAuditQuery, PlatformAuditQueryError } from "@/lib/server/platform-audit-read";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// B21: the platform-wide audit trail, for active platform admins only. View and filter; no export
// (owner decision 2026-12-13). Keyset pages: pass back `nextCursor` as `cursor`. Viewing is not
// itself audited. Tenant users get 403; the workspace audit log stays at /api/audit-logs.
export async function GET(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request);
    await requireSavedPlatformAdmin(admin);
    const filters = parsePlatformAuditQuery(new URL(request.url).searchParams);
    return NextResponse.json(await listPlatformAuditRows(filters));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof PlatformAuditQueryError) return badRequest(`Invalid filter: ${error.field}`);
    return serverError("Failed to load the platform audit trail", error);
  }
}
