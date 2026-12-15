import { requireTenantAdmin } from "@/lib/server/auth";
import { listSystemTemplates } from "@/lib/server/communication-template-catalogue";
import { templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";

// P3 WP-3B: the platform's published starter templates (read-only; clone to use one).
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await listSystemTemplates(user));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load starter templates");
  }
}
