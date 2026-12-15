import { requireTenantAdmin } from "@/lib/server/auth";
import { revokeReplyTo } from "@/lib/server/comm-senders";
import { noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Revoke an outside Reply-To mailbox. Senders that use it are blocked until it is confirmed again.
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await revokeReplyTo(user, id));
  } catch (error) {
    return senderErrorResponse(error, "Failed to revoke the Reply-To address");
  }
}
