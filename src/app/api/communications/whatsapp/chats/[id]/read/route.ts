import { markChatRead } from "@/lib/server/whatsapp/conversations";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to mark the WhatsApp chat as read", async (user) => markChatRead(user, (await params).id));
