import { wordsForStage } from "@/lib/portals/settings";
import { execute, query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { formatMoney } from "@/lib/portals/payments";
import { packOf } from "@/lib/portals/packs";
import { readPortalSettings } from "@/lib/portals/settings";
import { getTenantTimeZone, timeZoneFromFeatureFlags } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { dropDeletedAssets } from "./assets";
import { startPortalAutomations } from "./automation-events";
import { checkDueDomains } from "./domains";
import { dropRemovedFiles, scanWaiting } from "./files";
import { accountPageLink, tellPerson } from "./mail";
import { interviewRound } from "./interviews";
import { mirrorAllCaseReplies } from "./messages";
import { packServer } from "./packs";
import { statusOf } from "./page";
import { onPaymentChanged, type PaymentChange } from "./payments";
import { noteOnLead, standIn } from "./people";
import { siteForPortal } from "./site";
import { recordReview } from "./staff";
import { addEvent, count, submissionById, SYSTEM_ACTOR, type SubmissionRow } from "./submission-row";
import { sendWaiting, tellStaff } from "./submissions";
import { accountById, chargesAtStage, ensureLead, newsId, portalInfo, syncSubmission, tellAdmins } from "./sync";

// The portal's round of every minute: it notices what changed in the CRM and tells the person, tries again what didn't
// go through, asks the scanner, and clears what is over. The gateways have a round of their own (payments/sweep.ts),
// so that one that doesn't answer holds up nothing here. Each part stands alone: one that fails is
// written down and the others still run.

const each = async <T extends { id: string; tenantId: string }>(rows: T[], work: (row: T) => Promise<unknown>) => {
  let done = 0;
  for (const row of rows) await runInWorkspace(row.tenantId, async () => { await work(row); done += 1; }).catch((error) => logEvent("warn", "portal_round_item", { tenantId: row.tenantId, id: row.id, error: error instanceof Error ? error.message.slice(0, 160) : "" }));
  return done;
};

/** The application or opportunity moved: the person sees it, and hears of it when the portal says so. */
export async function noticeStages(limit = 200): Promise<number> {
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(
    `select s.id, s."tenantId" from "PortalSubmission" s left join "Application" a on a."tenantId" = s."tenantId" and a.id = s."applicationId" left join "Opportunity" o on o."tenantId" = s."tenantId" and o.id = s."opportunityId"
      where not s."isTest" and s.status not in ('WITHDRAWN', 'CLOSED') and coalesce(a."stageId", o."stageId") is not null and s."stageId" is distinct from coalesce(a."stageId", o."stageId") order by s."updatedAt" limit $1`, [limit]);
  return each(rows, async ({ id, tenantId }) => {
    const row = await submissionById(tenantId, id), stage = row ? (await packServer(row.packKey).stages(tenantId, [row])).get(id) : null;
    if (!row || !stage || stage.id === row.stageId) return;
    // The fees of the stage first: they can be added twice without harm, and a failure here comes round again.
    await chargesAtStage(row, stage.id);
    if (!(await execute(`update "PortalSubmission" set "stageId" = $3 where "tenantId" = $1 and id = $2 and "stageId" is not distinct from $4`, [tenantId, id, stage.id, row.stageId])) || !row.stageId) return;
    const portal = await portalInfo(tenantId, row.portalId);
    if (!portal) return;
    // Complete but waiting for the payment: for the person it isn't sent in yet, so a stage isn't news.
    const isUnsent = row.status === "IN_PROGRESS" || row.status === "WAITING_PAYMENT", isHidden = !!wordsForStage(portal.settings, stage)?.hidden, status = statusOf(portal, { status: "SUBMITTED" }, stage);
    await addEvent(undefined, row, "STAGE", SYSTEM_ACTOR, !isHidden && !isUnsent, { stageId: stage.id, name: stage.name });
    if (isHidden || isUnsent) return;
    const [site, account] = await Promise.all([siteForPortal(tenantId, row.portalId, false), accountById(tenantId, row.accountId)]);
    if (site && account) await tellPerson(site, account, { subject: `Your ${packOf(row.packKey).words.one} no. ${row.number}: ${status.label}`, lines: [`It stands here now: ${status.label}`, ...(status.text ? [status.text] : []), "You can see it on this page:"], link: accountPageLink(site, id), key: `stage.${id}.${stage.id}.${Date.now()}`, news: "STATUS", detail: status.label, submission: row });
  });
}
/** A document that was looked at on the application itself. */
export async function noticeReviews(): Promise<number> {
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(
    `select distinct f."submissionId" as id, f."tenantId" from "PortalFile" f join "ApplicationDocument" d on d."tenantId" = f."tenantId" and d.id = f."applicationDocumentId"
      where f."deletedAt" is null and f."submissionId" is not null and d."updatedAt" > now() - interval '3 days' and f."reviewStatus" <> case d."verificationStatus" when 'VERIFIED' then 'ACCEPTED' when 'REJECTED' then 'REFUSED' else 'NEW' end limit 200`, []);
  return each(rows, async ({ id, tenantId }) => {
    const row = await submissionById(tenantId, id);
    for (const review of (row && await packServer(row.packKey).reviews?.(tenantId, [id])) || []) {
      const file = await queryOne<{ id: string; fileName: string }>(`select id, "fileName" from "PortalFile" where "tenantId" = $1 and id = $2`, [tenantId, review.fileId]);
      if (file) await recordReview(row!, file, review.status, review.reason, SYSTEM_ACTOR as { kind: "SYSTEM" });
    }
  });
}
const retrySyncs = async () => each(await queryAsSystem<{ id: string; tenantId: string }>(`select id, "tenantId" from "PortalSubmission" where "syncStatus" = 'PENDING' and "nextSyncAt" <= now() and not "isTest" order by "nextSyncAt" limit 100`, []), (row) => syncSubmission(row.tenantId, row.id));
/** Somebody signed up, but their lead couldn't be made at that moment. */
const missingLeads = async () => each(await queryAsSystem<{ id: string; tenantId: string }>(`select a.id, a."tenantId" from "PortalAccount" a join "Portal" p on p."tenantId" = a."tenantId" and p.id = a."portalId" and p.status <> 'ARCHIVED' where a."leadId" is null and not a."isTest" and a.kind = 'PERSON' and a.status = 'ACTIVE' and (a."emailVerifiedAt" is not null or a."phoneVerifiedAt" is not null) and a."createdAt" < now() - interval '1 minute' and a."createdAt" > now() - interval '7 days' order by a."createdAt" limit 50`, []), async ({ id, tenantId }) => {
  const account = await accountById(tenantId, id), portal = account ? await portalInfo(tenantId, account.portalId) : null;
  if (account && portal) await ensureLead(account, portal);
});

const hourIn = (timeZone: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
/** Started and not sent in, or complete and not paid: by day only (9 to 20 by the workspace's clock), once per chosen day, and never for what was left long before. */
export async function remind(force = false): Promise<number> {
  const portals = await queryAsSystem<{ id: string; tenantId: string; settings: unknown; general: unknown }>(`select p.id, p."tenantId", p.settings, (select c."featureFlags"->'generalSettings' from "TenantConfig" c where c."tenantId" = p."tenantId" limit 1) as general from "Portal" p join "Tenant" t on t.id = p."tenantId" and t.status = 'ACTIVE' where p.status = 'ACTIVE' and p."liveVersionId" is not null`, []);
  const isDay = (general: unknown) => { const hour = hourIn(timeZoneFromFeatureFlags({ generalSettings: general })); return hour >= 9 && hour < 20; };
  let sent = 0;
  await each(force ? portals : portals.filter((portal) => isDay(portal.general)), async (portal) => {
    const days = [...readPortalSettings(portal.settings).messages.reminderDays].sort((a, b) => b - a);
    for (const [at, day] of days.entries()) {
      const until = at === 0 ? day + 3 : days[at - 1];
      const rows = await query<{ id: string }>(`select s.id from "PortalSubmission" s where s."tenantId" = $1 and s."portalId" = $2 and not s."isTest" and s.status in ('IN_PROGRESS', 'WAITING_PAYMENT') and s."updatedAt" <= now() - make_interval(days => $3) and s."updatedAt" > now() - make_interval(days => $4)
        and not exists (select 1 from "PortalSubmissionEvent" e where e."tenantId" = $1 and e."submissionId" = s.id and e.kind = 'REMINDER' and e.details->>'day' = $3::text and e."createdAt" > s."updatedAt") limit 100`, [portal.tenantId, portal.id, day, until]);
      if (!rows.length) continue;
      const site = await siteForPortal(portal.tenantId, portal.id, false);
      if (!site) return;
      for (const { id } of rows) {
        const row = await submissionById(portal.tenantId, id), account = row ? await accountById(portal.tenantId, row.accountId) : null;
        if (!row || !account || account.status !== "ACTIVE") continue;
        await addEvent(undefined, row, "REMINDER", SYSTEM_ACTOR, false, { day });
        const words = packOf(row.packKey).words.one, waits = row.status === "WAITING_PAYMENT", about = `${words} no. ${row.number}${row.title ? ` (${row.title})` : ""}`;
        if (await tellPerson(site, account, waits ? { subject: `Your ${words} waits for your payment`, lines: [`Your ${about} is complete. It is sent in by itself as soon as your payment has arrived.`, "You can pay here:"], link: accountPageLink(site, id), key: `reminder.${id}.${day}.${new Date(row.updatedAt).getTime()}`, news: "REMINDER", detail: "waits for your payment", submission: row } : { subject: `Your ${words} isn't sent in yet`, lines: [`You started ${about}. What you filled in is saved.`, "Go on here:"], link: accountPageLink(site, id), key: `reminder.${id}.${day}.${new Date(row.updatedAt).getTime()}`, news: "REMINDER", detail: "not sent in yet", submission: row })) sent += 1;
      }
    }
  });
  return sent;
}

let clearedAt = 0;
/** What is over goes away: used codes, ended sign-ins, removed files. Every half hour. */
export async function clear(force = false): Promise<number> {
  if (!force && Date.now() - clearedAt < 30 * 60_000) return 0;
  clearedAt = Date.now();
  await queryAsSystem(`delete from "PortalCode" where "expiresAt" < now() - interval '1 day'`, []);
  await queryAsSystem(`delete from "PortalSession" where "expiresAt" < now() - interval '7 days' or "revokedAt" < now() - interval '7 days'`, []);
  await queryAsSystem(`delete from "PortalInvitation" where "expiresAt" < now() - interval '180 days'`, []);
  await queryAsSystem(`delete from "PortalAccess" where greatest("expiresAt", "sessionExpiresAt") < now() - interval '7 days'`, []);
  let gone = await dropRemovedFiles();
  for (const { tenantId } of await queryAsSystem<{ tenantId: string }>(`select distinct "tenantId" from "PortalAsset" where "deletedAt" < now() - interval '7 days'`, [])) gone += await runInWorkspace(tenantId, () => dropDeletedAssets(tenantId)).catch(() => 0);
  return gone;
}

// ---- Payments --------------------------------------------------------------------------------------------------
/**
 * Money that moved: on the person's page, on the lead, and in words to the person. The mark that it was told comes last,
 * so what fails half way is told again; every part has the change's own key and arrives once all the same.
 */
async function paymentChanged(change: PaymentChange): Promise<void> {
  const { tenantId, submissionId, key } = change, amount = change.amountMinor === null ? "" : formatMoney(change.amountMinor, change.currency ?? "INR");
  if (await wasTold(change)) return;
  const row = submissionId ? await submissionById(tenantId, submissionId) : null;
  if (change.event === "REVIEW" || change.event === "REFUND_ASKED" || change.event === "NOT_CONFIGURED") {
    const title = change.event === "REVIEW" ? "A payment needs a look" : change.event === "REFUND_ASKED" ? "A refund waits for approval" : "Online payment isn't set up";
    if (!change.isTest) await tellAdmins(tenantId, title, [change.name, amount, change.text].filter(Boolean).join(": "), { submissionId, paymentId: change.paymentId, refundId: change.refundId }, key);
    return void await markTold(change);
  }
  if (!row) return;
  const [site, account] = await Promise.all([siteForPortal(tenantId, row.portalId, row.isTest), accountById(tenantId, row.accountId)]);
  const say = async (news: "PAID" | "REFUNDED" | "FEE_DUE", subject: string, lines: string[]) => { if (site && account) await tellPerson(site, account, { subject, lines, link: accountPageLink(site, row.id), key: `pay.${key}`, kind: "PORTAL_RECEIPT", news, detail: `${amount}, ${change.name}`, submission: row }); };
  if (change.event === "PAID" || change.event === "PARTLY_PAID") {
    await say("PAID", `We received ${amount}`, [`Your payment of ${amount} for "${change.name}" has arrived. Thank you.`, "You find the receipt on this page:"]);
    if (!row.isTest) { await onLead(row, `Paid ${amount} for "${change.name}".`, key); await tellStaff({ tenantId }, row.id, `Payment received: ${amount}`, `${change.name}, no. ${row.number}`, key); }
  } else if (change.event === "REFUNDED") { await say("REFUNDED", `We returned ${amount}`, [`${amount} for "${change.name}" is on its way back to you. Banks take up to seven working days.`, "You can see it on this page:"]); if (!row.isTest) await onLead(row, `Returned ${amount} for "${change.name}".`, key); }
  else if (change.event === "LATE") await say("FEE_DUE", "A fee is past its day", [`"${change.name}" (${amount}) was due${change.dueOn ? ` on ${change.dueOn.split("-").reverse().join("-")}` : ""} and is still open.`, "You can pay it here:"]);
  else if (change.event === "CHARGED" && row.status !== "IN_PROGRESS") await say("FEE_DUE", "There is a new fee to pay", [`"${change.name}": ${amount}${change.dueOn ? `, to pay by ${change.dueOn.split("-").reverse().join("-")}` : ""}.`, "You can pay it here:"]);
  if (await markTold(change) && SHOWN[change.event] === "PAID") await count({ tenantId, portalId: row.portalId, isTest: row.isTest, timeZone: site?.timeZone ?? await getTenantTimeZone(tenantId) }, "PAID", change.feeId ?? "");
}
async function onLead(row: SubmissionRow, words: string, key: string) {
  const portal = row.leadId ? await portalInfo(row.tenantId, row.portalId) : null;
  if (portal && row.leadId) await noteOnLead(await standIn(row.tenantId, portal, [portal.settings.lead.ownerId]), row.leadId, row.opportunityId, words, newsId(key, row.id).deliveryId);
}
const SHOWN: Partial<Record<PaymentChange["event"], "PAID" | "REFUNDED">> = { PAID: "PAID", PARTLY_PAID: "PAID", REFUNDED: "REFUNDED" };
// The mark is the entry on the timeline, or a hidden one.
const MARK = `'pay-' || md5($1 || ':' || $2)`;
const wasTold = async ({ tenantId, submissionId, key }: PaymentChange) => !!submissionId && !!(await queryOne(`select id from "PortalSubmissionEvent" where "tenantId" = $1 and id = ${MARK}`, [tenantId, key]));
async function markTold(change: PaymentChange): Promise<boolean> {
  if (!change.submissionId) return true;
  const kind = SHOWN[change.event] ?? "PAYMENT", details = { key: change.key, event: change.event, name: change.name, ...(change.amountMinor === null ? {} : { amount: formatMoney(change.amountMinor, change.currency ?? "INR") }) };
  return !!(await execute(`insert into "PortalSubmissionEvent" (id, "tenantId", "submissionId", kind, "isShown", "actorKind", details) values (${MARK}, $1, $3, $4, $5, 'SYSTEM', $6::jsonb) on conflict do nothing`, [change.tenantId, change.key, change.submissionId, kind, !!SHOWN[change.event], JSON.stringify(details)]));
}
if (!onPaymentChanged.includes(paymentChanged)) onPaymentChanged.push(paymentChanged);

export async function sweepPortals() {
  const parts: Record<string, () => Promise<unknown>> = { paid: () => sendWaiting(), records: retrySyncs, leads: missingLeads, files: () => scanWaiting(), reviews: noticeReviews, stages: () => noticeStages(), answers: mirrorAllCaseReplies, reminders: () => remind(), interviews: interviewRound, addresses: () => checkDueDomains(), cleared: () => clear(), automations: () => startPortalAutomations() };
  const result: Record<string, unknown> = {}, failed: string[] = [];
  for (const [name, work] of Object.entries(parts)) {
    try { result[name] = await work(); } catch (error) { failed.push(name); logEvent("error", "portal_round_part", { part: name, error: error instanceof Error ? error.message.slice(0, 200) : "" }); }
  }
  if (failed.length === Object.keys(parts).length) throw new Error("PORTAL_ROUND_FAILED");
  return { ...result, ...(failed.length ? { failed } : {}) };
}
