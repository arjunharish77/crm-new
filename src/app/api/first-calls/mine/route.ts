import { firstCallRoute } from "@/lib/server/first-call/http";
import { myOffers } from "@/lib/server/first-call/list";

/** What this person is asked to call right now. */
export const GET = (request: Request) => firstCallRoute(request, myOffers);
