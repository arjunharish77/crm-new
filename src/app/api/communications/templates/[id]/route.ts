import { requireTenantAdmin } from "@/lib/server/auth";
import { getTemplateVersion, updateDraftVersion } from "@/lib/server/communication-template-catalogue";
import { updateDraftSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: one template version. PATCH edits a DRAFT, unused version in place (expectedContentHash
// is the edit token); any other version is frozen and answers 409 TEMPLATE_VERSION_IMMUTABLE.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await getTemplateVersion(user, routeId((await params).id)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load the template");
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    return templateJson(await updateDraftVersion(user, id, await parseTemplateBody(request, updateDraftSchema)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to save the draft");
  }
}
