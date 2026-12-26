import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { listTemplatesForAutomations } from "@/lib/server/whatsapp/automation";
import { chatTemplateForm, listTemplatesForAdmin, listTemplatesPage, templateMergeFields } from "@/lib/server/whatsapp/templates";

// ?numberId=&leadId=&opportunityId=: what can be sent from that number, each blank as this person sees it for that lead (W12 to W14).
// ?for=automations: what an automation step can send. ?for=fields: the fields a blank can read.
// ?page=: one page of the settings list with its filters (admins). Without any of these: every template (admins).
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load WhatsApp templates", async (user) => {
  const query = new URL(request.url).searchParams;
  if (query.get("for") === "automations") return listTemplatesForAutomations(user);
  if (query.get("for") === "fields") return templateMergeFields(user);
  const numberId = query.get("numberId"), leadId = query.get("leadId"), opportunityId = query.get("opportunityId");
  if (query.has("page")) return listTemplatesPage(user, Object.fromEntries(query));
  if ([numberId, leadId, opportunityId].some((value) => value !== null && (!value || value.length > 100))) throw new WhatsAppError("REQUEST_INVALID");
  return numberId ? chatTemplateForm(user, { numberId, leadId, opportunityId }) : { templates: await listTemplatesForAdmin(user) };
});
