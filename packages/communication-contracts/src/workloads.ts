// The six communications workloads (P1_PLAN §1 goal 4). Only the first four can be claimed from the
// CRM; `events` (SQS intake) and `provisioning` (P2) are never claimable (p1-2 Task P1-2.4).
export const COMM_WORKLOADS = ["auth", "interactive", "transactional", "campaign", "events", "provisioning"] as const;
export type CommWorkload = (typeof COMM_WORKLOADS)[number];

export const COMM_CLAIMABLE_WORKLOADS = ["auth", "interactive", "transactional", "campaign"] as const;
export type CommClaimableWorkload = (typeof COMM_CLAIMABLE_WORKLOADS)[number];

export function isCommWorkload(value: unknown): value is CommWorkload {
  return typeof value === "string" && (COMM_WORKLOADS as readonly string[]).includes(value);
}

export function isCommClaimableWorkload(value: unknown): value is CommClaimableWorkload {
  return typeof value === "string" && (COMM_CLAIMABLE_WORKLOADS as readonly string[]).includes(value);
}

/**
 * Parses a comma list such as `COMM_DISPATCH_WORKLOADS=auth,transactional`. Blank means none.
 * Duplicates collapse; anything that is not a claimable workload is reported (by name only).
 */
export function parseClaimableWorkloadList(
  text: string | undefined,
): { ok: true; workloads: CommClaimableWorkload[] } | { ok: false; invalid: string[] } {
  const items = (text ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  const invalid = items.filter(item => !isCommClaimableWorkload(item));
  if (invalid.length) return { ok: false, invalid };
  return { ok: true, workloads: [...new Set(items as CommClaimableWorkload[])] };
}
