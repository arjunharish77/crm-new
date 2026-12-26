import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { assignChat, chatAssignment } from "@/lib/server/whatsapp/inbox";

type Params = { params: Promise<{ id: string }> };

// Whose chat it is (its lead's owner), and assigning it: the lead's owner changes through the normal owner change.
export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to load who this WhatsApp chat belongs to", async (user) => chatAssignment(user, (await params).id));
export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to assign the WhatsApp chat", async (user) => assignChat(user, (await params).id, await readJson(request)));
