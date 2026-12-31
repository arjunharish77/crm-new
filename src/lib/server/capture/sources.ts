import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execute, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { flatFields, LEAVE_OUT, readSourceSettings, sourceSettings, targetFields, type SourceKind, type SourceSettings, type TargetField } from "@/lib/capture/sources";
import { ACTIVE_USER_IN_WORKSPACE } from "@/lib/server/capture/sql";
import { writeAuditRow } from "@/lib/server/audit-write";
import { captureSettingsPage, knownFieldRules } from "@/lib/server/capture/settings";
import { publicAppOrigin } from "@/lib/server/public-app-url";

// The sources themselves (docs/crm/LEAD_SOURCES_PLAN.md): a Meta form, a Google lead form, an agency. What they send in
// is received and worked off in intake.ts. Tenant admins only; the routes check it.

export class SourceError extends Error {}
type Admin = { id: string; tenantId: string };

export type SourceRow = {
  id: string; tenantId: string; kind: SourceKind; name: string; isActive: boolean; connectionId: string | null; settings: SourceSettings;
  keyHash: string | null; keyHint: string | null; previousKeyHash: string | null; previousKeyExpiresAt: Date | null; keyChangedAt: Date | null;
  lastReceivedAt: Date | null; seenFields: string[]; sweptAt: Date | null; sweepTriedAt: Date | null; spendReadAt: Date | null; spendErrorAt: Date | null; spendError: string | null; lastErrorAt: Date | null; lastError: string | null; version: number; archivedAt: Date | null; createdAt: Date;
};
const row = (item: Record<string, any> | null | undefined): SourceRow | null => (item ? ({ ...item, settings: readSourceSettings(item.settings), seenFields: item.seenFields ?? [] } as SourceRow) : null);

export const readSource = async (tenantId: string, id: string, client?: Queryable) => row(await queryOne<Record<string, any>>(`select * from "CaptureSource" where "tenantId" = $1 and id = $2`, [tenantId, id], client));

// ---- Keys -------------------------------------------------------------------------------------------------------

export const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string | null) => !!b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** The source a sender names in its address, when the key it shows is that source's. An unknown source and a wrong key look the same. */
export async function sourceBySender(kind: SourceKind, id: string, key: string): Promise<SourceRow | null> {
  if (!key || key.length > 200) return null;
  // The workspace isn't known before this look-up.
  const source = row(await queryOneAsSystem<Record<string, any>>(`select s.* from "CaptureSource" s join "Tenant" t on t.id = s."tenantId" and t.status = 'ACTIVE' where s.id = $1 and s.kind = $2 and s."archivedAt" is null`, [id, kind]));
  if (!source) return null;
  const hash = hashOf(key), before = source.previousKeyExpiresAt && new Date(source.previousKeyExpiresAt) > new Date() ? source.previousKeyHash : null;
  return sameHash(hash, source.keyHash) || sameHash(hash, before) ? source : null;
}

/** A new key, shown this once. The one before it goes on working for a day. */
export async function newSourceKey(user: Admin, id: string): Promise<{ key: string }> {
  const key = randomBytes(24).toString("base64url");
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const source = row((await tx.query(`select * from "CaptureSource" where "tenantId" = $1 and id = $2 and "archivedAt" is null for update`, [user.tenantId, id])).rows[0]);
    if (!source) throw new Error("SOURCE_NOT_FOUND");
    if (source.kind === "META") throw new SourceError("Meta doesn't use a key.");
    await tx.query(
      `update "CaptureSource" set "previousKeyHash" = "keyHash", "previousKeyExpiresAt" = case when "keyHash" is null then null else now() + interval '24 hours' end, "keyHash" = $3, "keyHint" = $4, "keyChangedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [user.tenantId, id, hashOf(key), key.slice(-4)]);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "CAPTURE_SOURCE", entityId: id, after: { name: source.name }, extraMetadata: { change: source.keyHash ? "key replaced" : "key made" } }, tx);
  });
  return { key };
}

// ---- What a source is given to choose from ----------------------------------------------------------------------

export type SourceOptions = Awaited<ReturnType<typeof sourceOptions>>;
export async function sourceOptions(tenantId: string) {
  const [page, teams, people, statuses, connections] = await Promise.all([
    captureSettingsPage(tenantId),
    query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId"::text = $1 and "isActive" = true order by lower(name) limit 500`, [tenantId]),
    query<{ id: string; name: string }>(`select u.id, coalesce(nullif(btrim(u.name), ''), u.email) as name from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and ${ACTIVE_USER_IN_WORKSPACE} order by lower(coalesce(nullif(btrim(u.name), ''), u.email)) limit 1000`, [tenantId]),
    query<{ key: string; label: string }>(`select key, label from "LeadStatusDefinition" where "tenantId" = $1 and "isActive" order by "order", label limit 200`, [tenantId]).catch(() => []),
    query<{ id: string; name: string; kind: "META" | "GOOGLE_ADS"; config: Record<string, any> }>(`select id, name, kind, config from "CaptureConnection" where "tenantId" = $1 and "isActive" order by lower(name)`, [tenantId]),
  ]);
  return {
    leadFields: page.leadFields, types: page.types, teams, people, statuses, workspaceRules: page.settings,
    connections: connections.map(({ config, ...item }) => ({ ...item, pages: (config.pages ?? []) as Array<{ id: string; name: string }>, accounts: (config.accounts ?? []) as Array<{ id: string; name: string; currency?: string }> })),
  };
}
/** The CRM's fields a sender's fields can go to. */
export function targetsFor(settings: SourceSettings, options: Pick<SourceOptions, "leadFields" | "types">): TargetField[] {
  const type = settings.makes === "BOTH" ? options.types.find((item) => item.id === settings.typeId) : undefined;
  return targetFields(options.leadFields, type ? type.fields : null);
}

// ---- Making and changing them -----------------------------------------------------------------------------------

export type SourceInput = { name: string; kind: SourceKind; isActive: boolean; connectionId: string | null; settings: unknown };

async function checked(tenantId: string, id: string | null, input: SourceInput, options: SourceOptions, client: Queryable): Promise<{ name: string; settings: SourceSettings; connectionId: string | null }> {
  const name = input.name.trim();
  if (!name) throw new SourceError("Give the source a name.");
  if (name.length > 120) throw new SourceError("The name can have at most 120 characters.");
  if (await queryOne(`select id from "CaptureSource" where "tenantId" = $1 and lower(btrim(name)) = lower($2) and "archivedAt" is null and id is distinct from $3`, [tenantId, name, id], client)) throw new SourceError("There is a source with this name already.");
  const parsed = sourceSettings.safeParse(input.settings ?? {});
  if (!parsed.success) throw new SourceError(parsed.error.issues[0]?.message ?? "These settings can't be saved.");
  const settings = parsed.data;
  if (settings.makes === "BOTH") {
    const type = options.types.find((item) => item.id === settings.typeId && item.isActive);
    if (!type) throw new SourceError("Choose which type of opportunity it makes.");
    if (settings.stageId && !type.stages.some((stage) => stage.id === settings.stageId && !stage.isClosed && !stage.isWon)) throw new SourceError("Choose an open stage for new opportunities.");
    settings.own.opportunity = knownFieldRules(settings.own.opportunity, type.fields);
  } else Object.assign(settings, { typeId: null, stageId: null, title: "", own: { ...settings.own, opportunity: {} } });
  settings.own.lead = knownFieldRules(settings.own.lead, options.leadFields);
  const targets = new Set(targetsFor(settings, options).map((field) => field.key));
  // A field that was deleted in the meantime is dropped; the sender's field then asks for a new match.
  settings.mapping = settings.mapping.filter((item) => item.to === LEAVE_OUT || targets.has(item.to));
  settings.fixed = settings.fixed.filter((item) => targets.has(item.to) && !["note", "campaign", "externalId"].includes(item.to));
  const { assign } = settings;
  if (assign.to === "TEAM" && !options.teams.some((team) => team.id === assign.id)) throw new SourceError("Choose the team that gets the leads.");
  if (assign.to === "PERSON" && !options.people.some((person) => person.id === assign.id)) throw new SourceError("Choose the person who gets the leads.");
  if (assign.to === "RULES") assign.id = null;

  const connectionId = input.kind === "META" ? input.connectionId : null;
  if (input.kind === "META") {
    if (!options.connections.some((item) => item.id === connectionId && item.kind === "META")) throw new SourceError("Choose the Meta connection the forms belong to.");
    if (!settings.page) throw new SourceError("Choose the Facebook page.");
    // One lead goes to one source: two that take the same form would each make it.
    const others = await query<{ name: string; settings: unknown }>(`select name, settings from "CaptureSource" where "tenantId" = $1 and kind = 'META' and "archivedAt" is null and id is distinct from $2`, [tenantId, id], client);
    for (const other of others) {
      const theirs = readSourceSettings(other.settings);
      if (theirs.page?.id !== settings.page.id) continue;
      const shared = settings.forms.find((form) => theirs.forms.some((item) => item.id === form.id));
      if (shared) throw new SourceError(`“${other.name}” takes the form “${shared.name || shared.id}” already.`);
      if (!settings.forms.length && !theirs.forms.length) throw new SourceError(`“${other.name}” takes all forms of this page already.`);
    }
  } else Object.assign(settings, { page: null, forms: [] });
  if (settings.spend && !options.connections.some((item) => item.id === settings.spend!.connectionId)) throw new SourceError("Choose the ad account the spend is read from.");
  if (settings.spend) {
    // The same money counted for two sources would make both look dear, also when they reach the account in two ways.
    const accountOf = (spend: { connectionId: string; accountId: string } | null) => (spend ? `${options.connections.find((item) => item.id === spend.connectionId)?.kind ?? spend.connectionId}:${spend.accountId.replace(/\D/g, "")}` : null);
    const others = await query<{ name: string; settings: unknown }>(`select name, settings from "CaptureSource" where "tenantId" = $1 and "archivedAt" is null and id is distinct from $2`, [tenantId, id], client);
    for (const other of others) {
      const theirs = readSourceSettings(other.settings).spend, { campaigns } = settings.spend;
      if (theirs && accountOf(theirs) === accountOf(settings.spend) && (!campaigns.length || !theirs.campaigns.length || campaigns.some((campaign) => theirs.campaigns.includes(campaign)))) throw new SourceError(`“${other.name}” counts the costs of this ad account already. Choose different campaigns for each of the two.`);
    }
  }
  if (settings.spend && settings.pricePerLead !== null) throw new SourceError("Choose either a price per lead or an ad account, not both.");
  if (input.kind !== "AGENCY") settings.shows = ["STATUS"];
  return { name, settings, connectionId };
}

export async function createSource(user: Admin, input: SourceInput): Promise<string> {
  // Read before the transaction: it takes connections of its own.
  const id = randomUUID(), options = await sourceOptions(user.tenantId);
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`capture-sources:${user.tenantId}`]);
    const next = await checked(user.tenantId, null, input, options, tx);
    if (Number((await tx.query(`select count(*)::int as count from "CaptureSource" where "tenantId" = $1 and "archivedAt" is null`, [user.tenantId])).rows[0].count) >= 200) throw new SourceError("A workspace can have at most 200 lead sources.");
    await tx.query(`insert into "CaptureSource" (id, "tenantId", kind, name, "isActive", "connectionId", settings, "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, user.tenantId, input.kind, next.name, input.isActive, next.connectionId, JSON.stringify(next.settings), user.id]);
    await writeAuditRow(user as never, { action: "CREATE", entityType: "CAPTURE_SOURCE", entityId: id, after: { name: next.name, kind: input.kind, isActive: input.isActive, ...next.settings } }, tx);
  });
  return id;
}

export async function updateSource(user: Admin, id: string, input: Omit<SourceInput, "kind">, version: number): Promise<void> {
  const options = await sourceOptions(user.tenantId);
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`capture-sources:${user.tenantId}`]);
    const before = row((await tx.query(`select * from "CaptureSource" where "tenantId" = $1 and id = $2 and "archivedAt" is null for update`, [user.tenantId, id])).rows[0]);
    if (!before) throw new Error("SOURCE_NOT_FOUND");
    if (before.version !== version) throw new Error("SOURCE_STALE");
    const next = await checked(user.tenantId, id, { ...input, kind: before.kind }, options, tx);
    // Forms or a page that weren't taken before: their leads of the last days are looked for soon.
    const otherForms = before.kind === "META" && JSON.stringify([before.settings.page?.id, before.settings.forms.map((form) => form.id)]) !== JSON.stringify([next.settings.page?.id, next.settings.forms.map((form) => form.id)]);
    await tx.query(`update "CaptureSource" set name = $3, "isActive" = $4, "connectionId" = $5, settings = $6, version = version + 1, "sweptAt" = case when $7 then null else "sweptAt" end, "sweepTriedAt" = case when $7 then null else "sweepTriedAt" end, "spendReadAt" = case when $8 then null else "spendReadAt" end, "spendErrorAt" = case when $8 then null else "spendErrorAt" end, "spendError" = case when $8 then null else "spendError" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [user.tenantId, id, next.name, input.isActive, next.connectionId, JSON.stringify(next.settings), otherForms || (!before.isActive && input.isActive), JSON.stringify(before.settings.spend) !== JSON.stringify(next.settings.spend)]);
    await stopLostPlans(tx, user.tenantId);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "CAPTURE_SOURCE", entityId: id, before: { name: before.name, isActive: before.isActive, ...before.settings }, after: { name: next.name, isActive: input.isActive, ...next.settings } }, tx);
  });
}

/**
 * Results go back only while an admin can still reach their settings: a source's own while it is there, those of all
 * other leads through any source of Meta with that connection, or any of Google.
 */
const stopLostPlans = (tx: Queryable, tenantId: string) => tx.query(
  `update "AdResultPlan" p set "isActive" = false, version = p.version + 1, "updatedAt" = now() from "CaptureConnection" c
    where p."tenantId" = $1 and p."isActive" and c."tenantId" = $1 and c.id = p."connectionId" and not exists (select 1 from "CaptureSource" s where s."tenantId" = $1 and s."archivedAt" is null
      and case when p."sourceId" is not null then s.id = p."sourceId" when c.kind = 'GOOGLE_ADS' then s.kind = 'GOOGLE_ADS' else s."connectionId" = c.id end)`, [tenantId]);

/** Gone from the page; its leads, its log and its costs stay in the reports. Nothing more is taken from it. */
export async function archiveSource(user: Admin, id: string): Promise<void> {
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const done = (await tx.query<{ name: string }>(`update "CaptureSource" set "archivedAt" = now(), "isActive" = false, "keyHash" = null, "keyHint" = null, "previousKeyHash" = null, "previousKeyExpiresAt" = null, version = version + 1, "updatedAt" = now() where "tenantId" = $1 and id = $2 and "archivedAt" is null returning name`, [user.tenantId, id])).rows[0];
    if (!done) throw new Error("SOURCE_NOT_FOUND");
    // Nobody of the agency can come in any more.
    await tx.query(`delete from "CaptureAccess" where "tenantId" = $1 and "contactId" in (select id from "CaptureContact" where "sourceId" = $2)`, [user.tenantId, id]);
    await stopLostPlans(tx, user.tenantId);
    await writeAuditRow(user as never, { action: "DELETE", entityType: "CAPTURE_SOURCE", entityId: id, before: { name: done.name } }, tx);
  });
}

// ---- The page ---------------------------------------------------------------------------------------------------

export const senderAddress = (kind: SourceKind, id: string) => (kind === "META" ? null : `${publicAppOrigin()}/api/public/capture/${kind === "GOOGLE_ADS" ? "google-ads" : "agency"}/${id}`);

export type SourceCounts = { received: number; made: number; again: number; refused: number; waiting: number };
/** Leads of the last 30 days; test leads aren't counted. */
async function counts(tenantId: string, id: string | null): Promise<Map<string, SourceCounts>> {
  const rows = await query<{ sourceId: string } & SourceCounts>(
    `select "sourceId", count(*)::int as received, count(*) filter (where "leadResult" = 'CREATED')::int as made, count(*) filter (where "leadResult" in ('UPDATED', 'UNCHANGED'))::int as again,
            count(*) filter (where status in ('REFUSED', 'FAILED'))::int as refused, count(*) filter (where status = 'WAITING')::int as waiting
       from "CaptureEvent" where "tenantId" = $1 and "sourceId" is not null and ($2::text is null or "sourceId" = $2) and status not in ('TEST', 'GONE') and "createdAt" > now() - interval '30 days' group by "sourceId"`, [tenantId, id]);
  return new Map(rows.map(({ sourceId, ...rest }) => [sourceId, rest]));
}
const NOTHING: SourceCounts = { received: 0, made: 0, again: 0, refused: 0, waiting: 0 };
const shown = (source: SourceRow, count: SourceCounts | undefined) => ({
  id: source.id, kind: source.kind, name: source.name, isActive: source.isActive, connectionId: source.connectionId, settings: source.settings, version: source.version,
  address: senderAddress(source.kind, source.id), hasKey: !!source.keyHash, keyHint: source.keyHint, keyChangedAt: source.keyChangedAt,
  previousKeyUntil: source.previousKeyExpiresAt && new Date(source.previousKeyExpiresAt) > new Date() ? source.previousKeyExpiresAt : null,
  lastReceivedAt: source.lastReceivedAt, seenFields: source.seenFields, lastError: [source.lastError, source.spendError && `Costs: ${source.spendError}`].filter(Boolean).join(" ") || null, counts: count ?? NOTHING,
});
export type SourceShown = ReturnType<typeof shown>;

export async function listSources(tenantId: string): Promise<SourceShown[]> {
  const [rows, numbers] = await Promise.all([query<Record<string, any>>(`select * from "CaptureSource" where "tenantId" = $1 and "archivedAt" is null order by lower(name), id`, [tenantId]), counts(tenantId, null)]);
  return rows.map((item) => shown(row(item)!, numbers.get(item.id)));
}
export async function showSource(tenantId: string, id: string): Promise<SourceShown> {
  const source = await readSource(tenantId, id);
  if (!source || source.archivedAt) throw new Error("SOURCE_NOT_FOUND");
  return shown(source, (await counts(tenantId, id)).get(id));
}

export type LogRow = {
  id: string; status: "WAITING" | "DONE" | "REFUSED" | "FAILED" | "TEST"; reason: string | null; leadId: string | null; leadName: string | null; leadResult: string | null;
  opportunityResult: string | null; campaign: Record<string, string> | null; reference: string | null; rowNumber: number | null; fileName: string | null; sent: Record<string, string> | null; attempts: number; createdAt: Date;
};
const LOG_PAGE = 50;
export type LogFilter = "ALL" | "MADE" | "AGAIN" | "REFUSED" | "WAITING" | "TEST";
const LOG_WHERE: Record<LogFilter, string> = {
  ALL: "true", MADE: `e."leadResult" = 'CREATED'`, AGAIN: `e."leadResult" in ('UPDATED', 'UNCHANGED')`, REFUSED: `e.status in ('REFUSED', 'FAILED')`, WAITING: `e.status = 'WAITING'`, TEST: `e.status = 'TEST'`,
};
/** What the source sent, the newest first. What was refused shows what was sent, so that it can be put right. */
export async function sourceLog(tenantId: string, sourceId: string, options: { filter?: LogFilter; uploadId?: string | null; before?: string | null } = {}): Promise<{ rows: LogRow[]; next: string | null }> {
  const [day, id] = options.before?.split("~") ?? [];
  const rows = await query<Record<string, any>>(
    `select e.id, e.status, e.reason, e."leadId", l.name as "leadName", e."leadResult", e."opportunityResult", e.campaign, e."externalId", e."rowNumber", u."fileName", e.payload, e.attempts, e."createdAt", to_char(e."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from "CaptureEvent" e left join "Lead" l on l.id = e."leadId" and l."tenantId" = e."tenantId" left join "CaptureUpload" u on u.id = e."uploadId"
      where e."tenantId" = $1 and e."sourceId" = $2 and e.status <> 'GONE' and ($3::text is null or e."uploadId" = $3) and ${LOG_WHERE[options.filter ?? "ALL"]}
        and ($4::timestamptz is null or (e."createdAt", e.id) < ($4::timestamptz, $5::text))
      order by e."createdAt" desc, e.id desc limit ${LOG_PAGE + 1}`, [tenantId, sourceId, options.uploadId ?? null, day ?? null, id ?? null]);
  const page = rows.slice(0, LOG_PAGE), last = page.at(-1);
  return {
    rows: page.map(({ payload, externalId, at: _at, ...item }) => ({ ...item, reference: externalReference(externalId), sent: payload?.values ? flatFields(payload.values) : null }) as LogRow),
    next: rows.length > LOG_PAGE && last ? `${last.at}~${last.id}` : null,
  };
}
/** The sender's own number without what the CRM added to it; nothing for the rows of a file. */
export const externalReference = (externalId: string | null) => (!externalId || externalId.startsWith("file:") ? null : externalId.split("#")[0] || null);

export async function noteFault(tenantId: string, sourceId: string, message: string | null, client?: Queryable) {
  await execute(`update "CaptureSource" set "lastError" = $3, "lastErrorAt" = case when $3::text is null then null else now() end where "tenantId" = $1 and id = $2 and ("lastError" is distinct from $3 or $3 is not null)`, [tenantId, sourceId, message?.slice(0, 500) ?? null], client);
}
export async function noteSpendFault(tenantId: string, sourceId: string, message: string | null) {
  await execute(`update "CaptureSource" set "spendError" = $3, "spendErrorAt" = case when $3::text is null then null else now() end where "tenantId" = $1 and id = $2 and ("spendError" is distinct from $3 or $3 is not null)`, [tenantId, sourceId, message?.slice(0, 500) ?? null]);
}
