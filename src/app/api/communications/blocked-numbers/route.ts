import { NextResponse } from "next/server";
import { isBlockedChannel } from "@/lib/blocked-numbers";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import { blockNumber, BlockedNumberError, listBlockedNumbers } from "@/lib/server/blocked-numbers";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// Numbers this workspace doesn't call or message: one list each for calls, SMS and WhatsApp. Read by admins and
// by roles with full access to integrations (they open Phone system); changed by admins only.

function answer(error: unknown, failed: string) {
  if (error instanceof BlockedNumberError) return userMessage(error.message, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
  return serverError(failed, error);
}

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const permissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
    if (!user.tenantId || !(user.isTenantAdmin || permissions?.modules?.integrations === "full")) return forbidden("Only admins can see this list");
    const params = new URL(request.url).searchParams;
    const channel = params.get("channel");
    if (!isBlockedChannel(channel)) return badRequest("channel must be PHONE, SMS or WHATSAPP");
    return NextResponse.json(await listBlockedNumbers(user, channel, { search: params.get("search"), after: params.get("after") }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return answer(error, "Failed to load the blocked numbers");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    if (!isBlockedChannel(body?.channel)) return badRequest("channel must be PHONE, SMS or WHATSAPP");
    return NextResponse.json(await blockNumber(user, body.channel, body));
  } catch (error) {
    return answer(error, "Failed to block the number");
  }
}
