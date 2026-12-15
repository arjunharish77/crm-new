import { PingRequest, type PingResponse } from "@comm/contracts/envelopes";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import { commInternalRoute } from "@/lib/server/comm-internal-route";

// Communications P1 WP-3 (p1-1 Task P1-1.6): the signed ping. The communications sender calls it
// for its `crm_ping` readiness check (P1 release step 4). 404 unless COMM_INTERNAL_API_ENABLED=true
// and the request carries a fresh, valid, unreplayed service signature (comm-internal-route.ts).

function crmVersion() {
  const value = process.env.CRM_VERSION?.trim() ?? "";
  return /^[A-Za-z0-9._:+-]{1,64}$/.test(value) ? value : "unknown";
}

export async function POST(request: Request) {
  return commInternalRoute(request, PingRequest, async () => {
    const body: PingResponse = { ok: true, version: crmVersion(), contractVersion: COMM_CONTRACT_VERSION, serverTime: new Date().toISOString() };
    return body;
  });
}
