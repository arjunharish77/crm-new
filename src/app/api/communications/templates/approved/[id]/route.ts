import { requireInternalUser } from "@/lib/server/auth";
import { readApprovedTemplateVersion } from "@/lib/server/communication-template-catalogue";
import { approvedReadQuerySchema } from "@/lib/communication-templates/content";
import { parseTemplateInput, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// Communications P3 WP-3O follow-up: one APPROVED email version with its sandboxed preview (fields the
// viewer can't read are masked; an optional sample lead or opportunity is read through the scoped, masked reader).
// A draft, pending, rejected or archived version, or another workspace's id, is 404. Read-only.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const id = routeId((await params).id);
    const query = parseTemplateInput(Object.fromEntries(new URL(request.url).searchParams.entries()), approvedReadQuerySchema);
    return templateJson(await readApprovedTemplateVersion(user, id, { sampleLeadId: query.sampleLeadId, sampleOpportunityId: query.sampleOpportunityId, loadImages: query.loadImages === "true" }));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load the template");
  }
}
