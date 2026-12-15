import { parseInput } from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";
import { manualDecisionSchema, resolvePlatformManualDecision } from "@/lib/server/platform-comm-resolution";

// Communications P1-4.7: the Super Admin's manual decision on a platform intent flagged
// needsManualDecision. TREAT_AS_SENT / TREAT_AS_FAILED (UNKNOWN_ACCEPTANCE rows) or CLEAR_FLAG
// (SENT / EXPIRED rows). Never a resend. Reason, typed confirmation and the status/version the admin
// saw are required; audited in the same transaction. Tenant rows are refused (P2).
export async function POST(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(manualDecisionSchema, await readJsonBody(request));
    return noStore(await resolvePlatformManualDecision(admin, input, requestContext(request)));
  } catch (error) {
    return consoleErrorResponse(error, "manual_decision");
  }
}
