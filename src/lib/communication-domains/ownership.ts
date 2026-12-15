import { isPlatformDomain } from "@comm/contracts/provisioning";

// P2 domain setup (p2-1 task 1.1): who may claim a domain. The same rules run in SQL (the
// comm_domain_ownership_guard trigger, migration 0173), so a race between two workspaces can't get
// past them; this pure version gives the caller a stable code before any write. Messages never say
// which workspace owns a name.

export type DomainClaimCode =
  | "OK"
  | "DOMAIN_PLATFORM_RESERVED"
  | "DOMAIN_OWNED_ELSEWHERE"
  | "DOMAIN_OVERLAP_ELSEWHERE"
  | "DOMAIN_ALREADY_ADDED";

export type OwnershipRow = { domain: string; scope: "TENANT" | "PLATFORM"; tenantId: string | null };

export function domainsOverlap(a: string, b: string) {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

export function checkDomainClaim(input: { domain: string; tenantId: string; rows: readonly OwnershipRow[]; exception?: boolean }): DomainClaimCode {
  if (isPlatformDomain(input.domain)) return "DOMAIN_PLATFORM_RESERVED";
  let overlap = false;
  for (const row of input.rows) {
    if (!domainsOverlap(row.domain, input.domain)) continue;
    if (row.scope === "PLATFORM") return "DOMAIN_PLATFORM_RESERVED";
    if (row.tenantId === input.tenantId) {
      if (row.domain === input.domain) return "DOMAIN_ALREADY_ADDED";
      continue;
    }
    if (row.domain === input.domain) return "DOMAIN_OWNED_ELSEWHERE";
    overlap = true;
  }
  if (overlap && !input.exception) return "DOMAIN_OVERLAP_ELSEWHERE";
  return "OK";
}

/** The SQL trigger raises these names; map them back to the same stable codes. */
export function claimCodeFromDatabaseError(error: unknown): DomainClaimCode | null {
  const message = error instanceof Error ? error.message : String(error ?? "");
  for (const code of ["DOMAIN_PLATFORM_RESERVED", "DOMAIN_OWNED_ELSEWHERE", "DOMAIN_OVERLAP_ELSEWHERE"] as const) {
    if (message.includes(code)) return code;
  }
  return null;
}
