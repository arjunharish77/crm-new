import { bulkFieldPreviewResponse } from "@/lib/server/bulk-field-update-http";

// What changing one field on the chosen opportunities would do, before anything changes (#275):
// { field, value, selection: { ids } | { all: true, filters, q, opportunityTypeId } }. Reads only.
export async function POST(request: Request) {
  return bulkFieldPreviewResponse(request, "OPPORTUNITY");
}
