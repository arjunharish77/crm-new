import {
  addPlatformCanaryUser,
  canaryAddSchema,
  canaryRemoveSchema,
  parseInput,
  removePlatformCanaryUser,
} from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: the SES canary allowlist (platform admins are always included and are not
// listed here). POST adds a user (by email or id) with a reason; DELETE removes one with a reason
// and cancels that user's queued SES intents while the route is SES_CANARY (owner decision
// 2026-12-13). Both audited in the same transaction. The list itself comes from GET ../ (route status).
export async function POST(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(canaryAddSchema, await readJsonBody(request));
    return noStore(await addPlatformCanaryUser(admin, input, requestContext(request)), 201);
  } catch (error) {
    return consoleErrorResponse(error, "canary_add");
  }
}

export async function DELETE(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(canaryRemoveSchema, await readJsonBody(request));
    return noStore(await removePlatformCanaryUser(admin, input, requestContext(request)));
  } catch (error) {
    return consoleErrorResponse(error, "canary_remove");
  }
}
