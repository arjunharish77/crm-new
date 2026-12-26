import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { numberTemplates, setNumberTemplates } from "@/lib/server/whatsapp/numbers";

type Params = { params: Promise<{ id: string }> };

// Admins: the templates this number may send, read and changed several at a time (W14).
export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to load the number's templates", async (user) => numberTemplates(user, (await params).id));
export const PUT = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to save the number's templates", async (user) => setNumberTemplates(user, (await params).id, await readJson(request)));
