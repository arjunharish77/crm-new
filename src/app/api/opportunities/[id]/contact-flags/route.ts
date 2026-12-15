import { contactFlagsCardResponse, contactFlagsUpdateResponse } from "@/lib/server/contact-flags-http";

// Owner decision 14 Dec 2026: the record's do-not-contact flags (an opportunity shows and changes its
// linked lead's). Field-level permissions and record access apply (contact-flags-service.ts).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return contactFlagsCardResponse(request, "OPPORTUNITY", id);
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return contactFlagsUpdateResponse(request, "OPPORTUNITY", id);
}
