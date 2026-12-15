import {
  addManualSuppression,
  listMaskedSuppressions,
  parseInput,
  searchParamsObject,
  suppressionAddSchema,
  suppressionQuerySchema,
} from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: platform email suppressions. GET lists them masked (first character +
// domain); an exact address filter is matched by hash. POST adds a MANUAL suppression with a
// reason, audited in the same transaction (domain only in the audit row).
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    const query = parseInput(suppressionQuerySchema, searchParamsObject(new URL(request.url).searchParams));
    return noStore(await listMaskedSuppressions(query));
  } catch (error) {
    return consoleErrorResponse(error, "suppressions_list");
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(suppressionAddSchema, await readJsonBody(request));
    return noStore(await addManualSuppression(admin, input, requestContext(request)), 201);
  } catch (error) {
    return consoleErrorResponse(error, "suppression_add");
  }
}
