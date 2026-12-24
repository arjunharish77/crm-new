import { checkConnection } from "@/lib/server/whatsapp/connections";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to check the WhatsApp connection", async (user) => checkConnection(user, (await params).id));
