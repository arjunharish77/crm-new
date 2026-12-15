import { requireTenantAdmin } from "@/lib/server/auth";
import { moveTemplateToFolder } from "@/lib/server/communication-template-catalogue";
import { moveFolderSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: move a template (all its versions) into a folder of this workspace, or out (null).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id);
    const { folderId } = await parseTemplateBody(request, moveFolderSchema);
    return templateJson(await moveTemplateToFolder(user, id, folderId));
  } catch (error) {
    return templateErrorResponse(error, "Failed to move the template");
  }
}
