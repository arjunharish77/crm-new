import { randomUUID } from "crypto";
import { execute, query, queryOne, queryAsSystem, jsonbParam, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { datasetStatus } from "@/lib/report-datasets";
import { getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { assertFiltersOpen } from "@/lib/server/report-hidden-filters";
import { sharedWithTeamOfSql } from "@/lib/server/team-lists";
import {
  MetricAggregation,
  MetricQueryDefinition,
  MetricQueryResult,
  ReportObject,
  ReportOperator,
  NO_GROUP_VALUE,
  executeMetricQueryForTenant,
  executeReportQueryForTenant,
  validateMetricQueryDefinition,
} from "@/lib/server/reporting-query";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  isTenantAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

// Dual-gated permissions (gap checklist Module 17, item 2): this "metrics" role-module
// permission gates who can create metrics and who can certify/deprecate them -- a separate
// concern from `visibility`/`sharedWithTeamId` below, which gates who can *view* an already-
// created metric (mirroring DashboardWidget's sharing model from this module's earlier pass).
// "certify"/"deprecate" are manage-only, same shape as assertJourneyPermission's own governance-
// weight actions (approve/launch/pause/overrideSuppression) -- deliberately not reachable via
// "update", since certifying a metric is a data-governance act, not a definition edit.
export type MetricPermissionAction = "view" | "create" | "edit" | "delete" | "certify" | "deprecate";

export function assertMetricPermission(user: TenantUser, action: MetricPermissionAction) {
  if (user.isPlatformAdmin || user.isTenantAdmin) return;
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  const metrics = permissions?.modules?.metrics;
  if (metrics === "full") return;
  if (metrics && typeof metrics === "object") {
    if (action === "view" && (metrics.read || metrics.manage)) return;
    if (action === "create" && (metrics.create || metrics.manage)) return;
    if (action === "edit" && (metrics.update || metrics.manage)) return;
    if (action === "delete" && (metrics.delete || metrics.manage)) return;
    if ((action === "certify" || action === "deprecate") && metrics.manage) return;
  }
  throw new Error("FORBIDDEN");
}

type MetricFieldRef = { object: ReportObject; field: string };
type MetricFilterInput = { object: ReportObject; field: string; operator?: ReportOperator; value?: string | number | boolean | null };

export type MetricGrain = "DAILY" | "WEEKLY" | "MONTHLY";

export type MetricInput = {
  name: string;
  description?: string | null;
  root: MetricQueryDefinition["root"];
  aggregation: MetricAggregation;
  aggregateField?: MetricFieldRef | null;
  filters?: MetricFilterInput[];
  groupBy?: MetricFieldRef | null;
  visibility?: "PRIVATE" | "TEAM" | "TENANT";
  sharedWithTeamId?: string | null;
  // Gap checklist Module 17 (semantic metric layer's "grain" sub-item, previously not built).
  // null (the default) keeps computing live over the full dataset, unchanged. A non-null grain
  // requires no groupBy -- same "a grouped metric has no single scalar value" rule
  // calculated-metrics.ts already established for chaining metrics.
  grain?: MetricGrain | null;
};

export type MetricGovernanceInput = {
  certificationStatus?: "UNCERTIFIED" | "CERTIFIED";
  deprecationStatus?: "ACTIVE" | "DEPRECATED";
  deprecatedReason?: string | null;
};

const METRIC_COLUMNS = `id, name, description, root, aggregation, "aggregateObject", "aggregateField", filters,
  "groupByObject", "groupByField", "ownerId", "certificationStatus", "certifiedBy", "certifiedAt",
  "deprecationStatus", "deprecatedReason", "deprecatedAt", visibility, "sharedWithTeamId", grain, "createdBy", "createdAt", "updatedAt"`;

function formatMetricRecord(record: any) {
  return {
    id: record.id as string,
    name: record.name as string,
    description: (record.description ?? null) as string | null,
    root: record.root as MetricQueryDefinition["root"],
    aggregation: record.aggregation as MetricAggregation,
    aggregateField: record.aggregateObject && record.aggregateField
      ? { object: record.aggregateObject as ReportObject, field: record.aggregateField as string }
      : null,
    filters: (Array.isArray(record.filters) ? record.filters : []) as MetricFilterInput[],
    groupBy: record.groupByObject && record.groupByField
      ? { object: record.groupByObject as ReportObject, field: record.groupByField as string }
      : null,
    ownerId: (record.ownerId ?? null) as string | null,
    certificationStatus: record.certificationStatus as "UNCERTIFIED" | "CERTIFIED",
    certifiedBy: (record.certifiedBy ?? null) as string | null,
    certifiedAt: (record.certifiedAt ?? null) as string | null,
    deprecationStatus: record.deprecationStatus as "ACTIVE" | "DEPRECATED",
    deprecatedReason: (record.deprecatedReason ?? null) as string | null,
    deprecatedAt: (record.deprecatedAt ?? null) as string | null,
    visibility: record.visibility as "PRIVATE" | "TEAM" | "TENANT",
    sharedWithTeamId: (record.sharedWithTeamId ?? null) as string | null,
    grain: (record.grain ?? null) as MetricGrain | null,
    isOwner: record.__viewerId === undefined ? true : record.ownerId === record.__viewerId,
    createdBy: (record.createdBy ?? null) as string | null,
    createdAt: record.createdAt as string,
    updatedAt: record.updatedAt as string,
  };
}

// Builds the "tenantId" WHERE clause and appends its value (only when one exists) to `values`,
// rather than relying on a caller-computed placeholder index -- a pre-existing sibling pattern
// (tenantWhere in reports-dashboards-postgres.ts) hardcodes its start index, which silently
// breaks (wrong param count) for a null-tenantId caller in at least one of its own call sites;
// building the clause alongside the values array it binds to avoids that class of bug here.
function appendTenantClause(user: TenantUser, values: unknown[]): string {
  if (!user.tenantId) return '"tenantId" is null';
  values.push(user.tenantId);
  return `"tenantId" = $${values.length}`;
}

type MetricCalculation = Pick<ReturnType<typeof formatMetricRecord>, "root" | "aggregation" | "aggregateField" | "filters" | "groupBy">;

// How a metric is worked out, in one fixed form, so two versions can be compared whatever order the
// database returned their keys in.
function calculationOf(metric: MetricCalculation): MetricCalculation {
  const field = (ref: MetricFieldRef | null) => (ref ? { object: ref.object, field: ref.field } : null);
  return {
    root: metric.root,
    aggregation: metric.aggregation,
    aggregateField: field(metric.aggregateField),
    filters: metric.filters.map((filter) => ({ object: filter.object, field: filter.field, operator: filter.operator ?? "equals", value: filter.value ?? null })),
    groupBy: field(metric.groupBy),
  };
}

const METRIC_CHANGED = "METRIC_CALCULATION_CHANGED";

export async function listMetricsForTenant(user: TenantUser) {
  assertMetricPermission(user, "view");
  const values: unknown[] = [user.id];
  const tenantClause = appendTenantClause(user, values);
  const rows = await query<any>(
    `select ${METRIC_COLUMNS}
     from "Metric"
     where ${tenantClause}
       and (
         "ownerId" = $1
         or visibility = 'TENANT'
         or (visibility = 'TEAM' and ${sharedWithTeamOfSql('"sharedWithTeamId"', "$1")})
       )
     order by name asc`,
    values,
  );
  return rows.map((row) => formatMetricRecord({ ...row, __viewerId: user.id }));
}

export async function getMetricForTenant(user: TenantUser, id: string) {
  assertMetricPermission(user, "view");
  const values: unknown[] = [id, user.id];
  const tenantClause = appendTenantClause(user, values);
  const row = await queryOne<any>(
    `select ${METRIC_COLUMNS}
     from "Metric"
     where id = $1 and ${tenantClause}
       and (
         "ownerId" = $2
         or visibility = 'TENANT'
         or (visibility = 'TEAM' and ${sharedWithTeamOfSql('"sharedWithTeamId"', "$2")})
       )
     limit 1`,
    values,
  );
  return row ? formatMetricRecord({ ...row, __viewerId: user.id }) : null;
}

function validateGrain(grain: MetricGrain | null | undefined, hasGroupBy: boolean) {
  if (grain === undefined || grain === null) return null;
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(grain)) throw new Error(`Unsupported grain: ${grain}`);
  if (hasGroupBy) throw new Error("A metric with a group-by dimension can't have a grain -- it has no single scalar value to track over time");
  return grain;
}

export async function createMetricForTenant(user: TenantUser, input: MetricInput) {
  assertMetricPermission(user, "create");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  if (!input.name?.trim()) throw new UserError("METRIC_NAME_REQUIRED", "Give the metric a name.");
  const validated = validateMetricQueryDefinition({
    root: input.root,
    aggregation: input.aggregation,
    aggregateField: input.aggregateField ?? null,
    filters: input.filters ?? [],
    groupBy: input.groupBy ?? null,
  });
  const grain = validateGrain(input.grain, Boolean(validated.groupBy));
  const visibility = input.visibility ?? "PRIVATE";
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "Metric"
      (id, "tenantId", name, description, root, aggregation, "aggregateObject", "aggregateField", filters,
       "groupByObject", "groupByField", "ownerId", visibility, "sharedWithTeamId", grain, "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17)
     returning ${METRIC_COLUMNS}`,
    [
      randomUUID(),
      user.tenantId,
      input.name.trim(),
      input.description ?? null,
      validated.root,
      validated.aggregation,
      validated.aggregateField?.object ?? null,
      validated.aggregateField?.field ?? null,
      jsonbParam(validated.filters), // a bare array would be sent as a Postgres array literal
      validated.groupBy?.object ?? null,
      validated.groupBy?.field ?? null,
      user.id,
      visibility,
      visibility === "TEAM" ? input.sharedWithTeamId ?? null : null,
      grain,
      user.id,
      now,
    ],
  );
  if (!row) throw new Error("METRIC_INSERT_FAILED");
  return formatMetricRecord({ ...row, __viewerId: user.id });
}

export async function updateMetricDefinitionForTenant(user: TenantUser, id: string, input: Partial<MetricInput>) {
  assertMetricPermission(user, "edit");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });

  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (input.name !== undefined) {
    if (!input.name.trim()) throw new UserError("METRIC_NAME_REQUIRED", "Give the metric a name.");
    patch.name = input.name.trim();
  }
  if (input.description !== undefined) patch.description = input.description;

  const definitionChanged = input.root !== undefined || input.aggregation !== undefined ||
    input.aggregateField !== undefined || input.filters !== undefined || input.groupBy !== undefined;
  let effectiveGroupBy: MetricFieldRef | null = null;
  let existing: Awaited<ReturnType<typeof getMetricForTenant>> = null;
  let after: MetricCalculation | null = null;
  let changed = false;
  if (definitionChanged || input.grain !== undefined) {
    // Existing.edit permission was already asserted above; this internal fetch only needs to
    // resolve the current definition, so it goes through the same visibility-scoped getter --
    // it will correctly 404 if this user can't see the row at all (owner check happens below,
    // at the actual update statement).
    existing = await getMetricForTenant(user, id);
    if (!existing) throw new Error("METRIC_NOT_FOUND");
  }
  if (definitionChanged) {
    const validated = validateMetricQueryDefinition({
      root: input.root ?? existing!.root,
      aggregation: input.aggregation ?? existing!.aggregation,
      aggregateField: input.aggregateField !== undefined ? input.aggregateField : existing!.aggregateField,
      filters: input.filters !== undefined ? input.filters : existing!.filters,
      groupBy: input.groupBy !== undefined ? input.groupBy : existing!.groupBy,
    });
    patch.root = validated.root;
    patch.aggregation = validated.aggregation;
    patch.aggregateObject = validated.aggregateField?.object ?? null;
    patch.aggregateField = validated.aggregateField?.field ?? null;
    patch.filters = jsonbParam(validated.filters); // see the insert above
    patch.groupByObject = validated.groupBy?.object ?? null;
    patch.groupByField = validated.groupBy?.field ?? null;
    effectiveGroupBy = validated.groupBy;
    // "Checked" vouches for one way of working the figure out, so another way isn't checked yet.
    after = calculationOf(validated as MetricCalculation);
    changed = JSON.stringify(after) !== JSON.stringify(calculationOf(existing!));
    if (changed && existing!.certificationStatus === "CERTIFIED") Object.assign(patch, { certificationStatus: "UNCERTIFIED", certifiedBy: null, certifiedAt: null });
  } else if (existing) {
    effectiveGroupBy = existing.groupBy;
  }
  if (input.grain !== undefined) {
    patch.grain = validateGrain(input.grain, Boolean(effectiveGroupBy));
  } else if (definitionChanged && effectiveGroupBy && existing?.grain) {
    // Adding a group-by dimension to a metric that already tracks a grain would leave it in an
    // inconsistent state (a grouped metric has no single scalar to store per period) -- require
    // clearing grain explicitly in the same request rather than silently dropping it.
    throw new Error("This metric already has a grain -- clear it before adding a group-by dimension");
  }
  if (input.visibility !== undefined) {
    patch.visibility = input.visibility;
    patch.sharedWithTeamId = input.visibility === "TEAM" ? input.sharedWithTeamId ?? null : null;
  }

  const columns = Object.keys(patch);
  const values: unknown[] = columns.map((column) => patch[column]);
  values.push(id, user.id);
  const idPosition = columns.length + 1;
  const ownerPosition = columns.length + 2;
  const tenantClause = appendTenantClause(user, values);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  // Edit stays owner-only regardless of visibility, mirroring DashboardWidget's own edit/delete
  // convention -- sharing (visibility) only ever widens who can VIEW, never who can change a
  // definition. Certifying/deprecating someone else's metric is the one non-owner exception,
  // and it's a separate function (setMetricGovernanceForTenant) for exactly that reason.
  const save = async (tx?: Queryable) => {
    const saved = await queryOne<any>(
      `update "Metric"
       set ${assignments}
       where id = $${idPosition} and "ownerId" = $${ownerPosition} and ${tenantClause}
       returning ${METRIC_COLUMNS}`,
      values,
      tx,
    );
    if (!saved) throw new Error("METRIC_NOT_FOUND");
    if (changed) {
      const before = calculationOf(existing!);
      await execute(
        `insert into "MetricVersion" (id, "tenantId", "metricId", calculation, "changedBy") values ($1, $2, $3, $4, $5)`,
        [randomUUID(), user.tenantId, id, jsonbParam(before), user.id],
        tx,
      );
      await createAuditLog(user as any, METRIC_CHANGED, "METRIC", id, before, after, null, tx);
    }
    return saved;
  };
  // Another calculation and the version it replaces are saved together, or not at all.
  const row = changed ? await withTransaction({ id: user.id, tenantId: user.tenantId }, save) : await save();
  return formatMetricRecord({ ...row, __viewerId: user.id });
}

// What the metric was before each change of its calculation (#292), newest first (migration 0210).
// Anyone who can see the metric can see how it changed.
export async function getMetricHistoryForTenant(user: TenantUser, id: string, limit = 50) {
  const metric = await getMetricForTenant(user, id);
  if (!metric) throw new Error("METRIC_NOT_FOUND");
  const rows = await query<{ id: string; before: MetricCalculation; createdAt: string; changedBy: string | null }>(
    `select v.id, v.calculation as before, v."changedAt" as "createdAt", u.name as "changedBy"
     from "MetricVersion" v left join "User" u on u.id = v."changedBy"
     where v."tenantId" = $1 and v."metricId" = $2
     order by v."changedAt" desc, v.id
     limit $3`,
    [user.tenantId, id, limit],
  );
  return { now: calculationOf(metric), changes: rows };
}

export async function setMetricGovernanceForTenant(user: TenantUser, id: string, input: MetricGovernanceInput) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updatedAt: now };

  if (input.certificationStatus !== undefined) {
    assertMetricPermission(user, "certify");
    if (!["UNCERTIFIED", "CERTIFIED"].includes(input.certificationStatus)) throw new Error("Invalid certificationStatus");
    patch.certificationStatus = input.certificationStatus;
    patch.certifiedBy = input.certificationStatus === "CERTIFIED" ? user.id : null;
    patch.certifiedAt = input.certificationStatus === "CERTIFIED" ? now : null;
  }
  if (input.deprecationStatus !== undefined) {
    assertMetricPermission(user, "deprecate");
    if (!["ACTIVE", "DEPRECATED"].includes(input.deprecationStatus)) throw new Error("Invalid deprecationStatus");
    patch.deprecationStatus = input.deprecationStatus;
    patch.deprecatedReason = input.deprecationStatus === "DEPRECATED" ? input.deprecatedReason ?? null : null;
    patch.deprecatedAt = input.deprecationStatus === "DEPRECATED" ? now : null;
  }
  if (Object.keys(patch).length <= 1) throw new Error("No governance fields provided");

  const columns = Object.keys(patch);
  const values: unknown[] = columns.map((column) => patch[column]);
  values.push(id);
  const idPosition = columns.length + 1;
  const tenantClause = appendTenantClause(user, values);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  // Deliberately NOT owner-scoped: a data steward with the "manage" module permission can
  // certify or deprecate any metric in the tenant, not just their own -- the whole point of a
  // certification workflow is that someone other than the author vouches for it.
  const row = await queryOne<any>(
    `update "Metric"
     set ${assignments}
     where id = $${idPosition} and ${tenantClause}
     returning ${METRIC_COLUMNS}`,
    values,
  );
  if (!row) throw new Error("METRIC_NOT_FOUND");
  return formatMetricRecord({ ...row, __viewerId: user.id });
}

export async function deleteMetricForTenant(user: TenantUser, id: string) {
  assertMetricPermission(user, "delete");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const values: unknown[] = [id, user.id];
  const tenantClause = appendTenantClause(user, values);
  await execute(`delete from "Metric" where id = $1 and "ownerId" = $2 and ${tenantClause}`, values);
}

export async function getMetricValueForTenant(user: TenantUser, id: string): Promise<MetricQueryResult> {
  const metric = await getMetricForTenant(user, id);
  if (!metric) throw new Error("METRIC_NOT_FOUND");
  return executeMetricQueryForTenant(user, {
    root: metric.root,
    aggregation: metric.aggregation,
    aggregateField: metric.aggregateField,
    filters: metric.filters,
    groupBy: metric.groupBy,
  });
}

// What each kind of record shows when a figure is opened. Leads, stages and activity types are left
// out where the viewer can't use them.
const RECORD_FIELDS: Record<MetricQueryDefinition["root"], Array<MetricFieldRef & { label: string }>> = {
  lead: [
    { object: "lead", field: "name", label: "Lead" },
    { object: "lead", field: "status", label: "Status" },
    { object: "leadOwner", field: "name", label: "Owner" },
    { object: "lead", field: "createdAt", label: "Created" },
  ],
  opportunity: [
    { object: "opportunity", field: "title", label: "Opportunity" },
    { object: "stage", field: "name", label: "Stage" },
    { object: "opportunity", field: "amount", label: "Amount" },
    { object: "opportunityOwner", field: "name", label: "Owner" },
    { object: "opportunity", field: "createdAt", label: "Created" },
  ],
  activity: [
    { object: "activityType", field: "name", label: "Activity" },
    { object: "lead", field: "name", label: "Lead" },
    { object: "activity", field: "outcome", label: "Outcome" },
    { object: "activityCreator", field: "name", label: "Logged by" },
    { object: "activity", field: "createdAt", label: "Logged" },
  ],
  application: [
    { object: "application", field: "applicationNumber", label: "Application" },
    { object: "application", field: "applicantName", label: "Applicant" },
    { object: "application", field: "programName", label: "Programme" },
    { object: "application", field: "stageName", label: "Stage" },
    { object: "applicationOwner", field: "name", label: "Owner" },
    { object: "application", field: "createdAt", label: "Created" },
  ],
};
export const METRIC_RECORDS_LIMIT = 200;

// The records behind a metric's figure (#288), or behind one of its groups: the same filters and
// record access as the figure, one row for each record, newest first.
export async function getMetricRecordsForTenant(user: TenantUser, id: string, group: string | null = null, file = false) {
  const metric = await getMetricForTenant(user, id);
  if (!metric) throw new Error("METRIC_NOT_FOUND");
  const inGroup: MetricFilterInput[] = metric.groupBy && group !== null
    ? [{ ...metric.groupBy, ...(group === NO_GROUP_VALUE ? { operator: "is_empty" as const, value: null } : { operator: "equals" as const, value: group }) }]
    : [];
  return executeReportQueryForTenant(user, {
    root: metric.root,
    fields: RECORD_FIELDS[metric.root].filter((field) => datasetStatus(user as any, field.object) === "open"),
    filters: [...metric.filters, ...inGroup],
    orderBy: { object: metric.root, field: "createdAt", direction: "desc" },
    limit: METRIC_RECORDS_LIMIT,
    relatedRows: "LATEST",
  }, { everyRow: file });
}

// --- Metric grain (gap checklist Module 17's semantic metric layer, "grain" sub-item) ---
// Stores one snapshot per completed period in the pre-existing, previously-unreferenced
// "DailyMetric" table (tenantId, date, metric, value, dimensions jsonb), always keyed by the
// period's own START date regardless of grain -- a WEEKLY metric's row is dated to that week's
// Monday, a MONTHLY metric's to the 1st of that month -- so callers reading the series don't
// need to know which grain produced a given row.

// The days are the workspace's own (27 Dec 2026; they were UTC days, so in India "yesterday" ran from
// 05:30 to 05:30). The day itself is worked out with UTC arithmetic on its date, never with local-time
// Date methods, which would shift it by the server's own zone.
export function resolveLastCompletedPeriod(grain: MetricGrain, timeZone: string, now = new Date()) {
  const today = zonedWallClockParts(now, timeZone);
  const day = (year: number, month: number, date: number) => new Date(Date.UTC(year, month - 1, date));
  const [first, end] = grain === "DAILY"
    ? [day(today.year, today.month, today.day - 1), day(today.year, today.month, today.day)]
    : grain === "WEEKLY" // Monday to Monday
      ? [-7, 0].map((offset) => day(today.year, today.month, today.day - ((today.dayOfWeek + 6) % 7) + offset))
      : [day(today.year, today.month - 1, 1), day(today.year, today.month, 1)];
  const midnight = (date: Date) => zonedWallClockToUTC(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, 0, timeZone);
  return { periodDate: first.toISOString().slice(0, 10), start: midnight(first), end: midnight(end) };
}

// System-context worker job -- no real requesting user exists, mirroring
// refreshCaseAnalyticsSnapshots's own `{ id: "system", tenantId } as TenantUser` precedent
// (inbuilt-reports.ts) for exactly the same reason: a scheduled background scan across every
// tenant's metrics, not a single tenant-scoped request.
// WP07 (F04): BACKGROUND_JOB, disposition B -- see the module comment above; this is exactly
// the recurring cross-tenant sweep it describes.
export async function computeDueMetricGrainSnapshots(limit = 200) {
  const metrics = await queryAsSystem<any>(
    `select id, "tenantId", root, aggregation, "aggregateObject", "aggregateField", filters, grain
     from "Metric" where grain is not null and "groupByObject" is null
     -- A different order each run, so every metric gets its turn when there are more than fit in one.
     order by md5(id || $2) limit $1`,
    [limit, new Date().toISOString()],
  );

  let computed = 0;
  let skipped = 0;
  const zones = new Map<string, string>();
  for (const metric of metrics) {
    try {
      const timeZone = zones.get(metric.tenantId) ?? await getTenantTimeZone(metric.tenantId);
      zones.set(metric.tenantId, timeZone);
      const period = resolveLastCompletedPeriod(metric.grain as MetricGrain, timeZone);
      const existingSnapshot = await queryOne<{ id: string }>(
        `select id from "DailyMetric" where "tenantId" = $1 and date = $2 and metric = $3 and dimensions = '{}'::jsonb limit 1`,
        [metric.tenantId, period.periodDate, metric.id],
      );
      if (existingSnapshot) {
        skipped += 1;
        continue;
      }

      const systemUser = { id: "system", tenantId: metric.tenantId, isPlatformAdmin: true } as TenantUser;
      const filters = [
        ...(Array.isArray(metric.filters) ? metric.filters : []),
        { object: metric.root as ReportObject, field: "createdAt", operator: "gte" as const, value: period.start.toISOString() },
        { object: metric.root as ReportObject, field: "createdAt", operator: "less_than" as const, value: period.end.toISOString() },
      ];
      const result = await executeMetricQueryForTenant(systemUser, {
        root: metric.root,
        aggregation: metric.aggregation,
        aggregateField: metric.aggregateObject && metric.aggregateField
          ? { object: metric.aggregateObject as ReportObject, field: metric.aggregateField }
          : null,
        filters,
        groupBy: null,
      });
      const value = typeof result.value === "number" ? result.value : 0;
      const now = new Date().toISOString();
      await execute(
        `insert into "DailyMetric" (id, "tenantId", date, metric, value, dimensions, "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, '{}'::jsonb, $6, $6)
         on conflict ("tenantId", date, metric, dimensions) do update set value = excluded.value, "updatedAt" = excluded."updatedAt"`,
        [randomUUID(), metric.tenantId, period.periodDate, metric.id, value, now],
      );
      computed += 1;
    } catch {
      // One metric's snapshot failing (e.g. its tenant has advancedReporting disabled since the
      // metric was created) shouldn't block every other metric in the same batch.
      skipped += 1;
    }
  }
  return { computed, skipped };
}

export async function getMetricGrainSeriesForTenant(user: TenantUser, id: string, limit = 30) {
  const metric = await getMetricForTenant(user, id);
  if (!metric) throw new Error("METRIC_NOT_FOUND");
  if (!metric.grain) return { grain: null, series: [] };
  // The history is counted without anybody's field rules, so what it is narrowed by or adds up must be open to this person.
  await assertFiltersOpen(user as any, [...metric.filters, ...(metric.aggregateField ? [metric.aggregateField] : [])], "metric");
  const rows = await query<{ date: string; value: number }>(
    `select date, value from "DailyMetric"
     where "tenantId" = $1 and metric = $2 and dimensions = '{}'::jsonb
     order by date desc
     limit $3`,
    [user.tenantId, id, limit],
  );
  return { grain: metric.grain, series: rows.reverse() };
}
