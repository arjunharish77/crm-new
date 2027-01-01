import { jsonBody } from "@/lib/server/portals/body";
import { askQuestion, listMessages } from "@/lib/server/portals/messages";
import { personRoute, reply } from "@/lib/server/portals/site-http";

export const GET = personRoute(async ({ site, account, url }) => listMessages(site, account, url.searchParams.get("submission")?.slice(0, 64) || null));
export const POST = personRoute(async ({ request, site, account }) => reply(await askQuestion(site, account, await jsonBody(request, 32 * 1024)), 201), "changes");
