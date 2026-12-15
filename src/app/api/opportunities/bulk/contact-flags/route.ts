import { contactFlagsBulkResponse } from "@/lib/server/contact-flags-http";

// Owner decision 14 Dec 2026 (Q5): set or clear do-not-contact flags on many records at once
// { ids, changes }. Opportunities change their linked leads (deduped). Each record is permission-checked;
// records that can't be changed are skipped and reported. Batched and audited (contact-flags-service.ts).
export async function POST(request: Request) {
  return contactFlagsBulkResponse(request, "OPPORTUNITY");
}
