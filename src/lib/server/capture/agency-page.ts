import { randomBytes, randomUUID } from "node:crypto";
import { execute, query, queryOne, queryOneAsSystem } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { readSourceSettings } from "@/lib/capture/sources";
import type { CapturedField } from "@/lib/capture/rules";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { externalReference, hashOf, readSource, SourceError, type SourceRow } from "@/lib/server/capture/sources";
import { logEvent } from "@/lib/server/logger";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { activeStandIn } from "@/lib/server/stand-in";
import { writeAuditRow } from "@/lib/server/audit-write";

// An agency's own page: who may open it, the emailed link, and what it shows. These people are no users of the CRM:
// the page works with this file and uploads.ts only, always for one source, and gives back what the agency itself sent
// plus the few things the admin chose to show.

type Admin = { id: string; tenantId: string };
const LINK_MINUTES = 30, SESSION_DAYS = 14;
export const AGENCY_COOKIE = "agency_session";
export const agencyPageAddress = (sourceId: string) => `${publicAppOrigin()}/agency/${sourceId}`;
const SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- People, by the admin ---------------------------------------------------------------------------------------

export type ContactShown = { id: string; email: string; name: string | null; lastSeenAt: Date | null; createdAt: Date };
export async function listContacts(tenantId: string, sourceId: string): Promise<ContactShown[]> {
  if (!(await readSource(tenantId, sourceId))) throw new Error("SOURCE_NOT_FOUND");
  return query<ContactShown>(`select id, email, name, "lastSeenAt", "createdAt" from "CaptureContact" where "tenantId" = $1 and "sourceId" = $2 and "isActive" order by email`, [tenantId, sourceId]);
}

export async function addContact(user: Admin, sourceId: string, input: { email: string; name?: string | null }): Promise<{ id: string; sent: boolean }> {
  const email = input.email.trim().toLowerCase(), name = input.name?.trim().slice(0, 120) || null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new SourceError("Enter an email address.");
  const source = await readSource(user.tenantId, sourceId);
  if (!source || source.archivedAt || source.kind !== "AGENCY") throw new Error("SOURCE_NOT_FOUND");
  const id = await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    if (Number((await tx.query(`select count(*)::int as count from "CaptureContact" where "tenantId" = $1 and "sourceId" = $2 and "isActive"`, [user.tenantId, sourceId])).rows[0].count) >= 50) throw new SourceError("A source can have at most 50 people.");
    const row = (await tx.query<{ id: string }>(`insert into "CaptureContact" (id, "tenantId", "sourceId", email, name, "createdBy") values ($1, $2, $3, $4, $5, $6) on conflict ("sourceId", email) do update set "isActive" = true, name = coalesce(excluded.name, "CaptureContact".name) returning id`, [randomUUID(), user.tenantId, sourceId, email, name, user.id])).rows[0];
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "CAPTURE_SOURCE", entityId: sourceId, after: { name: source.name }, extraMetadata: { change: "person added", contact: email } }, tx);
    return row.id;
  });
  return { id, sent: await sendLink(source, { id, email, name }, true) };
}
export async function removeContact(user: Admin, sourceId: string, id: string): Promise<void> {
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const row = (await tx.query<{ email: string }>(`update "CaptureContact" set "isActive" = false where "tenantId" = $1 and "sourceId" = $2 and id = $3 and "isActive" returning email`, [user.tenantId, sourceId, id])).rows[0];
    if (!row) throw new Error("CONTACT_NOT_FOUND");
    // Out at once, wherever they are signed in.
    await tx.query(`delete from "CaptureAccess" where "tenantId" = $1 and "contactId" = $2`, [user.tenantId, id]);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "CAPTURE_SOURCE", entityId: sourceId, after: {}, extraMetadata: { change: "person removed", contact: row.email } }, tx);
  });
}

// ---- Signing in -------------------------------------------------------------------------------------------------

/** A source whose page is open. Before the workspace is known, so by the system. */
async function openSource(sourceId: string): Promise<(SourceRow & { workspace: string }) | null> {
  if (!SOURCE_ID.test(sourceId)) return null;
  const row = await queryOneAsSystem<Record<string, any>>(`select s.*, t.name as workspace from "CaptureSource" s join "Tenant" t on t.id = s."tenantId" and t.status = 'ACTIVE' where s.id = $1 and s.kind = 'AGENCY' and s."archivedAt" is null`, [sourceId]);
  return row ? ({ ...row, settings: readSourceSettings(row.settings), seenFields: row.seenFields ?? [] } as SourceRow & { workspace: string }) : null;
}

async function sendLink(source: SourceRow, contact: { id: string; email: string; name: string | null }, invited: boolean): Promise<boolean> {
  const { tenantId } = source, token = randomBytes(32).toString("base64url"), id = randomUUID();
  // A link in an invitation lasts a day longer: it isn't waited for.
  await execute(`insert into "CaptureAccess" (id, "tenantId", "contactId", kind, "tokenHash", "expiresAt") values ($1, $2, $3, 'LINK', $4, now() + make_interval(mins => $5))`, [id, tenantId, contact.id, hashOf(token), invited ? 24 * 60 : LINK_MINUTES]);
  const [workspace, actor] = await Promise.all([queryOne<{ name: string }>(`select name from "Tenant" where id = $1`, [tenantId]), activeStandIn(tenantId)]);
  if (!actor) return false;
  // Behind the #, so that it never reaches a server's log.
  const link = `${agencyPageAddress(source.id)}#in=${token}`, name = workspace?.name ?? "The CRM";
  try {
    // The kind "PORTAL_CODE" is what the rest of the CRM knows as a sign-in message: sent whatever the preferences say, and never shown to anybody of the workspace.
    const result = await queueCommunicationForTenant({ id: actor, tenantId, isTenantAdmin: true, changeSource: { kind: "LEAD_SOURCE", id: source.id, label: source.name } } as never, {
      channel: "EMAIL", recipient: contact.email, subject: invited ? `Send your leads to ${name}` : `Your sign-in link for ${name}`,
      body: [contact.name ? `Hello ${contact.name},` : "Hello,", ...(invited ? [`${name} has opened a page for you to upload your leads and to see what became of them. Open it with this link:`] : ["Open your page with this link:"]), link,
        invited ? "The link works once, within a day. Later you can get a new one on the same page with this email address." : `The link works once, within ${LINK_MINUTES} minutes. If you didn't ask for it, you can leave this email.`].join("\n\n"),
      sourceType: "PORTAL_CODE", sourceId: source.id, mergedFields: [], idempotencyKey: `portal-code.${id}`,
    });
    return (result as { status?: string } | null)?.status !== "SUPPRESSED";
  } catch (error) {
    logEvent("error", "agency_link_failed", { tenantId, sourceId: source.id, code: error instanceof Error ? error.message.slice(0, 80) : "ERROR" });
    return false;
  }
}

/** Sends a link when this address belongs to the source. The answer to the visitor is the same either way. */
export async function askForLink(sourceId: string, email: string): Promise<void> {
  const source = await openSource(sourceId);
  if (!source) return;
  await runInWorkspace(source.tenantId, async () => {
    const contact = await queryOne<{ id: string; email: string; name: string | null }>(`select id, email, name from "CaptureContact" where "tenantId" = $1 and "sourceId" = $2 and email = $3 and "isActive"`, [source.tenantId, source.id, email.trim().toLowerCase()]);
    if (contact) await sendLink(source, contact, false);
  });
}
/** Changes a link into a sign-in, once. */
export async function signIn(sourceId: string, token: string): Promise<{ session: string; maxAge: number } | null> {
  const source = await openSource(sourceId);
  if (!source || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return runInWorkspace(source.tenantId, () => withTransaction({ id: "", tenantId: source.tenantId } as never, async (tx) => {
    const link = (await tx.query<{ contactId: string }>(
      `update "CaptureAccess" a set "usedAt" = now() from "CaptureContact" c where a."tokenHash" = $1 and a."tenantId" = $2 and a.kind = 'LINK' and a."usedAt" is null and a."expiresAt" > now() and c.id = a."contactId" and c."sourceId" = $3 and c."isActive" returning a."contactId"`, [hashOf(token), source.tenantId, source.id])).rows[0];
    if (!link) return null;
    const session = randomBytes(32).toString("base64url");
    await tx.query(`insert into "CaptureAccess" (id, "tenantId", "contactId", kind, "tokenHash", "expiresAt") values ($1, $2, $3, 'SESSION', $4, now() + make_interval(days => ${SESSION_DAYS}))`, [randomUUID(), source.tenantId, link.contactId, hashOf(session)]);
    await tx.query(`update "CaptureContact" set "lastSeenAt" = now() where "tenantId" = $1 and id = $2`, [source.tenantId, link.contactId]);
    return { session, maxAge: SESSION_DAYS * 24 * 60 * 60 };
  }));
}
export type Visitor = { source: SourceRow & { workspace: string }; contact: { id: string; email: string; name: string | null } };
/** Whoever is signed in to this source's page. Its workspace, people and source are looked at on every request. */
export async function visitor(sourceId: string, session: string | undefined): Promise<Visitor | null> {
  if (!session || !/^[A-Za-z0-9_-]{43}$/.test(session)) return null;
  const source = await openSource(sourceId);
  if (!source) return null;
  const contact = await runInWorkspace(source.tenantId, () => queryOne<Visitor["contact"]>(
    `select c.id, c.email, c.name from "CaptureAccess" a join "CaptureContact" c on c.id = a."contactId" and c."isActive" where a."tokenHash" = $1 and a."tenantId" = $2 and a.kind = 'SESSION' and a."expiresAt" > now() and c."sourceId" = $3`, [hashOf(session), source.tenantId, source.id]));
  return contact ? { source, contact } : null;
}
export const signOut = (source: Pick<SourceRow, "tenantId">, session: string) => runInWorkspace(source.tenantId, () => execute(`delete from "CaptureAccess" where "tenantId" = $1 and "tokenHash" = $2`, [source.tenantId, hashOf(session)]));

// ---- What it shows ----------------------------------------------------------------------------------------------

export type AgencyLead = {
  id: string; name: string; phone: string | null; email: string | null; reference: string | null; row: number | null; fileName: string | null; sentAt: Date;
  /** WAITING, NEW, KNOWN (somebody else brought them, or they were here), AGAIN (this agency sent them before), REFUSED. */
  state: "WAITING" | "NEW" | "KNOWN" | "AGAIN" | "REFUSED"; reason: string | null;
  status?: string | null; contacted?: boolean; stage?: string | null; enrolled?: boolean;
};
const PAGE = 50;
export type AgencyFilter = "ALL" | "NEW" | "KNOWN" | "REFUSED";
const WHERE: Record<AgencyFilter, string> = { ALL: "true", NEW: `e."leadResult" = 'CREATED'`, KNOWN: `e."leadResult" in ('UPDATED', 'UNCHANGED')`, REFUSED: `e.status in ('REFUSED', 'FAILED')` };

/**
 * The leads of this agency with what it sent itself: never a value of the CRM's, which somebody else may have written.
 * How a lead is doing is told only for the ones it brought, and only what the admin chose.
 */
export async function agencyLeads(source: SourceRow, options: { filter?: AgencyFilter; uploadId?: string | null; before?: string | null } = {}): Promise<{ rows: AgencyLead[]; next: string | null }> {
  const { tenantId, settings } = source, shows = new Set(settings.shows), [day, id] = options.before?.split("~") ?? [];
  const rows = await query<Record<string, any>>(
    `select e.id, e.status, e.reason, e."leadResult", e."leadFields", e.payload, e."externalId", e."rowNumber", u."fileName", e."createdAt", to_char(e."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
            ${shows.has("STATUS") ? `(select coalesce(s.label, l.status) from "Lead" l left join "LeadStatusDefinition" s on s."tenantId" = l."tenantId" and s.key = l.status where l.id = e."leadId" and l."tenantId" = e."tenantId" and l."deletedAt" is null)` : "null"} as "leadStatus",
            ${shows.has("STAGE") ? `(select s.name from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o.id = e."opportunityId" and o."tenantId" = e."tenantId" and o."deletedAt" is null)` : "null"} as stage,
            ${shows.has("ENROLLED") ? `exists (select 1 from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" and s."isWon" where o."leadId" = e."leadId" and o."tenantId" = e."tenantId" and o."deletedAt" is null)` : "false"} as enrolled,
            ${shows.has("CONTACTED") ? `(exists (select 1 from "Activity" a join "ActivityType" t on t.id = a."typeId" and t."systemKey" in ('CALL', 'EMAIL', 'WHATSAPP', 'SMS') where a."leadId" = e."leadId" and a."tenantId" = e."tenantId" and a."deletedAt" is null and coalesce(a."createdSource"->>'kind', 'USER') = 'USER')
              or exists (select 1 from "TelephonyCallLog" c where c."leadId"::text = e."leadId" and c."tenantId"::text = e."tenantId" and upper(c.direction) <> 'INBOUND'))` : "false"} as contacted,
            case when e."leadResult" in ('UPDATED', 'UNCHANGED') then exists (select 1 from "CaptureEvent" b where b."tenantId" = e."tenantId" and b."leadId" = e."leadId" and b."sourceId" = e."sourceId" and b."leadResult" = 'CREATED') end as ours
       from "CaptureEvent" e left join "CaptureUpload" u on u.id = e."uploadId"
      where e."tenantId" = $1 and e."sourceId" = $2 and e.status <> 'TEST' and ($3::text is null or e."uploadId" = $3) and ${WHERE[options.filter ?? "ALL"]}
        and ($4::timestamptz is null or (e."createdAt", e.id) < ($4::timestamptz, $5::text))
      order by e."createdAt" desc, e.id desc limit ${PAGE + 1}`, [tenantId, source.id, options.uploadId ?? null, day ?? null, id ?? null]);
  const page = rows.slice(0, PAGE), last = page.at(-1);
  return {
    rows: page.map((item): AgencyLead => {
      const sent = item.status === "DONE" ? Object.fromEntries(((item.leadFields ?? []) as CapturedField[]).map((field) => [field.key, field.value === null ? "" : String(field.value)])) : guessed(item.payload?.values ?? {});
      const state: AgencyLead["state"] = item.status === "WAITING" ? "WAITING" : item.status !== "DONE" ? "REFUSED" : item.leadResult === "CREATED" ? "NEW" : item.ours ? "AGAIN" : "KNOWN";
      return {
        id: item.id, name: sent.name || sent.phone || sent.email || "No name", phone: sent.phone || null, email: sent.email || null, reference: externalReference(item.externalId), row: item.rowNumber, fileName: item.fileName, sentAt: item.createdAt, state,
        reason: state === "REFUSED" ? (item.status === "FAILED" ? "Something went wrong on our side. It can be tried again." : item.reason) : null,
        ...(state === "NEW" ? { ...(shows.has("STATUS") ? { status: item.leadStatus } : {}), ...(shows.has("CONTACTED") ? { contacted: item.contacted } : {}), ...(shows.has("STAGE") ? { stage: item.stage } : {}), ...(shows.has("ENROLLED") ? { enrolled: item.enrolled } : {}) } : {}),
      };
    }),
    next: rows.length > PAGE && last ? `${last.at}~${last.id}` : null,
  };
  function guessed(values: Record<string, unknown>): Record<string, string> {
    const words = Object.entries(values).map(([key, value]) => [key.toLowerCase(), String(value)] as const), find = (pattern: RegExp) => words.find(([key]) => pattern.test(key))?.[1] ?? "";
    return { name: find(/name/), phone: find(/phone|mobile|contact|whatsapp/), email: find(/mail/) };
  }
}
