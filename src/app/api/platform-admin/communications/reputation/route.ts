import { getReputationOverviewForPlatform, updateReputationSettingsForPlatform } from "@/lib/server/comm-reputation";
import { reputationErrorResponse } from "@/lib/server/comm-reputation-http";
import { noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P3 WP-3K, Super Admin: email reputation and sending safety across workspaces.
// GET: mode (observe / enforce), thresholds and warm-up settings, shared SES account status (read only,
// from what the communications service records), every workspace's state, rates and warm-up, and the
// latest history. PUT { ...settings, reason, expectedVersion }: change the thresholds, window minimums,
// warm-up or the account quota, audited in PlatformAuditLog in the same transaction.
export async function GET(request: Request) {
  try {
    await requireConsoleAdmin(request);
    return noStore(await getReputationOverviewForPlatform());
  } catch (error) {
    return reputationErrorResponse(error, "reputation_overview");
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    return noStore(await updateReputationSettingsForPlatform(admin, await readJsonBody(request), requestContext(request)));
  } catch (error) {
    return reputationErrorResponse(error, "reputation_settings");
  }
}
