import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { NO_SETTINGS, readResultSettings, resultKey, resultSettings, RESULT_FILTERS, type ResultCounts, type ResultFilter, type ResultScope, type ResultSettings, type ResultStatus } from "@/lib/capture/results";
import { filterVisibleLeadIds } from "@/lib/repositories/leads-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { readConnection, type Connection } from "@/lib/server/capture/connections";
import { actionsOf, checkGoogle } from "@/lib/server/capture/results-google";
import { datasetsOf, testMeta } from "@/lib/server/capture/results-meta";
import { readSource, SourceError, sourceOptions, type SourceRow } from "@/lib/server/capture/sources";
import { workspaceCurrency } from "@/lib/server/capture/spend";

// Settings and list of the ads' results: what counts, where it goes, who confirmed that other students agreed, and what
// became of each one. Finding them is in results-notice.ts, sending in results-send.ts. Tenant admins only; the routes
// check it.

type Admin = { id: string; tenantId: string };
type Viewer = Parameters<typeof filterVisibleLeadIds>[0];

/** The source whose page it is. Only Meta and Google take results. */
async function adSource(tenantId: string, id: string, client?: Queryable): Promise<SourceRow> {
  const source = await readSource(tenantId, id, client);
  if (!source || source.archivedAt || source.kind === "AGENCY") throw new Error("SOURCE_NOT_FOUND");
  return source;
}
/** META: the connection its forms belong to. Google posts leads without one, so there it is chosen. */
async function connectionFor(source: SourceRow, wanted: string | null | undefined, client?: Queryable): Promise<Connection> {
  const id = source.kind === "META" ? source.connectionId : wanted, connection = id ? await readConnection(source.tenantId, id, client) : null;
  if (!connection || connection.kind !== source.kind) throw new SourceError(source.kind === "META" ? "Choose the Meta connection under Setup first." : "Choose the Google Ads connection.");
  return connection;
}
const planOf = (tenantId: string, source: SourceRow, scope: ResultScope, connectionId: string | null, client?: Queryable, lock = false) =>
  scope === "SOURCE" ? queryOne<Record<string, any>>(`select * from "AdResultPlan" where "tenantId" = $1 and "sourceId" = $2${lock ? " for update" : ""}`, [tenantId, source.id], client)
    : connectionId ? queryOne<Record<string, any>>(`select * from "AdResultPlan" where "tenantId" = $1 and "sourceId" is null and "connectionId" = $2${lock ? " for update" : ""}`, [tenantId, connectionId], client) : Promise.resolve(null);
/** Which connection the page is about when none was chosen yet. */
async function usualConnection(source: SourceRow, given: string | null): Promise<string | null> {
  if (source.kind === "META") return source.connectionId;
  if (given) return given;
  const own = await queryOne<{ id: string }>(`select "connectionId" as id from "AdResultPlan" where "tenantId" = $1 and "sourceId" = $2`, [source.tenantId, source.id]);
  return own?.id ?? source.settings.spend?.connectionId ?? (await queryOne<{ id: string }>(`select id from "CaptureConnection" where "tenantId" = $1 and kind = 'GOOGLE_ADS' and "isActive" order by lower(name) limit 1`, [source.tenantId]))?.id ?? null;
}

export type PlanShown = {
  scope: ResultScope; connectionId: string | null; isActive: boolean; settings: ResultSettings; version: number | null;
  consentAt: Date | null; consentBy: string | null; startedAt: Date | null; lastSentAt: Date | null; lastError: string | null; counts: ResultCounts;
};
export async function showResults(tenantId: string, sourceId: string, scope: ResultScope, wanted: string | null = null): Promise<PlanShown> {
  const source = await adSource(tenantId, sourceId), connectionId = await usualConnection(source, wanted), plan = await planOf(tenantId, source, scope, connectionId);
  if (!plan) return { scope, connectionId, isActive: false, settings: NO_SETTINGS, version: null, consentAt: null, consentBy: null, startedAt: null, lastSentAt: null, lastError: null, counts: { sent: 0, refused: 0, leftOut: 0, waiting: 0 } };
  const counts = (await queryOne<ResultCounts>(
    `select count(*) filter (where status = 'SENT')::int as sent, count(*) filter (where status in ('REFUSED', 'FAILED'))::int as refused, count(*) filter (where status = 'LEFT_OUT')::int as "leftOut", count(*) filter (where status = 'WAITING')::int as waiting
       from "AdResult" where "tenantId" = $1 and "planId" = $2 and "createdAt" > now() - interval '30 days'`, [tenantId, plan.id]))!;
  const by = plan.consentBy ? await queryOne<{ name: string }>(`select coalesce(nullif(btrim(name), ''), email) as name from "User" where "tenantId" = $1 and id = $2`, [tenantId, plan.consentBy]) : null;
  // The source's forms belong to another connection now: its dataset has to be chosen again.
  const moved = scope === "SOURCE" && source.kind === "META" && plan.connectionId !== source.connectionId, settings = readResultSettings(plan.settings);
  return {
    scope, connectionId: scope === "SOURCE" && source.kind !== "META" ? wanted ?? plan.connectionId : connectionId, isActive: plan.isActive, settings: moved ? { ...settings, account: null, dataset: null } : settings, version: plan.version,
    consentAt: plan.consentAt, consentBy: plan.consentAt ? by?.name ?? "Somebody who left" : null, startedAt: plan.startedAt, lastSentAt: plan.lastSentAt,
    lastError: moved ? "This source uses another Meta connection now. Choose the dataset again and save." : plan.lastError, counts,
  };
}

const input = z.object({ scope: z.enum(["SOURCE", "OTHERS"]), connectionId: z.string().max(100).nullish(), isActive: z.boolean(), consent: z.boolean().default(false), settings: z.unknown(), version: z.number().int().min(1).nullable() });

/** Checked against what the workspace has. What Google calls it is the conversion action's name. */
function known(source: SourceRow, given: unknown, options: Awaited<ReturnType<typeof sourceOptions>>, before: ResultSettings, isActive: boolean, startsNow: boolean): ResultSettings {
  // An unnamed result at Google takes the action's name, so that is filled in before the check.
  const raw = given as { results?: unknown } | null, google = source.kind === "GOOGLE_ADS";
  const parsed = resultSettings.safeParse(google && Array.isArray(raw?.results) ? { ...raw, results: raw.results.map((item: any) => ({ ...item, name: item?.action?.name?.trim?.() || item?.action?.id || "No conversion action yet" })) } : given ?? {});
  if (!parsed.success) throw new SourceError(parsed.error.issues[0]?.message ?? "These settings can't be saved.");
  const settings = parsed.data, now = new Date().toISOString();
  for (const item of settings.results) {
    const { when } = item;
    if (when.kind === "STATUS" && !options.statuses.some((status) => status.key === when.status)) throw new SourceError("One of the lead statuses isn't there any more. Take that result out.");
    const type = when.kind !== "STATUS" && when.typeId ? options.types.find((one) => one.id === when.typeId) : null;
    if ((when.kind === "STAGE" || (when.kind === "WON" && when.typeId)) && !type) throw new SourceError("One of the opportunity types isn't there any more. Take that result out.");
    if (when.kind === "STAGE" && !type!.stages.some((stage) => stage.id === when.stageId)) throw new SourceError("One of the stages isn't there any more. Take that result out.");
    if (google && isActive && !item.action) throw new SourceError("Choose the conversion action of each result.");
    if (!google) item.action = null;
    // Only what happens after a result was put in the list is sent.
    const had = startsNow ? undefined : before.results.find((one) => resultKey(one.when) === resultKey(when));
    item.since = had?.since ?? now;
  }
  if (google) settings.dataset = null;
  return settings;
}

export async function saveResults(user: Admin, sourceId: string, raw: unknown): Promise<void> {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new SourceError("These settings can't be saved.");
  const { scope, isActive, consent, version } = parsed.data, options = await sourceOptions(user.tenantId);
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const source = await adSource(user.tenantId, sourceId, tx), connection = await connectionFor(source, parsed.data.connectionId, tx);
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`ad-results:${user.tenantId}`]);
    const before = await planOf(user.tenantId, source, scope, connection.id, tx, true);
    if ((before?.version ?? null) !== version) throw new Error("SOURCE_STALE");
    const had = readResultSettings(before?.settings), startsNow = isActive && !before?.isActive;
    const settings = known(source, parsed.data.settings, options, had, isActive, startsNow);
    if (isActive) {
      if (!settings.results.length) throw new SourceError("Add at least one result first.");
      if (source.kind === "META" && !settings.dataset) throw new SourceError("Choose the dataset first.");
      if (source.kind === "GOOGLE_ADS" && !settings.account) throw new SourceError("Choose the ad account first.");
      if (scope === "OTHERS" && !consent) throw new SourceError("Confirm first that these students agreed.");
    }
    const agreed = scope === "OTHERS" && consent, id = before?.id ?? randomUUID(), moved = !!before && before.connectionId !== connection.id;
    if (before) await tx.query(
      `update "AdResultPlan" set "connectionId" = $3, "isActive" = $4, settings = $5::jsonb || case when $6 then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object('checks', settings->'checks', 'seenTo', settings->'seenTo')) end,
              "consentBy" = case when not $7 then null when "consentAt" is null then $8 else "consentBy" end, "consentAt" = case when not $7 then null else coalesce("consentAt", now()) end,
              "startedAt" = case when $9 then now() else "startedAt" end, "lastError" = case when $9 or $6 then null else "lastError" end, "lastErrorAt" = case when $9 or $6 then null else "lastErrorAt" end, version = version + 1, "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [user.tenantId, id, connection.id, isActive, JSON.stringify(settings), moved, agreed, user.id, startsNow]);
    else await tx.query(
      `insert into "AdResultPlan" (id, "tenantId", "sourceId", "connectionId", "isActive", settings, "consentBy", "consentAt", "startedAt", "createdBy") values ($1, $2, $3, $4, $5, $6::jsonb, case when $7 then $8 end, case when $7 then now() end, case when $5 then now() end, $8)`,
      [id, user.tenantId, scope === "SOURCE" ? source.id : null, connection.id, isActive, JSON.stringify(settings), agreed, user.id]);
    // What waits when it is switched off is never sent. One that is on its way right now is finished.
    if (before?.isActive && !isActive) await tx.query(`update "AdResult" set status = 'LEFT_OUT', reason = $3, "nextAttemptAt" = null where "tenantId" = $1 and "planId" = $2 and status = 'WAITING' and ("leaseUntil" is null or "leaseUntil" < now())`, [user.tenantId, id, before.consentAt && !agreed ? "The confirmation that they agreed was withdrawn before this was sent." : "The results were switched off before this was sent."]);
    const line = (active: boolean, value: ResultSettings, confirmed: boolean) => ({ results: active, ...(scope === "OTHERS" ? { studentsAgreed: confirmed } : {}), account: value.account?.name || value.account?.id || null, dataset: value.dataset?.name || value.dataset?.id || null, list: value.results.map((item) => `${resultKey(item.when)}: ${item.name}`).join(", ") });
    await writeAuditRow(user as never, {
      action: "UPDATE", entityType: scope === "SOURCE" ? "CAPTURE_SOURCE" : "CAPTURE_CONNECTION", entityId: scope === "SOURCE" ? source.id : connection.id,
      ...(before ? { before: line(before.isActive, had, !!before.consentAt) } : {}), after: line(isActive, settings, agreed), extraMetadata: { change: scope === "SOURCE" ? "results for the ads" : "results of leads that came another way" },
    }, tx);
  });
}

// ---- The list ---------------------------------------------------------------------------------------------------

export type ResultRow = { id: string; leadId: string | null; leadName: string | null; eventName: string; happenedAt: Date; status: ResultStatus; reason: string | null; attempts: number; sentAt: Date | null; nextAttemptAt: Date | null };
const PAGE = 50;
const WHERE: Record<ResultFilter, string> = { ALL: "true", SENT: `r.status = 'SENT'`, REFUSED: `r.status in ('REFUSED', 'FAILED')`, LEFT_OUT: `r.status = 'LEFT_OUT'`, WAITING: `r.status = 'WAITING'` };
/** The newest first. A lead this person may not open is only counted: no name, no link. */
export async function listResults(user: Viewer & { tenantId: string }, sourceId: string, scope: ResultScope, options: { connectionId?: string | null; filter?: string | null; before?: string | null } = {}): Promise<{ rows: ResultRow[]; next: string | null }> {
  const source = await adSource(user.tenantId, sourceId), plan = await planOf(user.tenantId, source, scope, await usualConnection(source, options.connectionId ?? null));
  if (!plan) return { rows: [], next: null };
  const filter = RESULT_FILTERS.find((item) => item === options.filter) ?? "ALL", [day, id] = options.before?.split("~") ?? [];
  if (day && !Number.isFinite(Date.parse(day))) return { rows: [], next: null };
  const rows = await query<Record<string, any>>(
    `select r.id, r."leadId", l.name as "leadName", r."eventName", r."happenedAt", r.status, r.reason, r.attempts, r."sentAt", r."nextAttemptAt", to_char(r."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from "AdResult" r join "Lead" l on l.id = r."leadId" and l."tenantId" = r."tenantId"
      where r."tenantId" = $1 and r."planId" = $2 and ${WHERE[filter]} and ($3::timestamptz is null or (r."createdAt", r.id) < ($3::timestamptz, $4::text)) order by r."createdAt" desc, r.id desc limit ${PAGE + 1}`, [user.tenantId, plan.id, day || null, id ?? null]);
  const page = rows.slice(0, PAGE), last = page.at(-1), open = await filterVisibleLeadIds(user, page.map((row) => row.leadId));
  return { rows: page.map(({ at: _at, ...row }) => ({ ...row, ...(open.has(row.leadId) ? {} : { leadId: null, leadName: null }) }) as ResultRow), next: rows.length > PAGE && last ? `${last.at}~${last.id}` : null };
}

/** Sends one that was refused or failed again, or all of them: in the next minute. */
export async function resend(user: Admin, sourceId: string, raw: unknown): Promise<{ count: number }> {
  const parsed = z.object({ scope: z.enum(["SOURCE", "OTHERS"]), connectionId: z.string().max(100).nullish(), resultId: z.string().max(100).nullable() }).safeParse(raw);
  if (!parsed.success) throw new SourceError("Choose what to send again.");
  const { scope, connectionId, resultId } = parsed.data, source = await adSource(user.tenantId, sourceId), plan = await planOf(user.tenantId, source, scope, await usualConnection(source, connectionId ?? null));
  if (!plan?.isActive) throw new SourceError("Switch the results on first.");
  const count = await execute(`update "AdResult" set status = 'WAITING', reason = null, attempts = 0, "nextAttemptAt" = now(), "leaseUntil" = null where "tenantId" = $1 and "planId" = $2 and status in ('REFUSED', 'FAILED') and ($3::text is null or id = $3)`, [user.tenantId, plan.id, resultId]);
  if (count) await writeAuditRow(user as never, { action: "UPDATE", entityType: scope === "SOURCE" ? "CAPTURE_SOURCE" : "CAPTURE_CONNECTION", entityId: scope === "SOURCE" ? source.id : plan.connectionId, extraMetadata: { change: "results sent again", count } });
  return { count };
}

// ---- Asking Meta and Google -------------------------------------------------------------------------------------

/** The datasets, or the conversion actions, of an ad account. */
export async function placesFor(tenantId: string, sourceId: string, wanted: string | null, accountId: string): Promise<{ places: Array<{ id: string; name: string }> }> {
  const connection = await connectionFor(await adSource(tenantId, sourceId), wanted);
  if (!/^\d{1,30}$/.test(accountId)) throw new SourceError("Choose the ad account first.");
  return { places: connection.kind === "META" ? await datasetsOf(connection, accountId) : await actionsOf(connection, accountId) };
}

/** META: a test result that shows under "Test events" there. GOOGLE_ADS: a check that keeps nothing. Never a real person. */
export async function tryResults(user: Admin, sourceId: string, raw: unknown): Promise<void> {
  const parsed = z.object({ connectionId: z.string().max(100).nullish(), account: z.string().regex(/^\d{1,30}$/).nullish(), place: z.string().regex(/^\d{1,30}$/), name: z.string().trim().max(100).default(""), testCode: z.string().trim().max(60).nullish() }).safeParse(raw);
  if (!parsed.success) throw new SourceError("Choose where the results go first.");
  const { place, account, name, testCode } = parsed.data, connection = await connectionFor(await adSource(user.tenantId, sourceId), parsed.data.connectionId), currency = await workspaceCurrency(user.tenantId);
  if (connection.kind === "META") {
    if (!testCode || !/^[A-Za-z0-9_-]{4,60}$/.test(testCode)) throw new SourceError("Enter the test code. It stands in Meta's Events Manager under Test events.");
    return testMeta(connection, place, name || "Test", testCode, currency);
  }
  if (!account) throw new SourceError("Choose the ad account first.");
  return checkGoogle(connection, place, { accountId: account, currency, agreed: false });
}
