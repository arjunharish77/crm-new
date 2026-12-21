import { requireTenantAdmin } from "@/lib/server/auth";
import { renameTemplate } from "@/lib/server/communication-template-catalogue";
import { renameTemplateSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// Piece 3 audit TB-22 (owner, 21 Dec 2026): rename a template (every version). Only the name changes;
// content, versions and approvals stay frozen (migration 0207).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    const { name } = await parseTemplateBody(request, renameTemplateSchema);
    return templateJson(await renameTemplate(user, id, { name }));
  } catch (error) {
    return templateErrorResponse(error, "Failed to rename the template");
  }
}
