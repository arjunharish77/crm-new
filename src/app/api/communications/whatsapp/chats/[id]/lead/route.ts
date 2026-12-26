import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { addLeadFromChat } from "@/lib/server/whatsapp/inbox";

type Params = { params: Promise<{ id: string }> };

// A chat from someone who isn't a lead yet becomes a lead, and the chat is linked to it.
export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to add the lead", async (user) => addLeadFromChat(user, (await params).id, await readJson(request)));
