import { getCommunicationsPlatformHealth } from "@/lib/server/comm-platform-health";
import { consoleErrorResponse, noStore, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P2 WP-M, Super Admin: email platform health (read only). Service heartbeats and
// readiness, queue ages, SES quota headroom, quarantine and dead letters, stuck outcomes, the latest
// credit reconciliation, and each workspace's route and reputation. Links the existing consoles.
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    return noStore(await getCommunicationsPlatformHealth());
  } catch (error) {
    return consoleErrorResponse(error, "email_health");
  }
}
