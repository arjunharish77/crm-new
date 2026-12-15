import { requireTenantAdmin } from "@/lib/server/auth";
import { cloneSystemTemplate } from "@/lib/server/communication-template-catalogue";
import { cloneSystemSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: copy a published starter template into this workspace as a new DRAFT template.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id, "SYSTEM_TEMPLATE_NOT_FOUND");
    return templateJson(await cloneSystemTemplate(user, id, await parseTemplateBody(request, cloneSystemSchema)), 201);
  } catch (error) {
    return templateErrorResponse(error, "Failed to copy the starter template");
  }
}
