import { firstCallRoute } from "@/lib/server/first-call/http";
import { orderRules } from "@/lib/server/first-call/settings";

export const PUT = (request: Request) => firstCallRoute(request, (user, body) => orderRules(user, body), { admin: true });
