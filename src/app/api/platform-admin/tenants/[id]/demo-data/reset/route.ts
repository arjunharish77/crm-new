import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { resetDemoDataForTenant } from "@/lib/repositories/demo-data-postgres";
import { badRequest, serverError, unauthorized, forbidden } from "@/lib/server/http";
import { recordPlatformAuditBestEffort } from "@/lib/server/platform-audit";

// Numbers only (no record content) for the platform audit row.
function demoCounts(result: unknown) {
  return Object.fromEntries(Object.entries((result ?? {}) as Record<string, unknown>).filter(([, value]) => typeof value === "number" || typeof value === "boolean"));
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { id } = await params;
    const result = await resetDemoDataForTenant(id);
    if (!result.ok) return badRequest(result.reason);
    // B21: the operation is many separate writes (each record keeps its own workspace audit), so
    // the platform audit row is written standalone afterwards; a failure is logged (design 6.3).
    await recordPlatformAuditBestEffort({
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "DEMO_DATA_RESET",
      target: { type: "TENANT", id, tenantId: id }, metadata: demoCounts(result), channel: "HTTP",
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to reset demo data", error);
  }
}
