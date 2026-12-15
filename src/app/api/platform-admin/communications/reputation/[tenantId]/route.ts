import { applyReputationActionForPlatform, getReputationDetailForPlatform } from "@/lib/server/comm-reputation";
import { reputationErrorResponse } from "@/lib/server/comm-reputation-http";
import { noStore, readJsonBody, requestContext, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P3 WP-3K, Super Admin: one workspace's email reputation.
// GET: workspace and sending-domain states, 7-day / 24-hour rates per workspace, domain and sender,
// warm-up and the history. POST { action: RESTORE | PAUSE | RESTRICT | WARMUP, scope, domainId?, reason,
// confirmation, expectedVersion, warmupStage?, capOverride? }: only a Super Admin restores (P3-Q12);
// every action needs a reason and is audited in PlatformAuditLog in the same transaction.
export async function GET(request: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  try {
    await requireConsoleAdmin(request);
    const { tenantId } = await params;
    return noStore(await getReputationDetailForPlatform(tenantId));
  } catch (error) {
    return reputationErrorResponse(error, "reputation_detail");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const { tenantId } = await params;
    return noStore(await applyReputationActionForPlatform(admin, tenantId, await readJsonBody(request), requestContext(request)));
  } catch (error) {
    return reputationErrorResponse(error, "reputation_action");
  }
}
