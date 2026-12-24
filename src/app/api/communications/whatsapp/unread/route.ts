import { chatButton } from "@/lib/server/whatsapp/conversations";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

export const GET = (request: Request) => whatsAppRoute(request, "Failed to load WhatsApp messages", chatButton);
