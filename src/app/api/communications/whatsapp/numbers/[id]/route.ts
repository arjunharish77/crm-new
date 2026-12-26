import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { updateNumber } from "@/lib/server/whatsapp/numbers";

type Params = { params: Promise<{ id: string }> };

// Admins: which teams may start chats from this number, and for which teams it is the default (W16).
export const PATCH = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to save the WhatsApp number", async (user) => updateNumber(user, (await params).id, await readJson(request)));
