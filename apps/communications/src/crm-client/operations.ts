import {
  ClaimResponse,
  COMM_CONTRACT_VERSION,
  EligibilityResponse,
  OutcomeResponse,
  PayloadResponse,
  ReleaseResponse,
} from "../../../../packages/communication-contracts/src/index";
import { CrmOperationError, type CrmOperations } from "../dispatch/types";
import type { CrmCallResult, CrmClient, CrmClientErrorCode } from "./client";

// Wiring WP-6 ↔ WP-3: the dispatcher's CrmOperations on top of the signed CRM client, without
// changing the client's result type. Each operation posts the contract envelope (contractVersion
// first) and validates the 200 reply with the contract schema (the client does that); a failure is
// thrown as CrmOperationError so the dispatcher's reporter can decide whether to keep a report:
//   retryable: false  the CRM answered 4xx with a refusal (CRM_REJECTED: 409/422 claim superseded,
//                     evidence mismatch, conflict …), or the request itself is invalid / too large;
//                     retrying the same request can't succeed.
//   retryable: true   network, timeout, 5xx, a malformed 200, missing local keys, and 404.
// 404 is deliberately retryable: the CRM answers a uniform 404 for "internal API off", a refused
// signature (key rotation mismatch) and clock skew, which an operator fixes; dropping outcome
// reports then would lose results that are already recorded in comm.attempt_result.
// The error code is the client's code, or the CRM's own error code when the client recognised it.

const NOT_RETRYABLE: ReadonlySet<CrmClientErrorCode> = new Set(["CRM_REJECTED", "CRM_REQUEST_INVALID", "CRM_REQUEST_TOO_LARGE"]);


function unwrap<T>(result: CrmCallResult<T>): T {
  if (result.ok) return result.data;
  throw new CrmOperationError(result.crmError ?? result.code, { retryable: !NOT_RETRYABLE.has(result.code), status: result.status ?? null });
}

/**
 * `includeTenant` (P2 WP-J): asked on every claim; true only while this sender's tenant adapter is
 * usable (COMM_TENANT_SEND_ENABLED=true and the tenant credential file readable). Otherwise the CRM
 * never hands this sender a tenant claim.
 */
export const CLAIM_TIMEOUT_MS = 10_000;

export function createCrmOperations(client: CrmClient, options: { includeTenant?: () => boolean } = {}): CrmOperations {
  const operations: CrmOperations = {
    async claim({ workload, batchSize }) {
      const includeTenant = options.includeTenant?.() === true;
      // Review fix (22 Dec 2026, finding 3): a claim commits leases on the CRM side; giving up after 2.5 s while the
      // CRM still commits would leave claimed rows this sender doesn't know (5-minute lease, one attempt spent each).
      const data = unwrap(await client.call("claim", { contractVersion: COMM_CONTRACT_VERSION, workload, batchSize, ...(includeTenant ? { includeTenant: true } : {}) }, ClaimResponse, { timeoutMs: CLAIM_TIMEOUT_MS }));
      return data.claims;
    },
    async eligibility({ claimId, generation }) {
      const data = unwrap(await client.call("eligibility", { contractVersion: COMM_CONTRACT_VERSION, claimId, generation }, EligibilityResponse));
      return data.ok ? { ok: true as const } : { ok: false as const, errorCode: data.errorCode ?? "INELIGIBLE" };
    },
    async payload({ claimId, generation }) {
      const data = unwrap(await client.call("payload", { contractVersion: COMM_CONTRACT_VERSION, claimId, generation }, PayloadResponse));
      return { subject: data.subject, html: data.html, text: data.text, ...(data.headers ? { headers: data.headers } : {}) };
    },
    async reportOutcome(report) {
      unwrap(await client.call("outcome", { contractVersion: COMM_CONTRACT_VERSION, ...report }, OutcomeResponse));
    },
    async releaseClaim({ claimId, generation, reason }) {
      const data = unwrap(await client.call("release", { contractVersion: COMM_CONTRACT_VERSION, claimId, generation, reason }, ReleaseResponse));
      return { released: data.released, status: data.status };
    },
  };
  return Object.freeze(operations);
}
