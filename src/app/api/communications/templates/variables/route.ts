import { requireTenantAdmin } from "@/lib/server/auth";
import { getTemplateVariableCatalogue } from "@/lib/server/communication-template-catalogue";
import { templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: the fields a template variable may bind to (stable field ids), limited to the fields the
// signed-in admin may read.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await getTemplateVariableCatalogue(user));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load template fields");
  }
}
