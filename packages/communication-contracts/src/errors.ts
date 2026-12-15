import { z } from "zod";

// Stable error codes shared by the CRM operations and the service (p1-1 Task P1-1.1): the spec §6
// list plus the claim-fence and lifecycle codes the private operations add. Codes only; never
// values, recipients or provider text.
export const COMM_SPEC_ERROR_CODES = [
  "FORBIDDEN",
  "FEATURE_DISABLED",
  "DOMAIN_UNVERIFIED",
  "CONSENT_REQUIRED",
  "SUPPRESSED",
  "QUOTA_EXCEEDED",
  "INSUFFICIENT_CREDITS",
  "APPROVAL_REQUIRED",
  "CONNECTOR_UNHEALTHY",
  "PROVIDER_UNSUPPORTED",
] as const;

export const COMM_OPERATION_ERROR_CODES = [
  "CLAIM_NOT_FOUND",
  "CLAIM_SUPERSEDED",
  "CLAIM_EXPIRED",
  "EXPIRED",
  "PAYLOAD_CONSUMED",
  "UNKNOWN_ACCEPTANCE_OPEN",
  // WP-5 (2026-12-13): outcome evidence checks, payload availability and the P1 tenant switch.
  "OUTCOME_EVIDENCE_MISSING",
  "OUTCOME_EVIDENCE_MISMATCH",
  "OUTCOME_CONFLICT",
  "PAYLOAD_NOT_AVAILABLE",
  "TENANT_DISPATCH_DISABLED",
  // WP-5 release (2026-12-13): a release refused because an attempt for this claim generation already
  // has a recorded result (report the outcome instead). An open attempt is UNKNOWN_ACCEPTANCE_OPEN.
  "ATTEMPT_RECORDED",
] as const;

export const COMM_ERROR_CODES = [...COMM_SPEC_ERROR_CODES, ...COMM_OPERATION_ERROR_CODES] as const;
export type CommErrorCode = (typeof COMM_ERROR_CODES)[number];
export const CommErrorCodeSchema = z.enum(COMM_ERROR_CODES);

export function isCommErrorCode(value: unknown): value is CommErrorCode {
  return typeof value === "string" && (COMM_ERROR_CODES as readonly string[]).includes(value);
}
