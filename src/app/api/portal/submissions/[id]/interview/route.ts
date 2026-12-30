import { jsonBody } from "@/lib/server/portals/body";
import { bookInterview, cancelByPerson, timesForPerson } from "@/lib/server/portals/interviews";
import { personRoute } from "@/lib/server/portals/site-http";

/** The times that can be chosen now. */
export const GET = personRoute(async ({ site, account, params }) => timesForPerson(site, account, params.id), 200);
export const POST = personRoute(async ({ request, site, account, params }) => bookInterview(site, account, params.id, await jsonBody(request, 4096)), 60);
export const DELETE = personRoute(async ({ site, account, params }) => cancelByPerson(site, account, params.id), 60);
