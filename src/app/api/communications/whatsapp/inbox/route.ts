import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { listInbox } from "@/lib/server/whatsapp/inbox";

// The inbox page's list: one page of a view (mine, my team, waiting for a reply, unread, not leads yet, all).
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load the WhatsApp inbox", (user) => listInbox(user, Object.fromEntries(new URL(request.url).searchParams)));
