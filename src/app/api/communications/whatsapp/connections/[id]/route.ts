import { updateConnection } from "@/lib/server/whatsapp/connections";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const PATCH = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to save the WhatsApp connection", async (user) => updateConnection(user, (await params).id, await readJson(request)));
