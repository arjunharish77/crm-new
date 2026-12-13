import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { createTelephonyCallLogForTenant, listTelephonyCallLogsForTenant } from "@/lib/server/crm";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    // TR-I3: the workspace's whole call list (numbers, recordings) is for people who manage
    // telephony -- the Phone system settings screen is its only caller. Reps see their calls on
    // the records they can open.
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to view all calls");
    const { searchParams } = new URL(request.url);
    const logs = await listTelephonyCallLogsForTenant(user, Number(searchParams.get("limit") ?? "100"));
    return NextResponse.json(logs);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch call logs", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    if (!body?.fromNumber && !body?.toNumber) return badRequest("At least one phone number is required");
    if (String(body?.provider ?? "").toLowerCase() === "plivo") return badRequest("Plivo call logs are created by the native connector");
    const log = await createTelephonyCallLogForTenant(user, body);
    return NextResponse.json(log);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to create call log", error);
  }
}
