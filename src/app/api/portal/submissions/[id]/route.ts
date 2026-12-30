import { jsonBody } from "@/lib/server/portals/body";
import { submissionDetail } from "@/lib/server/portals/page";
import { personRoute } from "@/lib/server/portals/site-http";
import { saveAnswers } from "@/lib/server/portals/submissions";

export const GET = personRoute(async ({ site, account, params }) => ({ submission: await submissionDetail(site, account, params.id) }));
export const PATCH = personRoute(async ({ request, site, account, params }) => saveAnswers(site, account, params.id, await jsonBody(request, 512 * 1024)));
