import {
  ProvisioningClaimResponse,
  ProvisioningReportResponse,
  type ProvisioningClaimRequest,
  type ProvisioningReportRequest,
} from "../../../../packages/communication-contracts/src/provisioning";
import type { CrmCallResult, CrmClient } from "../crm-client/client";
import { CrmOperationError, type ProvisioningCrmClient } from "./workload";

// The provisioner's view of the two signed CRM operations, over P1 WP-3's signed client
// (crm-client/client.ts: signing, body limit, timeout, no redirects, strict reply schema).
//   provisioning/claim   -> POST /api/internal/communications/provisioning/claim
//   provisioning/report  -> POST /api/internal/communications/provisioning/report
// A refusal becomes CrmOperationError with the CRM operation code when it sent one (e.g. CLAIM_SUPERSEDED
// for a 409 fence refusal), otherwise WP-3's stable code (CRM_REJECTED,
// CRM_NOT_FOUND when the internal API is off or the signature was refused, ...).

export const PROVISIONING_CLAIM_OPERATION = "provisioning/claim";
export const PROVISIONING_REPORT_OPERATION = "provisioning/report";

function unwrap<T>(result: CrmCallResult<T>): T {
  if (result.ok) return result.data;
  throw new CrmOperationError(result.crmError ?? result.code, result.status ?? 0);
}

export function createProvisioningCrmClient(client: CrmClient): ProvisioningCrmClient {
  return {
    async claim(request: ProvisioningClaimRequest) {
      return unwrap(await client.call(PROVISIONING_CLAIM_OPERATION, request, ProvisioningClaimResponse));
    },
    async report(request: ProvisioningReportRequest) {
      return unwrap(await client.call(PROVISIONING_REPORT_OPERATION, request, ProvisioningReportResponse));
    },
  };
}
