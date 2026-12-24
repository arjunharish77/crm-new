import { listChats, openLeadChat } from "@/lib/server/whatsapp/conversations";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";

export const GET = (request: Request) => whatsAppRoute(request, "Failed to load WhatsApp chats", (user) => listChats(user, Object.fromEntries(new URL(request.url).searchParams)));
export const POST = (request: Request) => whatsAppRoute(request, "Failed to open the WhatsApp chat", async (user) => openLeadChat(user, await readJson(request)));
