import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { sendChatMessage } from "@/lib/server/whatsapp/messages";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to send the WhatsApp message", async (user) => sendChatMessage(user, (await params).id, await readJson(request)));
