import { requireTenantAdmin } from "@/lib/server/auth";
import { setTemplateArchived } from "@/lib/server/communication-template-catalogue";
import { archiveSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: archive or restore a template (all its versions). Versions are never deleted here.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    const { archived } = await parseTemplateBody(request, archiveSchema);
    return templateJson(await setTemplateArchived(user, id, archived));
  } catch (error) {
    return templateErrorResponse(error, "Failed to archive the template");
  }
}
