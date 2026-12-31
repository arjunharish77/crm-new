import { firstCallRoute } from "@/lib/server/first-call/http";
import { createRule } from "@/lib/server/first-call/settings";

export const POST = (request: Request) => firstCallRoute(request, async (user, body) => ({ id: await createRule(user, body) }), { admin: true });
