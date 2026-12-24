import { getWhatsAppSettings, updateWhatsAppSettings } from "@/lib/server/whatsapp/connections";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";

export const GET = (request: Request) => whatsAppRoute(request, "Failed to load WhatsApp settings", getWhatsAppSettings);
export const PUT = (request: Request) => whatsAppRoute(request, "Failed to save WhatsApp settings", async (user) => updateWhatsAppSettings(user, await readJson(request)));
