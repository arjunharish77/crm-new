import type { Queryable } from "@/lib/db/query";
import {
  CANARY_SOURCES,
  DEFAULT_EMAIL_ROUTING,
  DEFAULT_MARKETING_PURPOSE,
  normalizeEmailRoutingState,
  type CanarySource,
  type EmailRouting,
} from "@/lib/communication-routing/email-routing";

// Communications P2 WP-N: the one read of a workspace's email route ("TenantEmailRouting", migration
// 0195), kept dependency-free so the legacy enqueue path and the B10 worker (communications.ts) can use
// it on their own transaction. A missing row is LEGACY; an unknown stored state throws (fail closed: a
// message is never routed on a guess). The table has a SELECT-only tenant policy, so the restricted
// runtime login reads its own workspace's row; the owner path reads any.
//
// The deploy order is migration first: before 0195 the table is missing and the read errors, which
// stops email enqueue rather than silently choosing a route.

export const EMAIL_ROUTING_COLUMNS = `state, "canaryPercent", "canaryUserIds", "canarySources", "marketingPurposeKey", "canaryStartedAt", "sesSince", "legacyRollbackUntil", "blockedAt", version`;
export const EMAIL_ROUTING_SQL = `/* communication email route */ select ${EMAIL_ROUTING_COLUMNS} from "TenantEmailRouting" where "tenantId" = $1`;

type RoutingRow = {
  state?: string | null; canaryPercent?: number | null; canaryUserIds?: string[] | null; canarySources?: string[] | null; marketingPurposeKey?: string | null;
  canaryStartedAt?: Date | string | null; sesSince?: Date | string | null; legacyRollbackUntil?: Date | string | null; blockedAt?: Date | string | null; version?: number | null;
};

const date = (value: Date | string | null | undefined) => (value ? (value instanceof Date ? value : new Date(value)) : null);

export function emailRoutingFromRow(row: RoutingRow | null | undefined): EmailRouting {
  if (!row) return { ...DEFAULT_EMAIL_ROUTING, canaryUserIds: [], canarySources: [] };
  return {
    state: normalizeEmailRoutingState(row.state ?? null),
    canaryPercent: Number(row.canaryPercent ?? 0),
    canaryUserIds: Array.isArray(row.canaryUserIds) ? row.canaryUserIds.map(String) : [],
    canarySources: (Array.isArray(row.canarySources) ? row.canarySources : []).filter((source): source is CanarySource => (CANARY_SOURCES as readonly string[]).includes(source)),
    marketingPurposeKey: row.marketingPurposeKey || DEFAULT_MARKETING_PURPOSE,
    canaryStartedAt: date(row.canaryStartedAt),
    sesSince: date(row.sesSince),
    legacyRollbackUntil: date(row.legacyRollbackUntil),
    blockedAt: date(row.blockedAt),
    version: Number(row.version ?? 0),
  };
}

/** The workspace's email route, read on the caller's connection or transaction. */
export async function readEmailRouting(client: Queryable, tenantId: string, options: { forUpdate?: boolean } = {}): Promise<EmailRouting> {
  const result = await client.query<RoutingRow>(options.forUpdate ? `${EMAIL_ROUTING_SQL} for update` : EMAIL_ROUTING_SQL, [tenantId]);
  return emailRoutingFromRow(result?.rows?.[0]);
}
