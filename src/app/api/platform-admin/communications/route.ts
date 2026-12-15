import {
  changePlatformEmailRoute,
  getPlatformEmailRouteStatus,
  parseInput,
  routeChangeSchema,
} from "@/lib/server/platform-comm-console";
import { consoleErrorResponse, noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P1-4.7: the platform (authentication/system) email route. Super Admin only.
// GET: current route, canary users (masked), platform admins (always canary subjects) and how many
// queued SES intents each possible switch would cancel. PATCH: change the route with a typed
// confirmation (equal to the new route) and a reason; audited in the same transaction, and queued
// SES intents the new route no longer allows are cancelled (owner decision 2026-12-13).
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    return noStore(await getPlatformEmailRouteStatus());
  } catch (error) {
    return consoleErrorResponse(error, "route_status");
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const input = parseInput(routeChangeSchema, await readJsonBody(request));
    return noStore(await changePlatformEmailRoute(admin, input, requestContext(request)));
  } catch (error) {
    return consoleErrorResponse(error, "route_change");
  }
}
