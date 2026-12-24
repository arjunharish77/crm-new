import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { UsageLimitError } from "@/lib/server/usage-limits";
import { WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";

// One shape for every WhatsApp route: a signed-in user of a workspace, and refusals in words people can act on.
export async function whatsAppRoute(request: Request, failed: string, run: (user: WhatsAppUser) => Promise<unknown>) {
  try {
    const user = (await requireCurrentUser(request)) as unknown as WhatsAppUser;
    if (!user.tenantId) return forbidden("Tenant context required");
    return await run(user).then((result) => (result instanceof Response ? result : NextResponse.json(result ?? { ok: true })));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof WhatsAppError) return userMessage(error.userMessage, error.status);
    if (error instanceof UsageLimitError) return userMessage(error.message, 409);
    return serverError(failed, error);
  }
}

export const readJson = (request: Request): Promise<unknown> => request.json().catch(() => null);
