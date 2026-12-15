import { requireTenantAdmin } from "@/lib/server/auth";
import { archiveSender, updateSharedSender } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Change a shared sender (name, categories, Reply-To, who may use it, on/off) or archive any sender.
// Another workspace's id is 404. The address, domain and kind never change (archive and add instead).
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await updateSharedSender(user, id, await jsonBody(request)));
  } catch (error) {
    return senderErrorResponse(error, "Failed to save the email sender");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await archiveSender(user, id));
  } catch (error) {
    return senderErrorResponse(error, "Failed to archive the email sender");
  }
}
