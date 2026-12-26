import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { inboxOptions } from "@/lib/server/whatsapp/inbox";

export const GET = (request: Request) => whatsAppRoute(request, "Failed to load the WhatsApp inbox", inboxOptions);
