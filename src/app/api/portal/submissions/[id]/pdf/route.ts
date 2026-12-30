import { sheetForPerson } from "@/lib/server/portals/sheet";
import { sheetResponse } from "@/lib/server/portals/sheet-pdf";
import { personRoute } from "@/lib/server/portals/site-http";

/** The person's own application or request as a PDF. */
export const GET = personRoute(async ({ site, account, params }) => sheetResponse(await sheetForPerson(site, account, params.id)));
