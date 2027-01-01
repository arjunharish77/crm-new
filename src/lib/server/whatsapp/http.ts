import { requireCurrentUser } from "@/lib/server/auth";
import { userMessage } from "@/lib/server/http";
import { route } from "@/lib/server/route";
import { UsageLimitError } from "@/lib/server/usage-limits";
import { WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";

// One shape for every WhatsApp route: a signed-in user of a workspace, and refusals in words people can act on.
export function whatsAppRoute(request: Request, failed: string, run: (user: WhatsAppUser) => Promise<unknown>): Promise<Response> {
  const guard = async () => (await requireCurrentUser(request)) as unknown as WhatsAppUser;
  const onError = (error: unknown) => (error instanceof WhatsAppError ? userMessage(error.userMessage, error.status) : error instanceof UsageLimitError ? userMessage(error.message, 409) : null);
  return route({ guard, workspace: "Tenant context required", failed, onError }, ({ user }) => run(user))(request);
}

export const readJson = (request: Request): Promise<unknown> => request.json().catch(() => null);
