import { NextResponse } from "next/server";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import { listCommunicationOutboxForTenant } from "@/lib/server/communications";
import { sendManualRecordMessage } from "@/lib/server/manual-messages";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { route } from "@/lib/server/route";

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

export const POST = route(
  {
    guard: requireCurrentUser, body: "json", maxBytes: 1024 * 1024, once: "MESSAGE_SEND", failed: "Failed to queue communication",
    words: { unreadable: "channel and recipient are required" },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      if (message === "RECORD_NOT_FOUND") return notFound("Record not found");
      return MANUAL_MESSAGE_ERRORS[message] ? badRequest(MANUAL_MESSAGE_ERRORS[message]) : null;
    },
  },
  async ({ user, body: sent }) => {
    const body = sent as Record<string, unknown> | null;
    if (!body?.channel || !body?.recipient) return badRequest("channel and recipient are required");
    const outcome = await sendManualRecordMessage(user as any, body);
    return NextResponse.json(outcome, { status: outcome && "pendingApproval" in outcome && outcome.pendingApproval ? 202 : 200 });
  },
);
