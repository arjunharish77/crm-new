import { requirePlatformAdmin } from "@/lib/server/auth";
import { adjustCredits, getCreditAccountForPlatform, grantPrepaidCredits, recordSettlement, setCreditAccount } from "@/lib/server/comm-credit-admin";
import { creditErrorResponse, creditJson, creditRequestContext } from "@/lib/server/comm-credit-http";

// Super Admin, one workspace's communication credits (Communications P2 WP-I; audit A01 manual
// settlement). GET: setup, buckets, statement, journal, mismatches. POST { action, ... }:
//   ACCOUNT  included quota per month, postpaid switch and cap, currency (before any history)
//   GRANT    a prepaid pack: credits, amountMinor, optional expiry and reference
//   ADJUST   + or - credits on one prepaid grant
//   SETTLE   money received outside the app (no payment gateway)
// Every action needs a reason and is audited in PlatformAuditLog plus the workspace's AuditLog.
export async function GET(request: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const { tenantId } = await params;
    return creditJson(await getCreditAccountForPlatform(tenantId));
  } catch (error) {
    return creditErrorResponse(error, "Failed to load the workspace's credits");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { tenantId } = await params;
    const body = await request.json().catch(() => null);
    const context = creditRequestContext(request);
    const input = { ...(body && typeof body === "object" ? body : {}), tenantId };
    switch (body?.action) {
      case "ACCOUNT": return creditJson(await setCreditAccount(admin, input, context));
      case "GRANT": return creditJson(await grantPrepaidCredits(admin, input, context), 201);
      case "ADJUST": return creditJson(await adjustCredits(admin, input, context));
      case "SETTLE": return creditJson(await recordSettlement(admin, input, context), 201);
      default: return creditJson({ code: "USER_MESSAGE", errorCode: "INVALID_ARGUMENT", message: "Choose an action: ACCOUNT, GRANT, ADJUST or SETTLE." }, 400);
    }
  } catch (error) {
    return creditErrorResponse(error, "Failed to save the change");
  }
}
