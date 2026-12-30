import { jsonBody } from "@/lib/server/portals/body";
import { checkEligibility } from "@/lib/server/portals/catalogue";
import { openRoute } from "@/lib/server/portals/site-http";

export const POST = openRoute(async ({ request, site }) => checkEligibility(site, await jsonBody(request, 8192)), 120);
