import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { sendChatFile } from "@/lib/server/whatsapp/messages";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to send the file on WhatsApp", async (user) => sendChatFile(user, (await params).id, await request.formData().catch(() => null)));
