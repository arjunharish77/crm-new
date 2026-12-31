import { execute, query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { contactFlagsOf } from "@/lib/contact-flags";
import { MAX_TRIES, pauseAfter, resultKey, tooOld } from "@/lib/capture/results";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import { connectionFails, connectionWorks, readConnection, type Connection } from "@/lib/server/capture/connections";
import { googleAnswer, googlePerson, googleToken, sendToGoogle } from "@/lib/server/capture/results-google";
import { metaPerson, sendToMeta, type Outcome, type Ready, type Who } from "@/lib/server/capture/results-meta";
import { noticeForPlan, PLAN_LIVES, planRow, type PlanRow } from "@/lib/server/capture/results-notice";
import { externalReference } from "@/lib/server/capture/sources";
import { workspaceCurrency } from "@/lib/server/capture/spend";
import { errorDetail, logEvent } from "@/lib/server/logger";

// The worker's minute for the results of the ads: finds what the save itself missed, sends what is due, and asks Google
// what became of it. Who may not be told about is looked up right before sending, from the lead as it is then.

const BATCH = 50, LEASE = "5 minutes", ANONYMOUS = "[Retained data purged]";
type Due = { id: string; leadId: string; resultKey: string; eventName: string; happenedAt: Date; value: string | null; attempts: number };

// ---- Who is left out --------------------------------------------------------------------------------------------

export type LeadFacts = {
  id: string; email: string | null; phone: string | null; deletedAt: Date | null; mergedIntoId: string | null; isDemoData: boolean; anonymous: boolean; phoneUnsure: boolean;
  /** Do not email, call, SMS or WhatsApp: on this lead, or on another one with the same email or phone. */
  flagged: boolean; suppressed: boolean; withdrew: boolean; erased: boolean; test: boolean;
  leadNumber: string | null; clickId: string | null; clickedAt: Date | null; facebookClick: string | null; facebookClickAt: Date | null;
};
/** Why nothing is said about this lead, or null. In doubt nothing is. */
export function leftOut(lead: LeadFacts | undefined): string | null {
  if (!lead || lead.deletedAt) return "The lead was deleted.";
  if (lead.erased || lead.anonymous) return "Their data was deleted, or they asked for it.";
  if (lead.mergedIntoId) return "The lead was merged into another one.";
  if (lead.isDemoData || lead.test) return "It is a test lead.";
  if (lead.flagged || lead.suppressed) return "Marked as do not contact, or on a list of people who don't want to be contacted.";
  if (lead.withdrew) return "They withdrew their consent.";
  return null;
}
/** What Meta or Google gets to know them by: as little as possible. */
export function whoFor(kind: Connection["kind"], own: boolean, lead: LeadFacts): Who | null {
  if (own && kind === "META" && lead.leadNumber && metaPerson({ kind: "NUMBER", number: lead.leadNumber })) return { kind: "NUMBER", number: lead.leadNumber };
  const click = kind === "META" ? lead.facebookClick : lead.clickId, at = kind === "META" ? lead.facebookClickAt : lead.clickedAt;
  if (click && at && /^[A-Za-z0-9_.-]{10,500}$/.test(click)) return { kind: "CLICK", clickId: click, clickedAt: new Date(at) };
  const person: Who = { kind: "PERSON", email: lead.email, phone: lead.phoneUnsure ? null : lead.phone };
  return (kind === "META" ? metaPerson(person) : googlePerson(person)) ? person : null;
}

async function factsOf(tenantId: string, plan: PlanRow, leadIds: string[]): Promise<Map<string, LeadFacts>> {
  const rows = await query<Record<string, any>>(
    `select l.id, l.email, l.phone, l."deletedAt", l."mergedIntoId", coalesce(l."isDemoData", false) as "isDemoData", l.name = $4 as anonymous, l."phoneReviewReason" is not null as "phoneUnsure",
            l."doNotEmail", l."doNotCall", l."doNotSms", l."doNotWhatsapp",
            exists (select 1 from "Lead" x where x."tenantId" = $1 and lower(btrim(x.email)) = lower(btrim(l.email)) and btrim(l.email) <> '' and (x."doNotEmail" or x."doNotCall" or x."doNotSms" or x."doNotWhatsapp")) as "emailFlagged",
            length(regexp_replace(l.phone, '[^0-9]', '', 'g')) >= 6 and exists (select 1 from "Lead" x where x."tenantId" = $1 and regexp_replace(x.phone, '[^0-9]', '', 'g') = regexp_replace(l.phone, '[^0-9]', '', 'g') and (x."doNotEmail" or x."doNotCall" or x."doNotSms" or x."doNotWhatsapp")) as "phoneFlagged",
            exists (select 1 from "CommunicationSuppression" s where s."tenantId" = $1 and (s."expiresAt" is null or s."expiresAt" > now())
                     and (lower(btrim(s.address)) = lower(btrim(l.email)) or (s.channel <> 'EMAIL' and length(regexp_replace(l.phone, '[^0-9]', '', 'g')) >= 6 and regexp_replace(s.address, '[^0-9]', '', 'g') = regexp_replace(l.phone, '[^0-9]', '', 'g')))) as listed,
            exists (select 1 from "CommunicationConsent" c where c."tenantId" = $1 and c.status = 'OPTED_OUT' and ((upper(c."entityType") = 'LEAD' and c."entityId" = l.id) or (upper(c."entityType") = 'OPPORTUNITY' and c."entityId" in (select o.id from "Opportunity" o where o."tenantId" = $1 and o."leadId" = l.id))))
              or exists (select 1 from "MarketingPreference" m where m."tenantId" = $1 and not m."isOptedIn" and ((upper(m."recordType") = 'LEAD' and m."recordId" = l.id) or (upper(m."recordType") = 'OPPORTUNITY' and m."recordId" in (select o.id from "Opportunity" o where o."tenantId" = $1 and o."leadId" = l.id)))) as withdrew,
            exists (select 1 from "PrivacyRequest" p where p."tenantId" = $1 and p."requestType" = 'DELETE' and p."entityType" = 'LEAD' and p."entityId" = l.id)
              or exists (select 1 from "PortalAccount" a where a."tenantId" = $1 and a."leadId" = l.id and a.status = 'ERASED') as erased,
            exists (select 1 from "PortalAccount" a where a."tenantId" = $1 and a."leadId" = l.id and a."isTest") as test,
            event."externalId", event.click, event."createdAt" as "eventAt", google.click as "googleClick", google.at as "googleAt", facebook.click as "facebookClick", facebook.at as "facebookAt"
       from "Lead" l
       left join lateral (select e."externalId", e.campaign->>'clickId' as click, e."createdAt" from "CaptureEvent" e where e."tenantId" = $1 and e."leadId" = l.id and e."sourceId" = $3 and e.status = 'DONE' order by e."createdAt" desc limit 1) event on true
       left join lateral (select a.source->'campaign'->>'gclid' as click, a."createdAt" as at from "PortalAccount" a where $3::text is null and a."tenantId" = $1 and a."leadId" = l.id and a.source->'campaign'->>'gclid' <> '' order by a."createdAt" desc limit 1) google on true
       left join lateral (select a.source->'campaign'->>'fbclid' as click, a."createdAt" as at from "PortalAccount" a where $3::text is null and a."tenantId" = $1 and a."leadId" = l.id and a.source->'campaign'->>'fbclid' <> '' order by a."createdAt" desc limit 1) facebook on true
      where l."tenantId" = $1 and l.id = any($2::text[])`, [tenantId, leadIds, plan.sourceId, ANONYMOUS]);
  const hashes = new Map(rows.flatMap((row) => { const known = row.email ? normalizeRecipientForHash(row.email)?.hash : null; return known ? [[row.id as string, known] as const] : []; }));
  // Bounced, complained, unsubscribed: kept by address, as the emails do it (contact-flags.ts addressIsSuppressed).
  const blocked = hashes.size ? new Set((await query<{ hash: string }>(
    `select "addressHash" as hash from "CommunicationSuppressionEntry" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = any($2::text[]) and "revokedAt" is null and ("expiresAt" is null or "expiresAt" > now())
     union select r."addressHash" from "CommunicationConsentState" s join "CommunicationRecipient" r on r."tenantId" = s."tenantId" and s."subjectKey" = 'r:' || r.id where r."tenantId" = $1 and r.channel = 'EMAIL' and r."addressHash" = any($2::text[]) and s.channel = 'EMAIL' and s.status = 'OPTED_OUT'`,
    [tenantId, [...new Set(hashes.values())]])).map((row) => row.hash)) : new Set<string>();
  return new Map(rows.map((row) => [row.id as string, {
    id: row.id, email: row.email, phone: row.phone, deletedAt: row.deletedAt, mergedIntoId: row.mergedIntoId, isDemoData: row.isDemoData, anonymous: row.anonymous === true, phoneUnsure: row.phoneUnsure,
    flagged: Object.values(contactFlagsOf(row)).some(Boolean) || row.emailFlagged === true || row.phoneFlagged === true, suppressed: row.listed === true || blocked.has(hashes.get(row.id) ?? ""), withdrew: row.withdrew, erased: row.erased, test: row.test,
    leadNumber: externalReference(row.externalId ?? null), clickId: row.click || row.googleClick || null, clickedAt: row.click ? row.eventAt : row.googleAt, facebookClick: row.facebookClick || null, facebookClickAt: row.facebookAt ?? null,
  }]));
}

// ---- Sending ----------------------------------------------------------------------------------------------------

const DUE = `r.status = 'WAITING' and r."nextAttemptAt" <= now() and (r."leaseUntil" is null or r."leaseUntil" < now())`;
// The plan of the oldest one that waits, and what else waits there. Two workers never get the same row.
const CLAIM =
  `with plan as (select r."planId" as id from "AdResult" r join "AdResultPlan" p on p.id = r."planId" join "Tenant" t on t.id = r."tenantId" and t.status = 'ACTIVE' join "CaptureConnection" c on c.id = p."connectionId" and c."isActive"
                  where ${DUE} and ${PLAN_LIVES} and not (r."planId" = any($1::text[])) order by r."nextAttemptAt" limit 1),
   due as materialized (select r.id from "AdResult" r where r."planId" = (select id from plan) and ${DUE} order by r."nextAttemptAt", r.id limit ${BATCH} for update of r skip locked)
   update "AdResult" r set attempts = r.attempts + 1, "leaseUntil" = now() + interval '${LEASE}' from due where r.id = due.id
   returning r.id, r."tenantId", r."planId", r."leadId", r."resultKey", r."eventName", r."happenedAt", r.value, r.attempts`;

async function settle(tenantId: string, id: string, attempts: number, outcome: Outcome | { kind: "left"; words: string }) {
  const words = outcome.words.slice(0, 500) || null;
  if (outcome.kind === "sent") await execute(`update "AdResult" set status = 'SENT', reason = null, "sentAt" = now(), "leaseUntil" = null, "nextAttemptAt" = null where "tenantId" = $1 and id = $2`, [tenantId, id]);
  // Not counted: there was no time left to try it.
  else if (outcome.kind === "held") await execute(`update "AdResult" set attempts = greatest(attempts - 1, 0), "leaseUntil" = null where "tenantId" = $1 and id = $2 and status = 'WAITING'`, [tenantId, id]);
  else {
    const status = outcome.kind === "left" ? "LEFT_OUT" : outcome.kind === "refused" ? "REFUSED" : attempts >= MAX_TRIES ? "FAILED" : "WAITING";
    await execute(`update "AdResult" set status = $3, reason = $4, "leaseUntil" = null, "nextAttemptAt" = case when $3 = 'WAITING' then now() + make_interval(secs => $5) end where "tenantId" = $1 and id = $2 and status = 'WAITING'`, [tenantId, id, status, words, pauseAfter(attempts)]);
  }
}

async function sendBatch(tenantId: string, planId: string, rows: Due[], until: number): Promise<{ sent: number; pause: boolean }> {
  const found = await queryOne<Record<string, any>>(`select * from "AdResultPlan" where "tenantId" = $1 and id = $2`, [tenantId, planId]), plan = found && planRow(found);
  const connection = plan ? await readConnection(tenantId, plan.connectionId) : null;
  // Switched off, or the connection removed, since they were picked: they stay as they are, or went with the plan.
  if (!plan || !connection || !plan.isActive || (!plan.sourceId && !plan.consentAt)) { for (const row of rows) await settle(tenantId, row.id, row.attempts, { kind: "held", words: "" }); return { sent: 0, pause: true }; }
  const workspace = await queryOne<{ environment: string | null }>(`select environment from "Tenant" where id = $1`, [tenantId]);
  const facts = await factsOf(tenantId, plan, [...new Set(rows.map((row) => row.leadId))]), ready: Ready[] = [], byId = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows) {
    const lead = facts.get(row.leadId), result = plan.settings.results.find((item) => resultKey(item.when) === row.resultKey);
    const out = workspace?.environment !== "PRODUCTION" ? "This is a test workspace: nothing is sent." : leftOut(lead) ?? (result ? null : "This result was taken out of the list before it was sent.");
    const who = out ? null : whoFor(connection.kind, !!plan.sourceId, lead!);
    if (out || !who) { await settle(tenantId, row.id, row.attempts, { kind: "left", words: out ?? "There is no lead number, click, email or phone that can be sent." }); continue; }
    const old = tooOld(connection.kind, { happenedAt: new Date(row.happenedAt), clickedAt: who.kind === "CLICK" ? who.clickedAt : null });
    if (old) { await settle(tenantId, row.id, row.attempts, { kind: "refused", words: old }); continue; }
    ready.push({ id: row.id, eventName: row.eventName, happenedAt: new Date(row.happenedAt), value: row.value === null ? null : Number(row.value), actionId: result?.action?.id ?? null, who });
  }
  if (!ready.length) return { sent: 0, pause: false };
  const currency = await workspaceCurrency(tenantId), { dataset, account } = plan.settings;
  const sent = connection.kind === "META"
    ? await sendToMeta(connection, dataset?.id ?? "", ready, { currency, until })
    : await sendToGoogle(connection, ready, { accountId: account?.id ?? "", currency, agreed: !!plan.consentAt, until });
  for (const item of ready) await settle(tenantId, item.id, byId.get(item.id)!.attempts, sent.outcomes.get(item.id) ?? { kind: "later", words: "It couldn't be sent." });
  if (sent.requests.length) await keepChecks(plan, (checks) => [...checks, ...sent.requests.map((request) => ({ ...request, at: Date.now(), next: Date.now() + 30 * 60_000 }))].slice(-MAX_CHECKS));

  const all = [...sent.outcomes.values()], keys = all.find((item) => item.kind === "keys"), wrong = all.find((item) => item.kind === "plan"), done = all.filter((item) => item.kind === "sent").length;
  if (keys) await connectionFails(connection, keys.words); else if (done) await connectionWorks(connection);
  await execute(
    `update "AdResultPlan" set "lastSentAt" = case when $3 then now() else "lastSentAt" end, "lastError" = case when $4::text is not null then $4 when $3 then null else "lastError" end, "lastErrorAt" = case when $4::text is not null then now() when $3 then null else "lastErrorAt" end where "tenantId" = $1 and id = $2`,
    [tenantId, plan.id, done > 0, (keys ?? wrong)?.words.slice(0, 500) ?? null]);
  return { sent: done, pause: all.some((item) => ["keys", "plan", "later", "held"].includes(item.kind)) };
}

/** Sends what is due, one plan after another. */
export async function sendDue(until: number): Promise<number> {
  let sent = 0;
  const passed: string[] = [];
  while (Date.now() < until) {
    const rows = await queryAsSystem<Due & { tenantId: string; planId: string }>(CLAIM, [passed]);
    if (!rows.length) break;
    const { tenantId, planId } = rows[0];
    try {
      const done = await runInWorkspace(tenantId, () => sendBatch(tenantId, planId, rows, until));
      sent += done.sent;
      // Something is wrong with the way there: no more of this plan until the next round.
      if (done.pause) passed.push(planId);
    }
    catch (error) {
      passed.push(planId);
      logEvent("error", "ad_results_send_failed", { tenantId, planId, error: errorDetail(error) });
      await runInWorkspace(tenantId, async () => { for (const row of rows) await settle(tenantId, row.id, row.attempts, { kind: "later", words: "Something went wrong here." }); }).catch(() => undefined);
    }
  }
  return sent;
}

// ---- What Google says later -------------------------------------------------------------------------------------

// Google answers a message at once and looks at its results later. Which messages are still open is kept with the plan's
// settings; never shown, and kept when the admin saves (results.ts).
type Check = { id: string; ids: string[]; at: number; next: number };
const MAX_CHECKS = 100, DAY = 24 * 60 * 60_000;
const checksOf = (settings: any): Check[] => (Array.isArray(settings?.checks) ? settings.checks : []);
const keepChecks = (plan: Pick<PlanRow, "id" | "tenantId">, change: (checks: Check[]) => Check[]) => withTransaction({ id: null, tenantId: plan.tenantId } as never, async (tx) => {
  const now = (await tx.query<{ settings: unknown }>(`select settings from "AdResultPlan" where "tenantId" = $1 and id = $2 for update`, [plan.tenantId, plan.id])).rows[0];
  if (now) await tx.query(`update "AdResultPlan" set settings = jsonb_set(settings, '{checks}', $3::jsonb) where "tenantId" = $1 and id = $2`, [plan.tenantId, plan.id, JSON.stringify(change(checksOf(now.settings)))]);
});

export async function askGoogleLater(until: number): Promise<number> {
  const plans = await queryAsSystem<Record<string, any>>(
    `select p.* from "AdResultPlan" p join "Tenant" t on t.id = p."tenantId" and t.status = 'ACTIVE' join "CaptureConnection" c on c.id = p."connectionId" and c."isActive" and c.kind = 'GOOGLE_ADS'
      where exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p.settings->'checks') = 'array' then p.settings->'checks' else '[]'::jsonb end) k where (k->>'next')::numeric <= $1) order by p.id limit 50`, [Date.now()]);
  let refused = 0;
  for (const item of plans) {
    if (Date.now() > until) break;
    await runInWorkspace(item.tenantId, async () => {
      const connection = await readConnection(item.tenantId, item.connectionId);
      if (!connection) return;
      const token = await googleToken(connection), over = new Set<string>(), again = new Map<string, number>();
      for (const check of checksOf(item.settings).filter((one) => one.next <= Date.now())) {
        if (Date.now() > until) break;
        const answer = await googleAnswer(token, check.id).catch(() => null);
        if (!answer) { if (Date.now() - check.at > DAY) over.add(check.id); else again.set(check.id, Date.now() + 60 * 60_000); continue; }
        for (const [at, id] of check.ids.entries()) {
          const verdict = answer.one.get(at) ?? answer.every;
          if (!verdict || verdict.kind === "sent") continue;
          // Too new for Google: once more later. The rest can't get better by itself.
          const row = await queryOne<{ id: string }>(
            verdict.kind === "later" ? `update "AdResult" set status = case when attempts >= ${MAX_TRIES} then 'FAILED' else 'WAITING' end, "sentAt" = null, reason = $3, "nextAttemptAt" = case when attempts >= ${MAX_TRIES} then null else now() + interval '6 hours' end where "tenantId" = $1 and id = $2 and status = 'SENT' returning id`
              : `update "AdResult" set status = 'REFUSED', "sentAt" = null, reason = $3 where "tenantId" = $1 and id = $2 and status = 'SENT' returning id`, [item.tenantId, id, verdict.words]);
          if (row) refused += 1;
          if (verdict.kind === "plan") await execute(`update "AdResultPlan" set "lastError" = $3, "lastErrorAt" = now() where "tenantId" = $1 and id = $2`, [item.tenantId, item.id, verdict.words]);
        }
        over.add(check.id);
      }
      await keepChecks(planRow(item), (checks) => checks.filter((one) => !over.has(one.id)).map((one) => (again.has(one.id) ? { ...one, next: again.get(one.id)! } : one)));
    }).catch((error) => logEvent("warn", "ad_results_answer_failed", { tenantId: item.tenantId, planId: item.id, error: errorDetail(error) }));
  }
  return refused;
}

// ---- The worker's minute ----------------------------------------------------------------------------------------

/** Finds what no save reported: imports, bulk changes, a hook that failed. Looks back an hour further than last time. */
export async function noticeMissed(until: number): Promise<number> {
  const plans = await queryAsSystem<Record<string, any>>(`select p.*, now() as looked from "AdResultPlan" p join "Tenant" t on t.id = p."tenantId" and t.status = 'ACTIVE' where ${PLAN_LIVES} order by coalesce(p.settings->>'seenTo', '') limit 500`);
  let count = 0;
  for (const item of plans) {
    if (Date.now() > until) break;
    await runInWorkspace(item.tenantId, async () => {
      const seen = Date.parse(item.settings?.seenTo ?? "");
      count += await noticeForPlan(planRow(item), Number.isFinite(seen) ? { since: new Date(seen - 60 * 60_000) } : {});
      await execute(`update "AdResultPlan" set settings = jsonb_set(settings, '{seenTo}', to_jsonb($3::text)) where "tenantId" = $1 and id = $2`, [item.tenantId, item.id, new Date(item.looked).toISOString()]);
    }).catch((error) => logEvent("error", "ad_results_look_failed", { tenantId: item.tenantId, planId: item.id, error: errorDetail(error) }));
  }
  return count;
}

/** A part that fails doesn't stop the others. */
export async function sweepAdResults(): Promise<Record<string, unknown>> {
  const started = Date.now(), result: Record<string, unknown> = {};
  for (const [name, run] of [["found", () => noticeMissed(started + 12_000)], ["sent", () => sendDue(started + 40_000)], ["refusedLater", () => askGoogleLater(started + 50_000)]] as const) {
    try { result[name] = await run(); } catch (error) { result[name] = "failed"; logEvent("error", "ad_results_sweep_failed", { part: name, error: errorDetail(error) }); }
  }
  return result;
}
