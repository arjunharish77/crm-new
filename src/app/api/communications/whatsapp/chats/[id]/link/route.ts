import { linkChat } from "@/lib/server/whatsapp/conversations";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to link the WhatsApp chat", async (user) => linkChat(user, (await params).id, await readJson(request)));
