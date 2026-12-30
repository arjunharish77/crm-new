import { execute, query, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { forgetMessages } from "../forget-messages";
import { cancelOpenCharges, erasePayerContact } from "./payments/charges";
import { closePagesAtGateway } from "./payments/orders";

// What portals hold about one person, for a privacy request: all of it in the file they can ask for, and all of it
// gone when they ask for that. Two things stay: that there was a submission, without anything that says who it was, and
// the money records. Contact details go from those too, but a receipt keeps the payer's name (and address) printed on
// it: receipts and tax invoices have to be kept as they were given out.

// Their accounts (one a partner made for them may not know its lead yet), and what was sent in on them or for that lead.
// A partner's own account is never one of them.
const THEIR_ACCOUNTS = `a."tenantId" = $1 and a.kind = 'PERSON' and (a."leadId" = $2 or (a."leadId" is null and a.id in (select x."accountId" from "PortalSubmission" x where x."tenantId" = $1 and x."leadId" = $2)))`;
const MINE = `(s."leadId" = $2 or s."accountId" in (select a.id from "PortalAccount" a where ${THEIR_ACCOUNTS}))`;

export async function portalDataAbout(tenantId: string, leadId: string) {
  const args = [tenantId, leadId];
  const accounts = await query<{ id: string }>(`select id, "portalId", name, email, phone, locale, source, status, "createdAt", "lastSeenAt" from "PortalAccount" a where ${THEIR_ACCOUNTS} order by "createdAt"`, args);
  const submissions = await query<{ id: string }>(`select s.id, s."portalId", s.number, s.title, s.status, s.answers, s."submittedAt", s."createdAt" from "PortalSubmission" s where s."tenantId" = $1 and ${MINE} order by s."createdAt"`, args);
  if (!accounts.length && !submissions.length) return null;
  const of = [tenantId, accounts.map((row) => row.id), submissions.map((row) => row.id)];
  const theirs = `t."tenantId" = $1 and (t."accountId" = any($2::text[]) or t."submissionId" = any($3::text[]))`;
  const [consents, files, messages, fees, payments, receipts, interviews] = await Promise.all([
    query(`select t.kind, t.wording, t."submissionId", t."createdAt", case t.origin->>'kind' when 'LINK' then 'signed in with a link from us' when 'STAFF' then 'given by our staff' else 'signed in with a code' end as "how" from "PortalConsent" t where ${theirs} order by t."createdAt"`, of),
    query(`select t."submissionId", t."fileName", t."contentType", t."byteSize", t."reviewStatus", t."reviewReason", t."createdAt" from "PortalFile" t where ${theirs} and t."deletedAt" is null order by t."createdAt"`, of),
    query(`select t."submissionId", t."from", t.body, t."createdAt" from "PortalMessage" t where ${theirs} order by t."createdAt"`, of),
    query(`select t."submissionId", t.name, t.currency, t."payableMinor", t."paidMinor", t."refundedMinor", t.status, t."dueOn" from "PortalCharge" t where ${theirs} order by t."createdAt"`, of),
    query(`select t."submissionId", t.reference, t.currency, t."receivedMinor", t."refundedMinor", t.status, t.method, t.payer, t."paidAt" from "PortalPayment" t where ${theirs} order by t."createdAt"`, of),
    query(`select t."submissionId", t.kind, t.number, t.currency, t."amountMinor", t."issuedOn" from "PortalReceipt" t where ${theirs} order by t."createdAt"`, of),
    query(`select t."submissionId", t."startsAt", t."endsAt", t.status, t.note, t."createdAt" from "PortalInterview" t where ${theirs} order by t."createdAt"`, of),
  ]);
  return { accounts, submissions, consents, files, messages, fees, payments, receipts, interviews };
}

/** Takes the person out of every portal. Answers with how many, and the stored files to remove once the rows are gone. */
export async function erasePortalPerson(user: { id: string }, tenantId: string, leadId: string): Promise<{ accounts: number; submissions: number; storedFiles: string[] }> {
  const pages: string[] = [];
  const erased = await withTransaction({ id: user.id, tenantId } as never, async (tx) => {
    const args = [tenantId, leadId];
    const accounts = await query<{ id: string; email: string | null; phone: string | null }>(`select id, email, phone from "PortalAccount" a where ${THEIR_ACCOUNTS} for update`, args, tx);
    const submissions = await query<{ id: string }>(`select s.id from "PortalSubmission" s where s."tenantId" = $1 and ${MINE} for no key update`, args, tx);
    const accountIds = accounts.map((row) => row.id), submissionIds = submissions.map((row) => row.id);
    const both = [tenantId, accountIds, submissionIds];
    const storedFiles = await dropFiles(tx, both);
    if (submissionIds.length) {
      const one = [tenantId, submissionIds];
      await execute(`delete from "PortalSubmissionEvent" where "tenantId" = $1 and "submissionId" = any($2::text[])`, one, tx);
      await execute(`delete from "PortalPaymentLink" where "tenantId" = $1 and "chargeId" in (select id from "PortalCharge" where "tenantId" = $1 and "submissionId" = any($2::text[]))`, one, tx);
      // Nobody is asked for this money any more.
      pages.push(...await cancelOpenCharges(tx, tenantId, submissionIds));
      await execute(
        `update "PortalSubmission" set answers = '{}', "staffAnswers" = '{}', subject = subject - 'sentToRecord', title = '', "reopenNote" = null, "backNote" = null, waiting = null, "openSections" = '[]', status = case when status in ('WITHDRAWN', 'CLOSED') then status else 'CLOSED' end,
                "leadId" = null, "applicationId" = null, "opportunityId" = null, "caseId" = null, "syncStatus" = 'DONE', "syncError" = null, "nextSyncAt" = null, revision = revision + 1, "updatedAt" = now()
          where "tenantId" = $1 and id = any($2::text[])`, one, tx);
    }
    await execute(`delete from "PortalInvitation" where "tenantId" = $1 and "leadId" = $2`, args, tx);
    await execute(`delete from "PortalAccess" where "tenantId" = $1 and ("accountId" = any($2::text[]) or "submissionId" = any($3::text[]))`, both, tx);
    await execute(`delete from "PortalInterview" where "tenantId" = $1 and ("accountId" = any($2::text[]) or "submissionId" = any($3::text[]))`, both, tx);
    await execute(`delete from "PortalMessage" where "tenantId" = $1 and ("accountId" = any($2::text[]) or "submissionId" = any($3::text[]))`, both, tx);
    // The wording somebody agreed to stays; where they were when they did doesn't.
    await execute(`update "PortalConsent" set "ipHash" = null where "tenantId" = $1 and ("accountId" = any($2::text[]) or "submissionId" = any($3::text[]))`, both, tx);
    if (accountIds.length) {
      const reachable = accounts.flatMap((row) => [row.email, row.phone]).filter((value): value is string => !!value);
      await execute(`delete from "PortalSession" where "tenantId" = $1 and "accountId" = any($2::text[])`, [tenantId, accountIds], tx);
      await execute(`delete from "PortalCode" where "tenantId" = $1 and ("accountId" = any($2::text[]) or destination = any($3::text[]))`, [tenantId, accountIds, reachable], tx);
      // One that went through the Communications service is known by its key (mail.ts).
      await forgetMessages(tenantId, `o.recipient = any($2::text[]) and (o."sourceType" in ('PORTAL_CODE', 'PORTAL_MESSAGE', 'PORTAL_RECEIPT') or o."idempotencyKey" like 'wf:portal-code.%' or o."idempotencyKey" like 'wf:portal.%')`, [reachable], tx);
      for (const id of accountIds) await erasePayerContact(tx, tenantId, id);
      await execute(
        `update "PortalAccount" set name = '', email = null, "emailVerifiedAt" = null, phone = null, "phoneVerifiedAt" = null, locale = null, source = '{}', "leadId" = null, status = 'ERASED', "updatedAt" = now()
          where "tenantId" = $1 and id = any($2::text[])`, [tenantId, accountIds], tx);
    }
    return { accounts: accountIds.length, submissions: submissionIds.length, storedFiles };
  });
  await closePagesAtGateway(tenantId, pages).catch(() => undefined);
  return erased;
}

/** Their uploads, and the copies of those uploads on their application. */
async function dropFiles(tx: Queryable, both: unknown[]): Promise<string[]> {
  const theirs = `t."tenantId" = $1 and (t."accountId" = any($2::text[]) or t."submissionId" = any($3::text[]))`;
  const objects = await query<{ id: string; storageKey: string | null }>(
    `select o.id, o."storageKey" from "FileObject" o where o."tenantId" = $1 and (o.id in (select t."fileObjectId" from "PortalFile" t where ${theirs})
        or o.id in (select d."fileObjectId" from "ApplicationDocument" d join "PortalFile" t on t."applicationDocumentId" = d.id and t."tenantId" = d."tenantId" where ${theirs}))`, both, tx);
  await execute(`delete from "ApplicationDocument" d using "PortalFile" t where t."applicationDocumentId" = d.id and d."tenantId" = $1 and ${theirs}`, both, tx);
  await execute(`delete from "PortalFile" t where ${theirs}`, both, tx);
  await execute(`delete from "FileObject" where "tenantId" = $1 and id = any($2::text[])`, [both[0], objects.map((row) => row.id)], tx);
  return objects.flatMap((row) => (row.storageKey ? [row.storageKey] : []));
}
