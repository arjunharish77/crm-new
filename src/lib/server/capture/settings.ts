import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { captureSettings, readCaptureSettings, type CaptureSettings } from "@/lib/capture/settings";
import { LEAD_CAPTURE_FIELDS, OPPORTUNITY_CAPTURE_FIELDS, type FieldRules } from "@/lib/capture/rules";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";

export async function loadCaptureSettings(tenantId: string, client?: Queryable): Promise<CaptureSettings> {
  const row = await queryOne<{ settings: unknown }>(`select settings from "CaptureSetting" where "tenantId" = $1`, [tenantId], client);
  return readCaptureSettings(row?.settings);
}

/** For the settings page: the settings, their version, the fields a rule can be given for, and who sends records in. */
export async function captureSettingsPage(tenantId: string) {
  const user = { id: "system", tenantId };
  const [row, types, leadFields, keys, apps] = await Promise.all([
    queryOne<{ settings: unknown; version: number; updatedAt: Date }>(`select settings, version, "updatedAt" from "CaptureSetting" where "tenantId" = $1`, [tenantId]),
    listOpportunityTypesForTenant(user as never),
    listCustomFieldDefinitions(tenantId, "LEAD"),
    query<{ id: string; name: string }>(`select id, name from "ApiKey" where "tenantId" = $1 and "isActive" and "revokedAt" is null order by lower(name), id limit 100`, [tenantId]),
    query<{ id: string; name: string }>(`select app.id, app.name from "TenantAppInstall" install join "MarketplaceApp" app on app.id = install."appId" where install."tenantId" = $1 and install.status = 'INSTALLED' order by lower(app.name), app.id limit 100`, [tenantId]),
  ]);
  const custom = (rows: Array<{ key: string; label: string }>) => rows.map(({ key, label }) => ({ key: `custom:${key}`, label }));
  return {
    settings: readCaptureSettings(row?.settings), version: row?.version ?? 0,
    /** Whoever gets an answer to what it sends. Named as in `answers`. */
    connections: [
      { id: "WEBHOOK", name: "Lead capture webhook", kind: "Webhook" },
      ...keys.map((key) => ({ id: `API:${key.id}`, name: key.name, kind: "API key" })),
      ...apps.map((app) => ({ id: `APP:${app.id}`, name: app.name, kind: "Installed app" })),
    ],
    leadFields: [...LEAD_CAPTURE_FIELDS, ...custom(leadFields)],
    types: await Promise.all(types.map(async (type) => ({
      id: type.id as string, name: type.name as string, isActive: type.isActive !== false,
      stages: (type.stages as Array<{ id: string; name: string; isClosed: boolean; isWon: boolean }>).map(({ id, name, isClosed, isWon }) => ({ id, name, isClosed, isWon })),
      fields: [...OPPORTUNITY_CAPTURE_FIELDS, ...custom(await listCustomFieldDefinitions(tenantId, "OPPORTUNITY", type.id))],
    }))),
  };
}
export type CaptureSettingsPage = Awaited<ReturnType<typeof captureSettingsPage>>;

export class CaptureSettingsError extends Error {}

/** Rules of fields that no longer exist are dropped, so that the rest can still be saved. */
function known(rules: FieldRules, fields: Array<{ key: string }>): FieldRules {
  const keys = new Set(fields.map((field) => field.key));
  return Object.fromEntries(Object.entries(rules).filter(([key]) => keys.has(key)));
}
export { known as knownFieldRules };

export async function saveCaptureSettings(user: { id: string; tenantId: string }, input: unknown, version: number): Promise<CaptureSettingsPage> {
  const parsed = captureSettings.safeParse(input);
  if (!parsed.success) throw new CaptureSettingsError(parsed.error.issues[0]?.message ?? "These settings can't be saved.");
  const page = await captureSettingsPage(user.tenantId);
  const next: CaptureSettings = { ...parsed.data, lead: { rules: known(parsed.data.lead.rules, page.leadFields) }, opportunity: {}, answers: Object.fromEntries(Object.entries(parsed.data.answers).filter(([id]) => page.connections.some((item) => item.id === id))) };
  for (const type of page.types) {
    const given = parsed.data.opportunity[type.id];
    if (!given) continue;
    const { match } = given;
    const fields = match.fields.filter((key) => type.fields.some((field) => field.key === key) && key !== "stageId");
    if (match.onMatch === "REOPEN" && !type.stages.some((stage) => stage.id === match.reopenStageId && !stage.isClosed && !stage.isWon)) throw new CaptureSettingsError(`Choose the open stage in which “${type.name}” is reopened.`);
    next.opportunity[type.id] = { rules: known(given.rules, type.fields), match: { ...match, fields, reopenStageId: match.onMatch === "REOPEN" ? match.reopenStageId : null } };
  }
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`capture-settings:${user.tenantId}`]);
    const before = (await tx.query<{ settings: unknown; version: number }>(`select settings, version from "CaptureSetting" where "tenantId" = $1 for update`, [user.tenantId])).rows[0];
    if ((before?.version ?? 0) !== version) throw new Error("CAPTURE_SETTINGS_STALE");
    await tx.query(
      `insert into "CaptureSetting" ("tenantId", settings, "updatedBy") values ($1, $2, $3)
       on conflict ("tenantId") do update set settings = excluded.settings, version = "CaptureSetting".version + 1, "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [user.tenantId, JSON.stringify(next), user.id]);
    await writeAuditRow(user as never, { action: before ? "UPDATE" : "CREATE", entityType: "CAPTURE_SETTINGS", entityId: user.tenantId, before: before ? readCaptureSettings(before.settings) : null, after: next }, tx);
  });
  return captureSettingsPage(user.tenantId);
}

