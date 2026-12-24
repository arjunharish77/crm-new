import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { updateTemplate } from "@/lib/server/whatsapp/templates";

type Params = { params: Promise<{ id: string }> };

export const PATCH = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to save the WhatsApp template", async (user) => updateTemplate(user, (await params).id, await readJson(request)));
