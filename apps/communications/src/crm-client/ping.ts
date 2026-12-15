import { COMM_CONTRACT_VERSION, PingResponse } from "../../../../packages/communication-contracts/src/index";
import type { CheckResult } from "../db";
import type { CrmClient } from "./client";

// Communications P1 WP-3: the sender's `crm_ping` readiness check. Ready only when the CRM answers
// the signed ping with 200 and the same contract version, which proves at once that web is
// reachable on comm-net, COMM_INTERNAL_API_ENABLED is on, both sides hold the same signing key and
// the clocks agree within 60 s. Failure codes are the client's (CRM_NOT_FOUND, CRM_UNREACHABLE,
// CRM_TIMEOUT, ...), plus CRM_CONTRACT_MISMATCH. A success is reused for `cacheMs` so frequent
// readiness probes don't each add a nonce row; a failure is never cached.

export function createCrmPingCheck(client: CrmClient, options: { cacheMs?: number; now?: () => number } = {}) {
  const cacheMs = options.cacheMs ?? 10_000;
  const now = options.now ?? Date.now;
  let lastOk = -Infinity;
  return async (): Promise<CheckResult> => {
    if (now() - lastOk < cacheMs) return { ok: true };
    const result = await client.call("ping", { contractVersion: COMM_CONTRACT_VERSION }, PingResponse);
    if (!result.ok) return { ok: false, code: result.code };
    if (result.data.contractVersion !== COMM_CONTRACT_VERSION) return { ok: false, code: "CRM_CONTRACT_MISMATCH" };
    lastOk = now();
    return { ok: true };
  };
}
