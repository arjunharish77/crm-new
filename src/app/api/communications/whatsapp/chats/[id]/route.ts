import { getChat } from "@/lib/server/whatsapp/conversations";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to load the WhatsApp chat", async (user) => {
  const query = new URL(request.url).searchParams;
  const at = query.get("before"), id = query.get("beforeId");
  return getChat(user, (await params).id, at && id ? { at, id } : null);
});
