import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { getMessageHistoryForUser, MessageHistoryError } from "@/lib/server/comm-message-history";

// Communications P2 WP-L: the history modal of one client-domain email (content tab from the sealed
// snapshot, nested events, admin-only technical details). Read-only, never cached. The workspace
// comes from the session; a message the viewer may not see answers 404 like a missing one.
export async function GET(request: Request, { params }: { params: Promise<{ messageRef: string }> }) {
  const noStore = { "Cache-Control": "no-store" };
  try {
    const user = await requireCurrentUser(request);
    const { messageRef } = await params;
    const history = await getMessageHistoryForUser(user as never, messageRef);
    return NextResponse.json(history, { headers: noStore });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof MessageHistoryError) return NextResponse.json({ message: "Message not found" }, { status: 404, headers: noStore });
    return serverError("Failed to load the message history", error);
  }
}
