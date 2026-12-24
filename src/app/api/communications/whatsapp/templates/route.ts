import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { listTemplatesForAutomations } from "@/lib/server/whatsapp/automation";
import { listTemplatesForAdmin, listTemplatesForChat } from "@/lib/server/whatsapp/templates";

// ?numberId=&leadId=: what can be sent from that number, filled for that lead. ?for=automations: what an automation step can send. Without: every template (admins).
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load WhatsApp templates", async (user) => {
  const query = new URL(request.url).searchParams;
  if (query.get("for") === "automations") return listTemplatesForAutomations(user);
  const numberId = query.get("numberId"), leadId = query.get("leadId");
  if ([numberId, leadId].some((value) => value !== null && (!value || value.length > 100))) throw new WhatsAppError("REQUEST_INVALID");
  return { templates: numberId ? await listTemplatesForChat(user, { numberId, leadId }) : await listTemplatesForAdmin(user) };
});
