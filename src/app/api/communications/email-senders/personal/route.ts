import { requireInternalUser } from "@/lib/server/auth";
import { archiveMyPersonalSender, createMyPersonalSender } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Opt in to (POST { name }) or out of (DELETE) your own personal sender. The address is always your
// current sign-in email, read on the server; nothing in the request can choose another address.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await createMyPersonalSender(user, await jsonBody(request)), 201);
  } catch (error) {
    return senderErrorResponse(error, "Failed to set up your personal sender");
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await archiveMyPersonalSender(user));
  } catch (error) {
    return senderErrorResponse(error, "Failed to remove your personal sender");
  }
}
