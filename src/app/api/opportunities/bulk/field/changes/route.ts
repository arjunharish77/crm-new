import { bulkChangesResponse } from "@/lib/server/bulk-field-update-http";

// The bulk field changes made to opportunities in the last 30 days (#275): everyone's for an admin, one's own otherwise.
export async function GET(request: Request) {
  return bulkChangesResponse(request, "OPPORTUNITY");
}
