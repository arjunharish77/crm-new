import {
  getPlatformMessageOverview,
  intentListQuerySchema,
  listPlatformIntents,
  parseInput,
  searchParamsObject,
} from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";
import { attachManualDecisionEvidence } from "@/lib/server/platform-comm-resolution";

// Communications P1-4.7: platform message overview. Counts by status, route and category for the
// last 24 h or 7 d, and one keyset page of recent platform intents (recipient masked as first
// character + domain; never the sealed payload, subject or body). Flagged rows carry the evidence
// summary (attempts, results, latest event), the version token and the decisions allowed now
// (POST ./resolve). Read only.
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    const query = parseInput(intentListQuerySchema, searchParamsObject(new URL(request.url).searchParams));
    const [overview, page] = await Promise.all([getPlatformMessageOverview(query.window), listPlatformIntents(query)]);
    return noStore({ overview, rows: await attachManualDecisionEvidence(page.rows), nextCursor: page.nextCursor });
  } catch (error) {
    return consoleErrorResponse(error, "messages_list");
  }
}
