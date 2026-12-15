import { requireTenantAdmin } from "@/lib/server/auth";
import { previewTemplateVersion } from "@/lib/server/communication-template-catalogue";
import { previewSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: server-rendered text preview of a saved version (subject and text part with variables).
// A sample lead is read through the scoped, field-masked reader; hidden fields show masked. No HTML
// is returned until WP-3C's renderer and sandboxed preview exist.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    return templateJson(await previewTemplateVersion(user, id, await parseTemplateBody(request, previewSchema)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to preview the template");
  }
}
