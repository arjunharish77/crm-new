import { getCommunicationGatesForPlatform } from "@/lib/server/comm-gates";
import { gateErrorResponse } from "@/lib/server/comm-gates-http";
import { noStore, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P2 WP-A, Super Admin, read only: the emergency stop, the Communications feature
// catalogue and every workspace's feature states (missing row = off).
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    return noStore(await getCommunicationGatesForPlatform());
  } catch (error) {
    return gateErrorResponse(error, "gates_list");
  }
}
