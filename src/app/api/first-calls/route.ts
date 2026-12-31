import { firstCallRoute } from "@/lib/server/first-call/http";
import { listFirstCalls } from "@/lib/server/first-call/list";

/** The first calls this person may see: their own, those of the people they look after, or all. */
export const GET = (request: Request) => firstCallRoute(request, (user) => listFirstCalls(user, new URL(request.url).searchParams));
