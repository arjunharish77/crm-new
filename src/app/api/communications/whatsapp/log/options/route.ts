import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { messageLogOptions } from "@/lib/server/whatsapp/message-log";

// What the WhatsApp log's and the WhatsApp reports' filters offer: our numbers, accounts, templates, people and teams.
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load the WhatsApp log", messageLogOptions);
