import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { createTemplate } from "@/lib/server/whatsapp/templates";

type Params = { params: Promise<{ id: string }> };

// A template written in the CRM: checked here, sent to Meta for review, then kept like a synced one.
export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to send the WhatsApp template to Meta", async (user) => createTemplate(user, (await params).id, await readJson(request)));
