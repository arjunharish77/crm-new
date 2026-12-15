import { parseInput, revealSuppressionAddress, suppressionRevealSchema } from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: show ONE suppressed address in full (suppressions are masked by default).
// Needs a reason and writes the audit row before the address is returned; counted against the
// console write limit.
export async function POST(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(suppressionRevealSchema, await readJsonBody(request));
    return noStore(await revealSuppressionAddress(admin, input, requestContext(request)));
  } catch (error) {
    return consoleErrorResponse(error, "suppression_reveal");
  }
}
