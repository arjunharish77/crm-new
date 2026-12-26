import { query } from "@/lib/db/query";
import { describeExportFilters, fieldWords } from "@/lib/export-filter-words";
import type { FieldPermissionModule } from "@/lib/field-permission-map";
import { isFieldHidden } from "@/lib/server/record-privacy";
import {
  ACTIVITY_COUNT_LIMIT, DIRECT_DOWNLOADS, PRIVACY_EXPORT_KEY, activityPaging, directDownloadHolds, exportModuleFilter, exportModuleKey, exportModuleLabel,
  type ActivityRange, type DirectDownload, type ExportSource,
} from "@/lib/security-activity";
import type { SqlQuery } from "@/lib/server/sign-in-activity";

// Settings › Security & compliance › Export activity (old checklist #38 / #121): who took data out.
// Read-only, for workspace admins (the route checks). It shows facts about each export (who, what,
// how many rows, approval, downloads), never the exported data, and reads only this workspace's rows.
//
// Sources, all the places that record an export today:
//   "ExportRequest"   every queued export: lists, reports, form submissions, users, the audit log, and
//                     the file of a scheduled report ("ReportEmailDelivery" points at it);
//   "PrivacyRequest"  a person's data exported on request (requestType EXPORT);
//   "AuditLog"        the downloads that are sent to the browser at once and leave only an audit line: the kinds in
//                     DIRECT_DOWNLOADS (email campaign figures, a dashboard tab as PDF, a payout statement, a partner
//                     invoice, an import's report, an app's delivery log). A call recording is not one of them (owner
//                     decision 11, 25 Dec 2026): its line stays in the audit log only. And for the two above: who
//                     approved (UPDATE of EXPORT_REQUEST) and every DOWNLOAD of the file.

export type ExportActivityFilters = { userId?: string | null; module?: string | null };
type Admin = { id: string; tenantId: string | null; role?: unknown; permissionTemplates?: any[] | null };

/** People shown in "By person". */
const TOP_PEOPLE = 8;
const ROWS_NUMBER = `case when (a.metadata->>'rows') ~ '^[0-9]{1,9}$' then (a.metadata->>'rows')::int end`;
// The kinds are constants of this code (security-activity.ts), never anything a person typed.
const DIRECT_KINDS = Object.entries(DIRECT_DOWNLOADS) as Array<[string, DirectDownload]>;
const directMatch = (kind: DirectDownload) => `(a."entityType" = '${kind.entityType}' and a.action = '${kind.action}')`;
const DIRECT_KEY = `case ${DIRECT_KINDS.map(([key, kind]) => `when ${directMatch(kind)} then '${key}'`).join(" ")} end`;
const DIRECT_FORMAT = `case ${DIRECT_KINDS.map(([, kind]) => `when ${directMatch(kind)} then '${kind.format}'`).join(" ")} end`;
const DIRECT_WHERE = DIRECT_KINDS.map(([, kind]) => directMatch(kind)).join(" or ");
const TABLE_KEY = `case when er."moduleName" = 'REPORTS' and er.filters->>'reportKind' = 'TABLE' then 'TABLE:' || coalesce(er.filters->>'table', '') else er."moduleName" end`;

// The three sources as one list. $1 workspace, $2 from, $3 before.
function listBranches(tenantId: string, range: ActivityRange, filters: ExportActivityFilters, take: number) {
  const values: unknown[] = [tenantId, range.from, range.before];
  const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const cut = ` limit ${add(take)}`;
  const person = filters.userId ? add(filters.userId) : null;
  const what = exportModuleFilter(filters.module);
  const wants = (source: ExportSource) => what.source === null || what.source === source;
  const branches: string[] = [];
  if (wants("export")) {
    const where = [`er."tenantId" = $1`, `er."queuedAt" >= $2`, `er."queuedAt" < $3`];
    if (person) where.push(`er."userId" = ${person}`);
    if (what.moduleName) where.push(`er."moduleName" = ${add(what.moduleName)}`);
    if (typeof what.table === "string") where.push(`er.filters->>'reportKind' = 'TABLE'`, `er.filters->>'table' = ${add(what.table)}`);
    else if (what.table === null) where.push(`coalesce(er.filters->>'reportKind', '') <> 'TABLE'`);
    branches.push(
      `(select 'export'::text as source, er.id, er."queuedAt" as "at", er."userId", er."moduleName", er."exportType" as format, er.status,
               er."recordCount" as rows, er.filters, er.metadata, er."expiresAt"
        from "ExportRequest" er where ${where.join(" and ")}
        order by er."queuedAt" desc, er.id desc${cut})`,
    );
  }
  if (wants("privacy")) {
    const where = [`p."tenantId" = $1`, `p."requestType" = 'EXPORT'`, `p."createdAt" >= $2`, `p."createdAt" < $3`];
    if (person) where.push(`p."requestedBy" = ${person}`);
    branches.push(
      `(select 'privacy'::text as source, p.id, p."createdAt" as "at", p."requestedBy" as "userId", '${PRIVACY_EXPORT_KEY}'::text as "moduleName", 'JSON'::text as format, p.status,
               null::int as rows, '{}'::jsonb as filters, '{}'::jsonb as metadata, null::timestamptz as "expiresAt"
        from "PrivacyRequest" p where ${where.join(" and ")}
        order by p."createdAt" desc, p.id desc${cut})`,
    );
  }
  if (wants("direct")) {
    // An audit line that is the download itself. One kind when the "What" filter chose it, otherwise all of them.
    const kinds = DIRECT_KINDS.filter(([key]) => !what.moduleName || what.moduleName === key);
    const where = [
      `a."tenantId" = $1`,
      `a."entityType" = any(${add(kinds.map(([, kind]) => kind.entityType))}::text[])`,
      `(${kinds.map(([, kind]) => directMatch(kind)).join(" or ")})`,
      `a."createdAt" >= $2`, `a."createdAt" < $3`,
    ];
    if (person) where.push(`a."userId" = ${person}`);
    branches.push(
      `(select 'direct'::text as source, a.id, a."createdAt" as "at", a."userId", ${DIRECT_KEY} as "moduleName",
               ${DIRECT_FORMAT} as format, 'DOWNLOADED'::text as status,
               ${ROWS_NUMBER} as rows, '{}'::jsonb as filters,
               jsonb_build_object('from', a.metadata->>'from', 'to', a.metadata->>'to', 'support', (a.metadata->>'impersonatedBy') is not null,
                                  'viaSignedUrl', a.after->>'viaSignedUrl' = 'true') as metadata, null::timestamptz as "expiresAt"
        from "AuditLog" a where ${where.join(" and ")}
        order by a."createdAt" desc, a.id desc${cut})`,
    );
  }
  return { branches, values, add };
}

/** One page of exports, each with who approved it and how often its file was downloaded. */
export function exportListSql(tenantId: string, range: ActivityRange, filters: ExportActivityFilters, paging: { pageSize: number; offset: number }): SqlQuery {
  const { branches, values, add } = listBranches(tenantId, range, filters, paging.offset + paging.pageSize);
  const text = `select p.*, person.name as "userName", person.email as "userEmail",
       decision.outcome as "decision", decision."createdAt" as "decidedAt", approver.name as "approverName", approver.email as "approverEmail",
       coalesce(downloads.count, 0) as downloads, coalesce(downloads.links, 0) as "linkDownloads", downloads.last as "lastDownloadAt",
       (deliveries.ids is not null or exists (
          select 1 from "ReportSchedule" s where p.source = 'export' and s."tenantId" = $1 and s."fileApproval" -> 'waiting' ->> 'exportRequestId' = p.id)) as scheduled,
       (select c.name from "CustomReport" c where p.source = 'export' and c."tenantId" = $1 and c.id = p.filters->>'customReportId') as "reportName",
       -- Asked for by support staff signed in as this person: the line written when it was requested says so.
       coalesce((select (a.metadata->>'impersonatedBy') is not null from "AuditLog" a
          where a."tenantId" = $1 and a."entityId" = p.id
            and a."entityType" = (case p.source when 'export' then 'EXPORT_REQUEST' when 'privacy' then 'PRIVACY_REQUEST' else '-' end)
            and a.action = (case p.source when 'export' then 'CREATE' else 'EXPORT' end)
          order by a."createdAt" asc limit 1), false) as "bySupport"
     from (
       select * from (${branches.join(" union all ")}) u
       order by u."at" desc, u.id desc
       limit ${add(paging.pageSize)} offset ${add(paging.offset)}
     ) p
     left join "User" person on person.id = p."userId" and person."tenantId" = $1
     -- Who approved or rejected an export that waited for an admin.
     left join lateral (
       select a."userId", a.diff->'status'->>'after' as outcome, a."createdAt" from "AuditLog" a
       where p.source = 'export' and a."tenantId" = $1 and a."entityType" = 'EXPORT_REQUEST' and a."entityId" = p.id and a.action = 'UPDATE'
         and a.diff->'status'->>'before' = 'PENDING_APPROVAL'
       order by a."createdAt" desc limit 1
     ) decision on true
     left join "User" approver on approver.id = decision."userId" and approver."tenantId" = $1
     -- The emails of a scheduled report that carried this file.
     left join lateral (
       select array_agg(d.id) as ids from "ReportEmailDelivery" d where p.source = 'export' and d."tenantId" = $1 and d."exportRequestId" = p.id
     ) deliveries on true
     left join lateral (
       select count(*)::int as count, count(*) filter (where a.after->>'viaSignedUrl' = 'true')::int as links, max(a."createdAt") as last from "AuditLog" a
       where a."tenantId" = $1 and a.action = 'DOWNLOAD'
         and ((a."entityType" = (case p.source when 'export' then 'EXPORT_REQUEST' when 'privacy' then 'PRIVACY_REQUEST' else '-' end) and a."entityId" = p.id)
           or (a."entityType" = 'REPORT_EMAIL_DELIVERY' and a."entityId" = any(coalesce(deliveries.ids, '{}'::text[]))))
     ) downloads on true
     order by p."at" desc, p.id desc`;
  return { text, values };
}

export function exportCountSql(tenantId: string, range: ActivityRange, filters: ExportActivityFilters): SqlQuery {
  const { branches, values } = listBranches(tenantId, range, filters, ACTIVITY_COUNT_LIMIT);
  return { text: `select count(*)::int as count from (select 1 from (${branches.join(" union all ")}) u limit ${ACTIVITY_COUNT_LIMIT}) c`, values };
}

/** The range in three kinds of row: the total, one per person and one per kind of export. */
export function exportSummarySql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `with e as (
         select er."userId", ${TABLE_KEY} as key, case when er.status in ('COMPLETED', 'EXPIRED') then er."recordCount" else 0 end as rows, er.status,
                (jsonb_typeof(er.metadata->'sensitiveColumns') = 'array' and jsonb_array_length(er.metadata->'sensitiveColumns') > 0) as sensitive, er."queuedAt" as "at"
         from "ExportRequest" er where er."tenantId" = $1 and er."queuedAt" >= $2 and er."queuedAt" < $3
         union all
         select p."requestedBy", '${PRIVACY_EXPORT_KEY}', 0, p.status, false, p."createdAt"
         from "PrivacyRequest" p where p."tenantId" = $1 and p."requestType" = 'EXPORT' and p."createdAt" >= $2 and p."createdAt" < $3
         union all
         select a."userId", ${DIRECT_KEY}, coalesce(${ROWS_NUMBER}, 0), 'DOWNLOADED', false, a."createdAt"
         from "AuditLog" a where a."tenantId" = $1 and a."entityType" = any($4::text[]) and (${DIRECT_WHERE}) and a."createdAt" >= $2 and a."createdAt" < $3
       ), g as (
         select 'total'::text as kind, null::text as key, count(*)::int as exports, coalesce(sum(rows), 0)::float8 as rows, (count(*) filter (where sensitive))::int as sensitive,
                (count(*) filter (where status = 'PENDING_APPROVAL'))::int as waiting, count(distinct "userId")::int as people, max("at") as last from e
         union all
         select 'person', "userId", count(*)::int, coalesce(sum(rows), 0)::float8, (count(*) filter (where sensitive))::int, 0, 0, max("at") from e group by "userId"
         union all
         select 'module', key, count(*)::int, coalesce(sum(rows), 0)::float8, (count(*) filter (where sensitive))::int, 0, 0, max("at") from e group by key
       )
       select g.*, u.name, u.email from g left join "User" u on g.kind = 'person' and u.id = g.key and u."tenantId" = $1`,
    values: [tenantId, range.from, range.before, DIRECT_KINDS.map(([, kind]) => kind.entityType)],
  };
}

/** How often an export's file was downloaded in the range, and how many of those were through a link that needs no sign-in. */
export function exportDownloadsSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `select count(*)::int as downloads, (count(*) filter (where a.after->>'viaSignedUrl' = 'true'))::int as links from "AuditLog" a
       where a."tenantId" = $1 and a."entityType" = any($4::text[]) and a.action = 'DOWNLOAD' and a."createdAt" >= $2 and a."createdAt" < $3`,
    values: [tenantId, range.from, range.before, ["EXPORT_REQUEST", "PRIVACY_REQUEST", "REPORT_EMAIL_DELIVERY"]],
  };
}

const FIELD_MODULE: Record<string, FieldPermissionModule> = { LEADS: "leads", OPPORTUNITIES: "opportunities", ACTIVITIES: "activities" };
const personOf = (id: string | null, name: string | null, email: string | null) => ({ id: id ?? "", name: name || email || "Someone outside this workspace", email: email ?? "" });
const textList = (value: unknown) => (Array.isArray(value) ? value.map(String).filter(Boolean) : []);

export async function listExportActivity(user: Admin, range: ActivityRange, filters: ExportActivityFilters, pageInput: { page?: unknown; pageSize?: unknown } = {}) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const paging = activityPaging(pageInput);
  const list = exportListSql(user.tenantId, range, filters, paging);
  const count = exportCountSql(user.tenantId, range, filters);
  const [rows, counted] = await Promise.all([query<any>(list.text, list.values), query<{ count: number }>(count.text, count.values)]);
  const total = Number(counted[0]?.count ?? 0);
  return {
    data: rows.map((row) => {
      const source = row.source as ExportSource;
      const filtersSaved = (row.filters ?? {}) as Record<string, unknown>;
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      const key = source === "export" ? exportModuleKey(row.moduleName, filtersSaved) : (row.moduleName as string);
      const fieldModule = FIELD_MODULE[row.moduleName as string];
      const sensitive = textList(metadata.sensitiveColumns);
      const decided = row.decision === "QUEUED" ? "approved" : row.decision === "REJECTED" ? "rejected" : null;
      const done = row.status === "COMPLETED" || row.status === "EXPIRED" || row.status === "DOWNLOADED";
      return {
        id: `${source}:${row.id}`,
        source,
        at: row.at as string,
        user: personOf(row.userId, row.userName, row.userEmail),
        module: key,
        what: exportModuleLabel(key),
        scheduled: !!row.scheduled,
        // Asked for by support staff signed in as this person.
        support: metadata.support === true || row.bySupport === true,
        format: row.format as string,
        status: row.status as string,
        // The row count is only known once the file exists; a privacy file has no row count.
        rows: source !== "privacy" && done && row.rows !== null ? Number(row.rows) : null,
        // What exactly: the saved filters in words. Never whose data a privacy file, a statement or an invoice holds.
        filters: source === "export"
          ? describeExportFilters(row.moduleName, filtersSaved, { isHidden: fieldModule ? (field) => isFieldHidden(user as any, fieldModule, field) : undefined, reportName: row.reportName })
          : source === "privacy" ? [{ text: "Everything held about one person" }]
          : directDownloadHolds(key) ? [{ text: directDownloadHolds(key)! }]
          : [...(metadata.from ? [{ text: "From", date: String(metadata.from) }] : []), ...(metadata.to ? [{ text: "To", date: String(metadata.to) }] : [])],
        approval: {
          needed: sensitive.length > 0,
          fields: sensitive.map(fieldWords),
          // A scheduled report's file can go out on the approval its schedule already has.
          bySchedule: !!metadata.approvedWithSchedule,
          decision: decided,
          by: decided && (row.approverName || row.approverEmail) ? ((row.approverName || row.approverEmail) as string) : null,
          at: decided ? (row.decidedAt as string) : null,
        },
        // Sent to the browser as it is made: that is the download.
        downloads: source === "direct" ? 1 : Number(row.downloads ?? 0),
        // A partner invoice can also be fetched through a link that needs no sign-in.
        linkDownloads: source === "direct" ? (metadata.viaSignedUrl === true ? 1 : 0) : Number(row.linkDownloads ?? 0),
        lastDownloadAt: source === "direct" ? (row.at as string) : ((row.lastDownloadAt as string | null) ?? null),
        fileRemovedAt: row.status === "EXPIRED" ? ((row.expiresAt as string | null) ?? null) : null,
      };
    }),
    total,
    totalIsCapped: total >= ACTIVITY_COUNT_LIMIT,
    page: paging.page,
    pageSize: paging.pageSize,
  };
}

export async function getExportSummary(user: Admin, range: ActivityRange) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const summary = exportSummarySql(user.tenantId, range);
  const downloads = exportDownloadsSql(user.tenantId, range);
  const [rows, downloaded] = await Promise.all([query<any>(summary.text, summary.values), query<{ downloads: number; links: number }>(downloads.text, downloads.values)]);
  const total = rows.find((row) => row.kind === "total");
  const byCount = (a: any, b: any) => Number(b.exports) - Number(a.exports) || Number(b.rows) - Number(a.rows);
  const people = rows.filter((row) => row.kind === "person").sort(byCount);
  const line = (row: any) => ({ exports: Number(row.exports), rows: Number(row.rows), needingApproval: Number(row.sensitive), lastAt: row.last as string });
  return {
    range,
    totals: {
      exports: Number(total?.exports ?? 0),
      rows: Number(total?.rows ?? 0),
      people: Number(total?.people ?? 0),
      needingApproval: Number(total?.sensitive ?? 0),
      waiting: Number(total?.waiting ?? 0),
      // Times a prepared file was fetched. A download at once is an entry of its own, not counted here.
      downloads: Number(downloaded[0]?.downloads ?? 0),
      linkDownloads: Number(downloaded[0]?.links ?? 0),
    },
    byPerson: people.slice(0, TOP_PEOPLE).map((row) => ({ ...personOf(row.key, row.name, row.email), ...line(row) })),
    morePeople: Math.max(0, people.length - TOP_PEOPLE),
    byModule: rows.filter((row) => row.kind === "module").sort(byCount).map((row) => ({ module: row.key as string, what: exportModuleLabel(row.key), ...line(row) })),
  };
}
