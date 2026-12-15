import { requireTenantAdmin } from "@/lib/server/auth";
import { deleteTemplateFolder, renameTemplateFolder } from "@/lib/server/communication-template-catalogue";
import { folderNameSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, routeId, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: rename or remove a folder. Removing it keeps its templates (they move to "no folder").
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const id = routeId((await params).id, "FOLDER_NOT_FOUND");
    return templateJson(await renameTemplateFolder(user, id, await parseTemplateBody(request, folderNameSchema)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to rename the folder");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await deleteTemplateFolder(user, routeId((await params).id, "FOLDER_NOT_FOUND")));
  } catch (error) {
    return templateErrorResponse(error, "Failed to remove the folder");
  }
}
