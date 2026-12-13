import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { buildClickToCallPayloadForTenant } from "@/lib/server/telephony-click-to-call";

// Places a REAL call with the SAVED settings: the dialler rings the admin first, then the number.
// Only with confirm: true. The normal compliance gate (do-not-call, opt-out, quiet hours) applies.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    if (!user.tenantId) return badRequest("A workspace is required");
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (body?.confirm !== true) return badRequest("Confirm the test call: this really dials the number.");
    const phoneNumber = typeof body.phoneNumber === "string" ? body.phoneNumber.trim() : "";
    if (!phoneNumber) return badRequest("Enter a phone number to call.");
    const limit = await checkRateLimit({ key: `telephony-test-call:${user.id}`, limit: 5, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many test calls. Wait a minute and try again.", 60);
    const leadId = typeof body.leadId === "string" && body.leadId ? body.leadId : undefined;
    let outcome: Record<string, unknown> = { error: true };
    let callLogId: string | null = null;
    try {
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber, leadId, execute: true }, { test: true });
      callLogId = result.callLogId ?? null;
      outcome = { executed: result.executed, success: result.success, blocked: result.blocked, blockReason: result.blockReason };
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    } finally {
      // Audited whether it dialled, was blocked or failed; only the last four digits are kept.
      await createAuditLog(user, "CREATE", "TELEPHONY_TEST_CALL", callLogId ?? user.tenantId, null, null, { toEnding: phoneNumber.replace(/\D/g, "").slice(-4), leadId: leadId ?? null, ...outcome }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED") return badRequest("That phone number isn't valid. Use a 10-digit number or the full number with its country code.");
    return serverError("Failed to place the test call", error);
  }
}
