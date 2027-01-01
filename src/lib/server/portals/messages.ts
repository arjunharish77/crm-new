import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { packOf } from "@/lib/portals/packs";
import type { SiteMessage } from "@/lib/portals/site-types";
import { addCommentToCase, createCaseForTenant } from "@/lib/repositories/cases-postgres";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { PortalError, portalInputError } from "./errors";
import { accountPageLink, tellPerson } from "./mail";
import { currentLead, noteOnLead, standIn } from "./people";
import { siteForPortal, type AccountRow, type SiteContext } from "./site";
import { ownSubmission, submissionById } from "./submission-row";
import { tellStaff } from "./submissions";
import { accountById, ensureLead, portalInfo, tellAdmins } from "./sync";

// Questions and answers. Every message is kept here, so the person always sees one conversation. Where the portal
// answers through cases, a question also opens a case (or goes into the open one), and what staff answer there as a
// public comment comes back here. An internal note never does.

type MessageRow = { id: string; accountId: string; submissionId: string | null; caseId: string | null; from: "PERSON" | "STAFF"; authorName: string | null; body: string; createdAt: Date };
const COLS = `m.id, m."accountId", m."submissionId", m."caseId", m."from", m."authorName", m.body, m."createdAt"`;
const shown = (row: MessageRow, team: string): SiteMessage => ({ id: row.id, from: row.from, author: row.from === "STAFF" ? team : row.authorName ?? "", body: row.body, createdAt: new Date(row.createdAt).toISOString() });
export const questionsOpen = (site: Pick<SiteContext, "settings">) => site.settings.questions.mode !== "OFF";

/** `submissionId` null: questions that aren't about one of theirs. Reading marks the answers as read. */
export async function listMessages(site: SiteContext, account: AccountRow, submissionId: string | null): Promise<{ messages: SiteMessage[] }> {
  if (submissionId) await ownSubmission(site, account, submissionId);
  // Staff who look at it as this person leave no trace: nothing is fetched, and nothing counts as read.
  if (!account.staff) await mirrorCaseReplies(site.tenantId, account.id);
  const about = submissionId ? `m."submissionId" = $3` : `m."submissionId" is null and $3::text is null`;
  const rows = await query<MessageRow>(`select * from (select ${COLS} from "PortalMessage" m where m."tenantId" = $1 and m."portalId" = $4 and m."accountId" = $2 and ${about} order by m."createdAt" desc limit 300) m order by m."createdAt"`, [site.tenantId, account.id, submissionId, site.portalId]);
  if (!account.staff) await execute(`update "PortalMessage" m set "readAt" = now() where m."tenantId" = $1 and m."accountId" = $2 and m."portalId" = $4 and ${about} and m."from" = 'STAFF' and m."readAt" is null`, [site.tenantId, account.id, submissionId, site.portalId]);
  return { messages: rows.map((row) => shown(row, site.document.site.title)) };
}

const askInput = z.object({ body: z.string().trim().min(1, "Write your question").max(5000), submissionId: z.string().max(64).nullish(), requestKey: z.string().uuid() });
export async function askQuestion(site: SiteContext, account: AccountRow, raw: unknown): Promise<{ message: SiteMessage }> {
  if (!questionsOpen(site)) throw new PortalError("Questions can't be asked here.", 403);
  const checked = askInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { requestKey, submissionId } = checked.data, body = checked.data.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const submission = submissionId ? await ownSubmission(site, account, submissionId) : null;
  const limit = await checkRateLimit({ key: `portal-question:${account.id}`, limit: 20, windowSeconds: 3600 });
  if (!limit.allowed) throw new PortalError("You sent many messages in a short time. Please wait a little.", 429);
  const id = randomUUID();
  const made = await execute(`insert into "PortalMessage" (id, "tenantId", "portalId", "accountId", "submissionId", "from", "authorId", "authorName", body, "requestKey") values ($1, $2, $3, $4, $5, 'PERSON', $4, $6, $7, $8) on conflict ("accountId", "requestKey") where "requestKey" is not null do nothing`,
    [id, site.tenantId, site.portalId, account.id, submission?.id ?? null, account.name, body, requestKey]);
  const row = (await queryOne<MessageRow>(`select ${COLS} from "PortalMessage" m where m."tenantId" = $1 and m."accountId" = $2 and m."requestKey" = $3`, [site.tenantId, account.id, requestKey]))!;
  if (made && !site.isTest) await passOn(site, account, submission?.id ?? null, id, body).catch(() => undefined);
  return { message: shown(row, site.document.site.title) };
}

/** Into the CRM: a case, or a word to the owner. The question itself is saved already whatever happens here. */
async function passOn(site: SiteContext, account: AccountRow, submissionId: string | null, messageId: string, body: string) {
  const submission = submissionId ? await submissionById(site.tenantId, submissionId) : null, words = packOf(site.portal.packKey).words.one, about = submission ? ` about ${words} no. ${submission.number}` : "";
  const lead = submission?.leadId ? await currentLead(site.tenantId, submission.leadId) : await ensureLead(account, { ...site.portal, settings: site.settings, timeZone: site.timeZone }).then((made) => (made ? { id: made.leadId, ownerId: made.ownerId } : null)).catch(() => null);
  const actor = await standIn(site.tenantId, site.portal, [lead?.ownerId]);
  if (site.settings.questions.mode === "CASE" && (await isModuleEnabledForTenant(site.tenantId, "SERVICE_DESK"))) {
    // The case that is still open for this conversation, else a new one.
    const open = await queryOne<{ caseId: string }>(`select m."caseId" from "PortalMessage" m join "Case" c on c."tenantId" = m."tenantId" and c.id = m."caseId" and c."closedAt" is null and c."resolvedAt" is null and c."mergedIntoId" is null where m."tenantId" = $1 and m."accountId" = $2 and m."submissionId" is not distinct from $3 order by m."createdAt" desc limit 1`, [site.tenantId, account.id, submissionId]);
    if (open) {
      const comment = await addCommentToCase(actor as never, open.caseId, { body, isInternal: false });
      if (comment) { await execute(`update "PortalMessage" set "caseId" = $3, "caseMessageId" = $4 where "tenantId" = $1 and id = $2`, [site.tenantId, messageId, open.caseId, comment.id]); return; }
    }
    const made = await createCaseForTenant(actor as never, {
      subject: `Question${about} from ${account.name || account.email || "a portal visitor"}`.slice(0, 200), description: body, typeId: site.settings.questions.categoryId ?? undefined, requesterName: account.name || null, requesterEmail: account.email, requesterPhone: account.phone, relatedLeadId: lead?.id ?? null, relatedOpportunityId: submission?.opportunityId ?? null,
    } as never);
    await execute(`update "PortalMessage" set "caseId" = $3 where "tenantId" = $1 and id = $2`, [site.tenantId, messageId, (made as { id: string }).id]);
    if (submission) await execute(`update "PortalSubmission" set "caseId" = $3 where "tenantId" = $1 and id = $2`, [site.tenantId, submission.id, (made as { id: string }).id]);
    return;
  }
  if (lead) await noteOnLead(actor, lead.id, submission?.opportunityId ?? null, `Asked${about} on the portal "${site.portal.name}": ${body.slice(0, 1000)}`);
  const title = `Question${about} on "${site.portal.name}"`, message = `${body.slice(0, 200)}${body.length > 200 ? "…" : ""}`;
  if (submission) await tellStaff(site, submission.id, title, message); else await tellAdmins(site.tenantId, title, message, { portalId: site.portalId, accountId: account.id, ...(lead ? { leadId: lead.id } : {}) });
}

/** Staff answer from the portal's own screen. With a case behind it, the answer is also its public comment. */
export async function answerQuestion(user: { id: string; tenantId: string; name?: string | null; email?: string | null }, to: { portalId: string; accountId: string; submissionId: string | null }, body: string, requestKey: string | null) {
  const { tenantId } = user, last = await queryOne<{ caseId: string | null }>(`select "caseId" from "PortalMessage" where "tenantId" = $1 and "accountId" = $2 and "submissionId" is not distinct from $3 and "caseId" is not null order by "createdAt" desc limit 1`, [tenantId, to.accountId, to.submissionId]);
  const id = randomUUID();
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await execute(`insert into "PortalMessage" (id, "tenantId", "portalId", "accountId", "submissionId", "caseId", "from", "authorId", "authorName", body, "requestKey") values ($1, $2, $3, $4, $5, $6, 'STAFF', $7, $8, $9, $10) on conflict ("accountId", "requestKey") where "requestKey" is not null do nothing`, [id, tenantId, to.portalId, to.accountId, to.submissionId, last?.caseId ?? null, user.id, user.name || user.email || "", body, requestKey], tx);
    await execute(`update "PortalMessage" set "readAt" = now() where "tenantId" = $1 and "accountId" = $2 and "submissionId" is not distinct from $3 and "from" = 'PERSON' and "readAt" is null`, [tenantId, to.accountId, to.submissionId], tx);
  });
  if (last?.caseId) {
    const comment = await addCommentToCase(user as never, last.caseId, { body, isInternal: false }).catch(() => null);
    if (comment) await execute(`update "PortalMessage" set "caseMessageId" = $3 where "tenantId" = $1 and id = $2 and "caseMessageId" is null`, [tenantId, id, comment.id]).catch(() => undefined);
  }
  await tellOfAnswer(tenantId, id);
}

async function tellOfAnswer(tenantId: string, messageId: string) {
  const row = await queryOne<{ portalId: string; accountId: string; submissionId: string | null }>(`select "portalId", "accountId", "submissionId" from "PortalMessage" where "tenantId" = $1 and id = $2`, [tenantId, messageId]);
  const account = row ? await accountById(tenantId, row.accountId) : null, site = row && account ? await siteForPortal(tenantId, row.portalId, account.isTest) : null;
  if (!row || !account || !site) return;
  // The answer itself stays behind the sign-in; the email only says that there is one.
  await tellPerson(site, account, { subject: "We answered your question", lines: ["There is a new answer for you. Read it here:"], link: accountPageLink(site, row.submissionId), key: `answer.${messageId}`, news: "ANSWER", detail: "a new answer", submission: row.submissionId ? await submissionById(tenantId, row.submissionId) : null });
}

/** Public comments staff made on the case itself since. One account's when it is looking, everybody's from the worker. */
export async function mirrorCaseReplies(tenantId: string, accountId: string | null = null): Promise<number> {
  const rows = await query<{ caseId: string; accountId: string; submissionId: string | null; portalId: string; commentId: string; body: string; authorId: string | null; authorName: string | null; createdAt: Date }>(
    `select distinct on (cc.id) m."caseId", m."accountId", m."submissionId", m."portalId", cc.id as "commentId", cc.body, cc."authorId", u.name as "authorName", cc."createdAt"
       from "PortalMessage" m join "CaseComment" cc on cc."tenantId" = m."tenantId" and cc."caseId" = m."caseId" and not cc."isInternal" and cc."authorId" is not null left join "User" u on u.id = cc."authorId" and u."tenantId" = cc."tenantId"
      where m."tenantId" = $1 and m."from" = 'PERSON' and m."caseId" is not null and ($2::text is null or m."accountId" = $2) and cc."createdAt" >= m."createdAt" - interval '1 second' and cc."createdAt" > now() - interval '30 days'
        and not exists (select 1 from "PortalMessage" x where x."tenantId" = $1 and x."caseMessageId" = cc.id) order by cc.id, m."createdAt" desc limit 200`, [tenantId, accountId]);
  let added = 0;
  for (const row of rows) {
    const id = randomUUID();
    const made = await execute(`insert into "PortalMessage" (id, "tenantId", "portalId", "accountId", "submissionId", "caseId", "caseMessageId", "from", "authorId", "authorName", body, "createdAt") values ($1, $2, $3, $4, $5, $6, $7, 'STAFF', $8, $9, $10, $11) on conflict do nothing`,
      [id, tenantId, row.portalId, row.accountId, row.submissionId, row.caseId, row.commentId, row.authorId, row.authorName, row.body.slice(0, 8000), row.createdAt]);
    if (made) { added += 1; await tellOfAnswer(tenantId, id).catch(() => undefined); }
  }
  return added;
}
export async function mirrorAllCaseReplies(): Promise<number> {
  const tenants = await queryAsSystem<{ tenantId: string }>(`select distinct "tenantId" from "PortalMessage" where "caseId" is not null and "createdAt" > now() - interval '30 days'`, []);
  let added = 0;
  for (const { tenantId } of tenants) added += await runInWorkspace(tenantId, () => mirrorCaseReplies(tenantId)).catch(() => 0);
  return added;
}
export { portalInfo };
