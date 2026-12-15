import { listQuarantinedProviderEvents } from "@/lib/server/comm-projection";
import { decodeConsoleCursor, encodeConsoleCursor, parseInput, quarantineQuerySchema, searchParamsObject } from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: provider events left for review (QUARANTINED, terminal FAILED; optionally
// those still retrying), with their reason codes. Ids, codes, times and the recipient domain only;
// no payload bodies. Read only (no re-queue action in P1).
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    const query = parseInput(quarantineQuerySchema, searchParamsObject(new URL(request.url).searchParams));
    const before = query.cursor ? decodeConsoleCursor(query.cursor) : null;
    const rows = await listQuarantinedProviderEvents({
      limit: query.limit,
      includeRetrying: query.includeRetrying === "true",
      ...(before ? { before: { updatedAt: before.at, inboxId: before.id } } : {}),
    });
    const last = rows[rows.length - 1];
    return noStore({ rows, nextCursor: rows.length === query.limit && last ? encodeConsoleCursor(last.updatedAt, last.inboxId) : null });
  } catch (error) {
    return consoleErrorResponse(error, "quarantine_list");
  }
}
