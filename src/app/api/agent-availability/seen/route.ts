import { firstCallRoute } from "@/lib/server/first-call/http";
import { sawPerson } from "@/lib/server/first-call/presence";

/** The CRM is being used: whoever is Online stays Online, or is it again after they were away. */
export const POST = (request: Request) => firstCallRoute(request, sawPerson);
