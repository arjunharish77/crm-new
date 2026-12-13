import { NextResponse } from "next/server";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import { listCommunicationOutboxForTenant } from "@/lib/server/communications";
import { sendManualRecordMessage } from "@/lib/server/manual-messages";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// The workspace's outgoing messages (recipients, bodies, source records) are for admins; it
// answered to anyone signed in before. A record's own messages are on its page (/events).
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const limit = Number(new URL(request.url).searchParams.get("limit") ?? 100);
    return NextResponse.json(await listCommunicationOutboxForTenant(user, limit));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch communication outbox", error);
  }
}

const MANUAL_MESSAGE_ERRORS: Record<string, string> = {
  INVALID_COMMUNICATION_CHANNEL: "channel must be EMAIL, WHATSAPP or SMS",
  MESSAGE_RECORD_REQUIRED: "A message must be about a lead or opportunity (entityType and entityId)",
  COMMUNICATION_BODY_REQUIRED: "The message is empty",
  RECORD_TYPE_NOT_SENDABLE: "A message must be about a lead or opportunity",
  RECIPIENT_NOT_ON_RECORD: "You can only send to the record's own email address or phone number",
};

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    if (!body?.channel || !body?.recipient) return badRequest("channel and recipient are required");
    const outcome = await sendManualRecordMessage(user as any, body);
    if (outcome && "pendingApproval" in outcome && outcome.pendingApproval) return NextResponse.json(outcome, { status: 202 });
    return NextResponse.json(outcome);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return NextResponse.json({ message: "Record not found" }, { status: 404 });
    if (error instanceof Error && MANUAL_MESSAGE_ERRORS[error.message]) return badRequest(MANUAL_MESSAGE_ERRORS[error.message]);
    return serverError("Failed to queue communication", error);
  }
}
