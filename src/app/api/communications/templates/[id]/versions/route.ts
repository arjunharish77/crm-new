import { requireTenantAdmin } from "@/lib/server/auth";
import { createTemplateVersion, listTemplateFamilyVersions } from "@/lib/server/communication-template-catalogue";
import { newVersionSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: every version of the template this version belongs to, and a new DRAFT version (the only
// way to change a submitted, approved, rejected or used version).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await listTemplateFamilyVersions(user, routeId((await params).id)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load template versions");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    const { basedOnVersionId: _basedOn, ...content } = await parseTemplateBody(request, newVersionSchema);
    return templateJson(await createTemplateVersion(user, id, content), 201);
  } catch (error) {
    return templateErrorResponse(error, "Failed to create the template version");
  }
}
