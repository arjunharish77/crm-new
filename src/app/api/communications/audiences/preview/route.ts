import { requireInternalUser } from "@/lib/server/auth";
import { previewAudience } from "@/lib/server/communication-audiences";
import { audienceErrorResponse } from "@/lib/server/communication-audiences-http";
import { noStore, readJson } from "@/lib/server/communication-campaigns-http";

// Communications P3 WP-3D: audience preview / count for an engine email campaign. Needs the
// COMMUNICATIONS_EMAIL_CAMPAIGNS feature (default off), "Email campaigns: Manage" and MARKETING. Body:
// { source, templateIds?, subject?, body?, purposeKey?, samples? } (strict). The total is exact under the
// caller's record scope; the eligibility breakdown covers the first records (bounded) and samples are
// masked. A filter or personalisation field the caller can't see is refused (422 FIELD_NOT_PERMITTED).
// Read-only: nothing is written and nothing is sent.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await previewAudience(user, await readJson(request)));
  } catch (error) {
    return audienceErrorResponse(error, "Failed to preview the audience");
  }
}
