import { getEmergencyStopForPlatform, setCommunicationEmergencyStop } from "@/lib/server/comm-gates";
import { gateErrorResponse } from "@/lib/server/comm-gates-http";
import { noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P2 WP-A, Super Admin: the platform emergency stop for ALL tenant communications.
// GET: current state. PUT { active, reason, confirmation: "STOP" | "RESUME", expectedVersion }:
// start or lift it, audited in PlatformAuditLog in the same transaction. Platform sign-in and
// security email is never affected.
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    return noStore(await getEmergencyStopForPlatform());
  } catch (error) {
    return gateErrorResponse(error, "stop_status");
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    return noStore(await setCommunicationEmergencyStop(admin, await readJsonBody(request), requestContext(request)));
  } catch (error) {
    return gateErrorResponse(error, "stop_change");
  }
}
