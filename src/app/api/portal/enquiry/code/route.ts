import { jsonBody } from "@/lib/server/portals/body";
import { sendEnquiryCode } from "@/lib/server/portals/enquiry";
import { openRoute } from "@/lib/server/portals/site-http";

/** The code for an enquiry that needs one: the same body as the enquiry itself, and the way to send it. */
export const POST = openRoute(async ({ request, site, ip }) => sendEnquiryCode(site, await jsonBody(request, 64 * 1024), ip), "sign-in");
