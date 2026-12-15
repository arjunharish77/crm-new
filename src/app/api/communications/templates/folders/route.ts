import { requireTenantAdmin } from "@/lib/server/auth";
import { createTemplateFolder, listTemplateFolders } from "@/lib/server/communication-template-catalogue";
import { folderNameSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: the workspace's template folders.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await listTemplateFolders(user));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load folders");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await createTemplateFolder(user, await parseTemplateBody(request, folderNameSchema)), 201);
  } catch (error) {
    return templateErrorResponse(error, "Failed to create the folder");
  }
}
