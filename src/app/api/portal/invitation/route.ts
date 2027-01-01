import { jsonBody } from "@/lib/server/portals/body";
import { openInvitation } from "@/lib/server/portals/invitations";
import { siteRoute } from "@/lib/server/portals/site-http";

/** A link that was sent from the CRM: where its code would go, in part. The secret travels in the body, never in an address. */
export const POST = siteRoute(async ({ request, site }) => openInvitation(site, (await jsonBody(request, 1024) as { invite?: unknown } | null)?.invite), "sign-in");
