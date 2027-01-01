import { jsonBody } from "@/lib/server/portals/body";
import { personRoute } from "@/lib/server/portals/site-http";
import { sendIn, takeBack } from "@/lib/server/portals/submissions";

export const POST = personRoute(async ({ request, site, account, params, ip }) => sendIn(site, account, params.id, await jsonBody(request, 8192), ip), "changes");
/** It waits for a payment and is taken back, to change something. */
export const DELETE = personRoute(async ({ site, account, params }) => takeBack(site, account, params.id), "changes");
