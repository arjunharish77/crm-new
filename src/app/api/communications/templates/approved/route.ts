import { requireInternalUser } from "@/lib/server/auth";
import { listApprovedTemplateVersions } from "@/lib/server/communication-template-catalogue";
import { parseTemplateInput, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";
import { z } from "zod";

// Communications P3 WP-3O follow-up: a read-only list of APPROVED versions of the workspace's active
// email templates, for the campaign composer's template picker. Open to the "Email campaigns: Manage"
// right or any template right (workspace admins); partners never. No drafts, no edit tokens, no
// authored design or HTML. Writes stay on the admin-only catalogue routes.
const noQuery = z.object({}).strict();

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    parseTemplateInput(Object.fromEntries(new URL(request.url).searchParams.entries()), noQuery);
    return templateJson(await listApprovedTemplateVersions(user));
  } catch (error) {
    return templateErrorResponse(error, "Failed to load approved templates");
  }
}
