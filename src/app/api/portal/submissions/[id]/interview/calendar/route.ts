import { calendarForPerson } from "@/lib/server/portals/interviews";
import { personRoute } from "@/lib/server/portals/site-http";

/** The booked interview for the calendar of a phone or computer. */
export const GET = personRoute(async ({ site, account, params }) => new Response(await calendarForPerson(site, account, params.id), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="interview.ics"', "Cache-Control": "no-store" } }), 60);
