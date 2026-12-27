import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { BlockedNumberError, liftBlockedNumber } from "@/lib/server/blocked-numbers";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

/** Takes a number off a list. The body's `reason` is kept in the audit log. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    await liftBlockedNumber(user, (await params).id, body?.reason);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof BlockedNumberError) return userMessage(error.message, error.status);
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to lift the block", error);
  }
}
