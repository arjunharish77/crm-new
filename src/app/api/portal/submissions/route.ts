import { jsonBody } from "@/lib/server/portals/body";
import { submissionList } from "@/lib/server/portals/page";
import { personRoute, reply } from "@/lib/server/portals/site-http";
import { startSubmission } from "@/lib/server/portals/submissions";

export const GET = personRoute(async ({ site, account }) => ({ submissions: await submissionList(site, account) }));
export const POST = personRoute(async ({ request, site, account }) => reply(await startSubmission(site, account, await jsonBody(request, 16384)), 201), "changes");
