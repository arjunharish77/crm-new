import { syncTemplates } from "@/lib/server/whatsapp/templates";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string }> };

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to sync WhatsApp templates", async (user) => syncTemplates(user, (await params).id));
