import { connectionLog } from "@/lib/server/whatsapp/connection-log";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

// Settings › WhatsApp › Connection log (workspace admins): Meta's events and the connection's health over time.
export const GET = (request: Request) => whatsAppRoute(request, "Failed to load the connection log", (user) => connectionLog(user, new URL(request.url).searchParams));
