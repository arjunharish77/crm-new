import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { listMessageLog } from "@/lib/server/whatsapp/message-log";

// Communications › WhatsApp log: one page of the messages this person may see, newest first.
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load the WhatsApp log", (user) => listMessageLog(user, new URL(request.url).searchParams));
