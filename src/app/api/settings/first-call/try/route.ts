import { firstCallRoute } from "@/lib/server/first-call/http";
import { tryRules } from "@/lib/server/first-call/settings";

/** What would happen with this lead. Changes nothing. */
export const POST = (request: Request) => firstCallRoute(request, (user, body) => tryRules(user, body), { admin: true });
