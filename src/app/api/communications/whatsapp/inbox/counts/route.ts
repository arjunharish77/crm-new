import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { inboxCounts } from "@/lib/server/whatsapp/inbox";

export const GET = (request: Request) => whatsAppRoute(request, "Failed to count the WhatsApp chats", (user) => inboxCounts(user, Object.fromEntries(new URL(request.url).searchParams)));
