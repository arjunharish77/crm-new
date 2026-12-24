import { createMetaConnection } from "@/lib/server/whatsapp/connections";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";

// The access token and app secret are write-only; the webhook verify token is in this answer once.
export const POST = (request: Request) => whatsAppRoute(request, "Failed to connect WhatsApp", async (user) => createMetaConnection(user, await readJson(request)));
