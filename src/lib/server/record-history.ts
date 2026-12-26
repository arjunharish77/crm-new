import { query, queryOne } from "@/lib/db/query";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { groupChangeEntries, loadHistoryContext, toChangeEntry, type AuditRowLike } from "@/lib/server/change-history";
import { decodeFeedCursor, encodeFeedCursor } from "@/lib/server/record-feed";
import type { ChangeEntry, HistoryPage } from "@/types/record-feed";

// The History tab: the record's own field changes, grouped per save,
// 25 items a page. Rows are read HISTORY_WINDOW at a time; when the window is full its last group
// may continue in the next window, so it is held back and the cursor stops before it.
export const HISTORY_PAGE_SIZE = 25;
export const HISTORY_WINDOW = 80;
const MAX_EMPTY_WINDOWS = 5;

type HistoryRow = AuditRowLike & { cursorAt?: string };
type HistoryUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null };

export const RECORD_HISTORY_TYPES = ["LEAD", "OPPORTUNITY", "CASE", "APPLICATION", "TASK"] as const;
export type RecordHistoryType = (typeof RECORD_HISTORY_TYPES)[number];

function isPartnerLogin(user: HistoryUser): boolean {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  return !!((user as { isPartner?: boolean | null }).isPartner || permissions?.isPartnerRole);
}

// Only someone who can open the record sees its history, by the record's own rule.
export async function assertCanOpen(user: HistoryUser, entityType: RecordHistoryType, entityId: string) {
  let found: unknown = true;
  // Cases are for the workspace's own people (every /api/cases route refuses a partner login).
  if (entityType === "CASE") found = isPartnerLogin(user) ? null : await (await import("@/lib/repositories/cases-postgres")).getCaseForTenant(user as any, entityId);
  else if (entityType === "APPLICATION") found = await (await import("@/lib/repositories/applications-postgres")).getApplication(user as any, entityId);
  else await assertRecordVisibleForUser(user as any, entityType, entityId);
  if (!found) throw new Error("HISTORY_NOT_FOUND");
}

// The lead a case or task is about: when names are hidden from this person, it's taken out of the texts too.
export async function linkedLeadName(tenantId: string, entityType: RecordHistoryType, entityId: string): Promise<string | null> {
  const source = entityType === "CASE" ? { table: "Case", column: "relatedLeadId" } : entityType === "TASK" ? { table: "Task", column: "leadId" } : null;
  if (!source) return null;
  const row = await queryOne<{ name: string | null }>(`select l.name from "${source.table}" r join "Lead" l on l.id = r."${source.column}" and l."tenantId" = r."tenantId" where r."tenantId" = $1 and r.id = $2`, [tenantId, entityId]);
  return row?.name ?? null;
}

export async function getRecordHistoryForUser(user: HistoryUser, entityType: RecordHistoryType, entityId: string, cursorValue: string | null | undefined): Promise<HistoryPage> {
  try {
    await assertCanOpen(user, entityType, entityId);
  } catch {
    throw new Error("HISTORY_NOT_FOUND");
  }
  if (!user.tenantId) return { items: [], nextCursor: null };
  const tenantUser = user as HistoryUser & { tenantId: string };
  // Field permissions can differ per opportunity type.
  const typeId = entityType === "OPPORTUNITY"
    ? (await queryOne<{ typeId: string | null }>(`select "opportunityTypeId" as "typeId" from "Opportunity" where "tenantId" = $1 and id = $2`, [user.tenantId, entityId]))?.typeId ?? null
    : null;
  const leadName = await linkedLeadName(user.tenantId, entityType, entityId);
  // A window with nothing to show (uncatalogued fields, no-op saves) would hide older history, so
  // keep reading further windows, a few at most.
  let cursorText = cursorValue;
  let page: HistoryPage = { items: [], nextCursor: null };
  for (let attempt = 0; attempt < MAX_EMPTY_WINDOWS; attempt++) {
    page = await historyWindow(tenantUser, entityType, entityId, typeId, cursorText, leadName);
    if (page.items.length || !page.nextCursor) break;
    cursorText = page.nextCursor;
  }
  return page;
}

async function historyWindow(user: HistoryUser & { tenantId: string }, entityType: RecordHistoryType, entityId: string, typeId: string | null, cursorValue: string | null | undefined, leadName: string | null): Promise<HistoryPage> {
  const cursor = decodeFeedCursor(cursorValue);
  const values: unknown[] = [user.tenantId, entityType, entityId];
  let cursorSql = "";
  if (cursor) {
    values.push(cursor.at, cursor.id);
    cursorSql = ` and ("createdAt", id) < ($4::timestamptz, $5)`;
  }
  // An application's history has its documents in it.
  const recordSql = entityType === "APPLICATION"
    ? `(("entityType" = $2 and "entityId" = $3) or ("entityType" = 'APPLICATION_DOCUMENT' and "entityId" in (select id from "ApplicationDocument" where "tenantId" = $1 and "applicationId" = $3)))`
    : `"entityType" = $2 and "entityId" = $3`;
  values.push(HISTORY_WINDOW);
  const rows = await query<HistoryRow>(
    `select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt",
            to_char("createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorAt"
       from "AuditLog"
      where "tenantId" = $1 and ${recordSql}${cursorSql}
      order by "createdAt" desc, id desc
      limit $${values.length}`,
    values,
  );
  const ctx = await loadHistoryContext(user, rows, { leadName });
  const entries = rows
    .map((row) => ({ row, entry: toChangeEntry(row, ctx, { type: entityType, typeId }) }))
    .filter((item): item is { row: HistoryRow; entry: ChangeEntry } => !!item.entry);
  const groups = groupChangeEntries(entries.map((item) => item.entry));
  const windowFull = rows.length === HISTORY_WINDOW;
  let keep = Math.min(groups.length, HISTORY_PAGE_SIZE);
  if (windowFull && keep === groups.length) keep = Math.max(0, keep - 1);
  const items = groups.slice(0, keep);
  const more = windowFull || groups.length > keep;
  if (!more) return { items, nextCursor: null };
  // The cursor is the oldest row of the last item kept: the first row of the next item minus one.
  const nextGroupFirstId = groups[keep]?.id;
  const cutIndex = nextGroupFirstId ? entries.findIndex((item) => item.entry.id === nextGroupFirstId) : -1;
  const lastKept = cutIndex > 0 ? entries[cutIndex - 1].row : keep === 0 ? null : entries[entries.length - 1].row;
  const anchor = lastKept ?? rows[rows.length - 1];
  const at = anchor.cursorAt ?? (anchor.createdAt instanceof Date ? anchor.createdAt.toISOString() : new Date(anchor.createdAt).toISOString());
  return { items, nextCursor: encodeFeedCursor({ at, id: anchor.id }) };
}
