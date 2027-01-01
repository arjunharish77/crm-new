import { createHash } from "node:crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { allFields } from "@/lib/portals/forms";
import { packOf } from "@/lib/portals/packs";
import { readPortalSettings, type PortalSettings } from "@/lib/portals/settings";
import { timeZoneFromFeatureFlags } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { logEvent } from "@/lib/server/logger";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { readPrivateFile } from "@/lib/storage/file-storage";
import { packServer } from "./packs";
import { ensureCharges } from "./payments/charges";
import { currentLead, leadFor, NOT_CONFIRMED, noteOnLead, standIn, updateLeadFrom, type Newcomer, type PortalRef } from "./people";
import { onlyChanged } from "./record-answers";
import { activePartner, type AccountRow } from "./site";
import { addEvent, submissionById, SYSTEM_ACTOR, type SubmissionRow } from "./submission-row";

// What a portal does in the CRM: the lead, the application or opportunity, the documents. It runs right after the
// person's own save has gone through and never holds that up; what fails is tried again by the worker, and after a day
// of failing the workspace's admins are told. Every step finds what an earlier try made. Test ones never get here.

type PortalInfo = PortalRef & { settings: PortalSettings; timeZone: string };
export async function portalInfo(tenantId: string, portalId: string, client?: Queryable): Promise<PortalInfo | null> {
  const row = await queryOne<{ id: string; name: string; settings: unknown; general: unknown }>(`select p.id, p.name, p.settings, (select c."featureFlags"->'generalSettings' from "TenantConfig" c where c."tenantId" = p."tenantId" limit 1) as general from "Portal" p where p."tenantId" = $1 and p.id = $2`, [tenantId, portalId], client);
  return row ? { id: row.id, name: row.name, settings: readPortalSettings(row.settings), timeZone: timeZoneFromFeatureFlags({ generalSettings: row.general }) } : null;
}
const ACCOUNT_COLS = `id, "tenantId", "portalId", "isTest", kind, "partnerId", name, email, "emailVerifiedAt", phone, "phoneVerifiedAt", locale, "leadId", source, status, "createdAt"`;
export const accountById = (tenantId: string, id: string, client?: Queryable) => queryOne<AccountRow>(`select ${ACCOUNT_COLS} from "PortalAccount" where "tenantId" = $1 and id = $2`, [tenantId, id], client);

/** Answers that go to the lead: name parts, email, phone, company and its custom fields. */
export function leadAnswers(submission: Pick<SubmissionRow, "form" | "answers">): { name: string | null; email: string | null; phone: string | null; company: string | null; custom: Record<string, unknown> } {
  const said: Record<string, unknown> = {}, custom: Record<string, unknown> = {};
  for (const field of allFields(submission.form)) {
    const value = submission.answers[field.key];
    if (!field.mapTo || value === undefined || value === null || value === "") continue;
    if (field.mapTo.startsWith("lead.custom.")) custom[field.mapTo.slice("lead.custom.".length)] = value && typeof value === "object" && !Array.isArray(value) ? Object.values(value).filter(Boolean).join(", ") : value;
    else if (field.mapTo.startsWith("lead.")) said[field.mapTo.slice(5)] ??= value;
  }
  const words = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return { name: words(said.name) ?? ([words(said.firstName), words(said.lastName)].filter(Boolean).join(" ") || null), email: words(said.email)?.toLowerCase() ?? null, phone: words(said.phone), company: words(said.company), custom };
}

/** The lead of an account: found or made once, and followed when it was merged. */
export async function ensureLead(account: AccountRow, portal: PortalInfo, extra: Partial<Newcomer> = {}, words?: string): Promise<{ leadId: string; ownerId: string | null } | null> {
  if (account.isTest || account.kind === "PARTNER" || account.status === "ERASED") return null;
  const now = await accountById(account.tenantId, account.id);
  if (!now || now.status === "ERASED") return null;
  const known = await currentLead(account.tenantId, now.leadId);
  if (known) {
    if (known.id !== now.leadId) await execute(`update "PortalAccount" set "leadId" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [account.tenantId, account.id, known.id]);
    return { leadId: known.id, ownerId: known.ownerId };
  }
  const partnerId = typeof now.source.partnerId === "string" ? now.source.partnerId : null, partner = portal.settings.partners.mode === "OFF" ? null : await activePartner(account.tenantId, partnerId);
  const lead = await leadFor(account.tenantId, portal, portal.settings, {
    name: now.name || extra.name || "", email: now.email, phone: now.phone ?? extra.phone ?? null, emailProven: !!now.emailVerifiedAt, phoneProven: !!now.phoneVerifiedAt && !!now.phone, company: extra.company, custom: extra.custom,
    campaign: now.source.campaign && typeof now.source.campaign === "object" ? now.source.campaign as Record<string, unknown> : {}, partnerUserId: partner?.userId ?? null,
  }, words ?? `Signed up on the portal "${portal.name}"${partner ? `, brought by ${partner.name}` : ""}.`, account.id);
  await execute(`update "PortalSubmission" set "leadId" = $3 where "tenantId" = $1 and "accountId" = $2 and "leadId" is null and not "isTest"`, [account.tenantId, account.id, lead.leadId]);
  return { leadId: lead.leadId, ownerId: lead.ownerId };
}

const RETRY_MINUTES = [1, 3, 10, 30, 60, 120, 240, 480];
export async function syncSubmission(tenantId: string, id: string): Promise<boolean> {
  // One at a time per submission; a claim whose server died is free again after five minutes.
  if (!(await execute(`update "PortalSubmission" set "syncClaimedAt" = now() where "tenantId" = $1 and id = $2 and "syncStatus" <> 'DONE' and ("syncClaimedAt" is null or "syncClaimedAt" < now() - interval '5 minutes')`, [tenantId, id]))) return false;
  try {
    const submission = (await submissionById(tenantId, id))!;
    const done = (status = "DONE") => execute(`update "PortalSubmission" set "syncStatus" = $4, "syncError" = null, "syncAttempts" = 0, "nextSyncAt" = null where "tenantId" = $1 and id = $2 and revision = $3 and status = $5 and "syncWanted" = $6`, [tenantId, id, submission.revision, status, submission.status, submission.syncWanted]);
    const portal = await portalInfo(tenantId, submission.portalId), account = await accountById(tenantId, submission.accountId);
    if (submission.isTest || !portal || !account || account.status === "ERASED") { await done(); return true; }
    const pack = packServer(submission.packKey), site = { tenantId, settings: portal.settings, timeZone: portal.timeZone }, said = leadAnswers(submission);
    const lead = await ensureLead(account, portal, { name: said.name ?? undefined, phone: said.phone, company: said.company, custom: said.custom });
    if (!lead) { await done(); return true; }
    const actor = await standIn(tenantId, portal, [lead.ownerId, portal.settings.lead.ownerId]);
    if (submission.leadId !== lead.leadId) await execute(`update "PortalSubmission" set "leadId" = $3 where "tenantId" = $1 and id = $2`, [tenantId, id, lead.leadId]);
    const record = submission.status === "WITHDRAWN" ? null : await pack.ensureRecord(actor, site, submission, lead.leadId);
    if (record && (record.applicationId !== (submission.applicationId ?? undefined) || record.opportunityId !== (submission.opportunityId ?? undefined))) {
      await execute(`update "PortalSubmission" set "applicationId" = coalesce($3, "applicationId"), "opportunityId" = coalesce($4, "opportunityId") where "tenantId" = $1 and id = $2`, [tenantId, id, record.applicationId ?? null, record.opportunityId ?? null]);
      Object.assign(submission, record);
      const stage = (await pack.stages(tenantId, [submission])).get(id);
      // The fees of the stage it starts in: nobody moves it there, so nothing else would make them.
      if (stage) await chargesAtStage({ ...submission, leadId: lead.leadId }, stage.id);
      if (stage) await execute(`update "PortalSubmission" set "stageId" = coalesce("stageId", $3) where "tenantId" = $1 and id = $2`, [tenantId, id, stage.id]);
    }
    const words = packOf(submission.packKey).words.one, about = submission.title ? `: ${submission.title}` : "";
    let isTheirs = true;
    if (submission.status === "SUBMITTED") {
      // Only now do the answers count as said; half-typed ones never reach the lead.
      await onlyChanged(submission, "sentToLead", said.custom, async (custom) => (isTheirs = await updateLeadFrom(tenantId, portal, lead.leadId, { name: said.name ?? account.name, email: account.email ?? said.email, emailProven: !!account.emailVerifiedAt && !!account.email, phone: account.phone ?? said.phone, phoneProven: !!account.phoneVerifiedAt && !!account.phone, company: said.company, custom }, account.id, { id, words: `Sent in the ${words} no. ${submission.number}${about}.` })));
      await pack.sentIn(actor, site, submission);
    }
    await fileToRecord(actor, submission);
    await noteOnce(actor, submission, lead.leadId, `${submission.status}:${submission.submittedAt?.getTime() ?? 0}`, submission.status === "SUBMITTED" ? `Sent in the ${words} no. ${submission.number}${about} on the portal "${portal.name}".${isTheirs ? "" : `\n${NOT_CONFIRMED}`}`
      : submission.status === "WITHDRAWN" ? `Withdrew the ${words} no. ${submission.number}${about} on the portal "${portal.name}".` : submission.status === "IN_PROGRESS" ? `Started the ${words} no. ${submission.number}${about} on the portal "${portal.name}".` : null);
    // Saved again, or a file came through, in the meantime: the next round takes the newer answers.
    if (!(await done())) await execute(`update "PortalSubmission" set "nextSyncAt" = now() where "tenantId" = $1 and id = $2 and "syncStatus" = 'PENDING'`, [tenantId, id]);
    return true;
  } catch (error) {
    await syncFailed(tenantId, id, error).catch(() => undefined);
    return false;
  } finally {
    await execute(`update "PortalSubmission" set "syncClaimedAt" = null where "tenantId" = $1 and id = $2`, [tenantId, id]).catch(() => undefined);
  }
}

/** One line on the lead's timeline per step, also when the work around it had to be tried twice. */
async function noteOnce(actor: Awaited<ReturnType<typeof standIn>>, submission: SubmissionRow, leadId: string, key: string, words: string | null) {
  if (!words) return;
  const fresh = await queryOne(`update "PortalSubmission" set subject = jsonb_set(subject, '{notedKey}', to_jsonb($3::text)) where "tenantId" = $1 and id = $2 and subject->>'notedKey' is distinct from $3 returning id`, [submission.tenantId, submission.id, key]);
  if (fresh) await noteOnLead(actor, leadId, submission.opportunityId, words);
}

async function syncFailed(tenantId: string, id: string, error: unknown) {
  const message = (error instanceof Error ? error.message : "ERROR").slice(0, 300);
  const row = await queryOne<{ syncAttempts: number; number: number; portalId: string }>(`update "PortalSubmission" set "syncAttempts" = "syncAttempts" + 1, "syncError" = $3 where "tenantId" = $1 and id = $2 returning "syncAttempts", number, "portalId"`, [tenantId, id, message]);
  if (!row) return;
  const minutes = RETRY_MINUTES[row.syncAttempts - 1];
  await execute(`update "PortalSubmission" set "syncStatus" = $3, "nextSyncAt" = case when $4::int is null then null else now() + make_interval(mins => $4::int) end where "tenantId" = $1 and id = $2`, [tenantId, id, minutes ? "PENDING" : "FAILED", minutes ?? null]);
  logEvent(minutes ? "warn" : "error", "portal_sync_failed", { tenantId, submissionId: id, attempts: row.syncAttempts, error: message });
  if (!minutes) {
    await addEvent(undefined, { tenantId, id }, "SYNC_FAILED", SYSTEM_ACTOR, false, { message });
    await tellAdmins(tenantId, "A portal couldn't make a record", `No. ${row.number} was sent in, but its record in the CRM couldn't be made: ${message}`, { submissionId: id });
  }
}
/** `key`: news that can be told again after something failed has one, and then every person gets it once. */
export const newsId = (key: string | undefined, userId: string) => (key ? { deliveryId: `portal-${createHash("sha256").update(`${key}:${userId}`).digest("hex").slice(0, 40)}` } : {});
export async function tellAdmins(tenantId: string, title: string, message: string, data: Record<string, unknown>, key?: string) {
  const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL} limit 20`, [tenantId]);
  for (const admin of admins) await createUserNotification({ tenantId, userId: admin.id, title, message, data: { entityType: "PORTAL_SUBMISSION", entityId: data.submissionId ?? null, ...data }, category: "PORTALS", ...newsId(key, admin.id) }).catch(() => undefined);
}

/** Clean files that answer a paper of the checklist go to the record. */
async function fileToRecord(actor: Awaited<ReturnType<typeof standIn>>, submission: SubmissionRow) {
  const pack = packServer(submission.packKey);
  if (!pack.fileToRecord) return;
  // The checklist can get a paper after its file came in: a question's file that nobody looked at yet joins it now.
  const loose = await query<{ id: string; fieldKey: string }>(`select id, "fieldKey" from "PortalFile" where "tenantId" = $1 and "submissionId" = $2 and "deletedAt" is null and "scanStatus" = 'CLEAN' and "documentTypeId" is null and "reviewStatus" = 'NEW'`, [submission.tenantId, submission.id]);
  if (loose.length) {
    const papers = new Map((await pack.requirements(submission.tenantId, submission)).flatMap((paper) => (paper.fieldKey ? [[paper.fieldKey, paper.key] as const] : [])));
    for (const file of loose) if (papers.has(file.fieldKey)) await execute(`update "PortalFile" set "documentTypeId" = $3 where "tenantId" = $1 and id = $2`, [submission.tenantId, file.id, papers.get(file.fieldKey)]);
  }
  const files = await query<{ id: string; documentTypeId: string; fileName: string; storageKey: string; byteSize: number }>(
    `select f.id, f."documentTypeId", f."fileName", f."byteSize", o."storageKey" from "PortalFile" f join "FileObject" o on o.id = f."fileObjectId" and o."tenantId" = f."tenantId" where f."tenantId" = $1 and f."submissionId" = $2 and f."deletedAt" is null and f."scanStatus" = 'CLEAN' and f."documentTypeId" is not null and f."applicationDocumentId" is null order by f."createdAt"`, [submission.tenantId, submission.id]);
  for (const file of files) {
    if (file.byteSize > 5 * 1024 * 1024) continue; // Larger than a document of an application may be; staff open it here.
    const id = await pack.fileToRecord(actor, submission, file, Buffer.from(await readPrivateFile(file.storageKey)));
    if (id) await execute(`update "PortalFile" set "applicationDocumentId" = $3 where "tenantId" = $1 and id = $2`, [submission.tenantId, file.id, id]);
  }
}
export const markForSync = (tx: Queryable | undefined, tenantId: string, id: string) =>
  execute(`update "PortalSubmission" set "syncStatus" = 'PENDING', "syncAttempts" = 0, "syncWanted" = "syncWanted" + 1, "nextSyncAt" = now() + interval '1 minute' where "tenantId" = $1 and id = $2 and not "isTest"`, [tenantId, id], tx);

/** The fees that begin at a stage. */
export const chargesAtStage = (submission: SubmissionRow, stageId: string) =>
  withTransaction({ id: "", tenantId: submission.tenantId }, (tx) => ensureCharges(tx, submission, "STAGE", stageId));
