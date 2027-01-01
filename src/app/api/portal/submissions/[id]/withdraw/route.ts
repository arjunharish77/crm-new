import { personRoute } from "@/lib/server/portals/site-http";
import { withdraw } from "@/lib/server/portals/submissions";

export const POST = personRoute(async ({ site, account, params }) => { await withdraw(site, account, params.id); }, "changes");
