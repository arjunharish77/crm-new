import { parseInput, revokeSuppression, suppressionRevokeSchema } from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: revoke one platform suppression (a recorded update, never a delete) with a
// required reason, audited in the same transaction.
export async function POST(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(suppressionRevokeSchema, await readJsonBody(request));
    return noStore(await revokeSuppression(admin, input, requestContext(request)));
  } catch (error) {
    return consoleErrorResponse(error, "suppression_revoke");
  }
}
