import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { query } from "@/lib/db/query";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const after = new URL(request.url).searchParams.get("after") || "";
    const rows = await query(`select id, name, phone, "phoneReviewReason" from "Lead" where "tenantId" = $1 and "phoneReviewReason" is not null and "deletedAt" is null and "mergedIntoId" is null and id::text > $2 order by id::text limit 51`, [user.tenantId, after]);
    return NextResponse.json({ rows: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Could not load phone review", error);
  }
}
