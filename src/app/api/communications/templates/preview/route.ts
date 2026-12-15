import { requireTenantAdmin } from "@/lib/server/auth";
import { previewTemplateContent } from "@/lib/server/communication-template-catalogue";
import { previewContentSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: live text preview of unsaved content, validated exactly as a save would be.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await previewTemplateContent(user, await parseTemplateBody(request, previewContentSchema)));
  } catch (error) {
    return templateErrorResponse(error, "Failed to preview the template");
  }
}
