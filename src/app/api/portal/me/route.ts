import { saveProfile } from "@/lib/server/portals/accounts";
import { jsonBody } from "@/lib/server/portals/body";
import { shownAccount } from "@/lib/server/portals/site";
import { personRoute } from "@/lib/server/portals/site-http";

export const GET = personRoute(async ({ account }) => ({ account: shownAccount(account) }));
export const PATCH = personRoute(async ({ request, site, account }) => ({ account: await saveProfile(site, account, await jsonBody(request, 8192)) }));
