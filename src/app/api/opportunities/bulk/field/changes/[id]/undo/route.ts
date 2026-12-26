import { bulkChangeUndoResponse } from "@/lib/server/bulk-field-update-http";

// Undoes the next batch of a bulk field change on opportunities (#275): for the person who made it and for
// admins. Only records that still hold the value the change gave them get their earlier value back.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return bulkChangeUndoResponse(request, "OPPORTUNITY", (await params).id);
}
