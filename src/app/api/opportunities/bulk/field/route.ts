import { bulkFieldApplyResponse, bulkFieldChoicesResponse } from "@/lib/server/bulk-field-update-http";

// Change one field on many opportunities (#275). GET: the fields this person may change.
// POST { field, value, ids, runId?, note? }: one batch of the change; each record goes through its
// normal update, and the batch is added to the run so it can be undone (lib/server/bulk-field-update.ts).
export async function GET(request: Request) {
  return bulkFieldChoicesResponse(request, "OPPORTUNITY");
}

export async function POST(request: Request) {
  return bulkFieldApplyResponse(request, "OPPORTUNITY");
}
