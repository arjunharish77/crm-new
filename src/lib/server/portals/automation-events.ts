import { randomUUID } from "node:crypto";
import { abandonedHours, PORTAL_TRIGGERS, type PortalFacts, type PortalTriggerType } from "@/lib/automation-portal-triggers";
import { execute, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { allFields, type PortalForm } from "@/lib/portals/forms";
import { outstanding, type ChargeFacts } from "@/lib/portals/payments";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { logEvent } from "@/lib/server/logger";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { accountPageLink } from "./mail";
import { packServer } from "./packs";
import { currentLead } from "./people";
import { siteForPortal, type SiteContext } from "./site";
import { submissionById } from "./submission-row";

// What people do on a live portal starts automations. Nothing is asked for while somebody fills in a form: the
// portal's round of every minute reads what was written down for good anyway (the timeline, the files, the payment
// changes, the questions). An event is so never lost when a server stops, and one of a person whose lead isn't in the
// CRM yet waits until it is there.
//
// Once only: each event leaves a finished row in the automations' own queue, with an id made of the event, in the
// transaction that queues the runs. Events live for a week here and the row is kept for longer.

const WINDOW_HOURS = 7 * 24 - 4;
/** Somebody left a form: started within this many days of the moment it counted as left. */
const LEFT_DAYS = 6;
/** While the submission's record is being made, its events wait for it, so that the run has the application with it. */
const WAIT_FOR_RECORD = "1 day";
const AT_ONCE = 500;

type Live = { id: string; type: PortalTriggerType; trigger: Record<string, unknown>; since: Date; sameSince: Date };
type Found = {
  key: string; type: PortalTriggerType; at: Date; portalId: string; submissionId: string | null; leadId: string;
  isAgain?: boolean; fieldKey?: string; chargeId?: string; amountMinor?: number | null; isPart?: boolean; only?: Live;
};

// Since when an automation listens. Whatever happened before it was switched on, or before it was published with this
// trigger, doesn't start it. `sameSince`: with these very settings, for a form that somebody left.
const LIVE_SQL = `select a.id, a."tenantId", a.trigger,
    greatest(a."createdAt", coalesce((select max(l."createdAt") from "AuditLog" l where l."tenantId" = a."tenantId" and l."entityType" = 'AUTOMATION' and l."entityId" = a.id and l.diff -> 'isActive' ->> 'after' = 'true'), a."createdAt"),
      coalesce((select min(v."publishedAt") from "AutomationVersion" v where v."automationId" = a.id and v.version > coalesce((select max(w.version) from "AutomationVersion" w where w."automationId" = a.id and w.trigger ->> 'type' is distinct from a.trigger ->> 'type'), 0)), a."publishedAt")) as since,
    coalesce((select min(v."publishedAt") from "AutomationVersion" v where v."automationId" = a.id and v.version > coalesce((select max(w.version) from "AutomationVersion" w where w."automationId" = a.id and w.trigger is distinct from a.trigger), 0)), a."publishedAt") as "sameSince"
  from "AutomationV2" a join "Tenant" t on t.id = a."tenantId" and t.status = 'ACTIVE'
 where a."isActive" and a."deletedAt" is null and a."publishedVersion" > 0 and a.trigger ->> 'type' like 'PORTAL\\_%'`;

// Whose event it is: the person's lead, never a partner's own. Without a lead the event isn't found yet.
const LEAD = `coalesce(s."leadId", case when a.kind = 'PERSON' then a."leadId" end)`;
const OF_SOMEBODY = `not a."isTest" and a.status <> 'ERASED' and ${LEAD} is not null`;
const ready = (at: string) => `not coalesce(s."isTest", false) and ${OF_SOMEBODY} and (s.id is null or s."syncStatus" <> 'PENDING' or ${at} < now() - interval '${WAIT_FOR_RECORD}')`;
/** $1 workspace, $2 from when. */
const fresh = (at: string, key: string) => `${at} > greatest($2::timestamptz, now() - interval '${WINDOW_HOURS} hours') and not exists (select 1 from "AutomationEventBacklog" b where b.id = 'pa_' || md5($1 || '/' || ${key}))`;
const ABOUT = `s."portalId", s.id as "submissionId", ${LEAD} as "leadId"`;
const JOINED = `join "PortalSubmission" s on s."tenantId" = $1 and s.id = x."submissionId" join "PortalAccount" a on a."tenantId" = $1 and a.id = s."accountId"`;

const FORM_EVENTS: Record<string, PortalTriggerType> = { STARTED: "PORTAL_FORM_STARTED", SUBMITTED: "PORTAL_FORM_SUBMITTED", CONFIRMED: "PORTAL_FORM_SUBMITTED", SUBMITTED_AGAIN: "PORTAL_FORM_SUBMITTED", WITHDRAWN: "PORTAL_FORM_WITHDRAWN", REOPENED: "PORTAL_FORM_REOPENED" };
const PAYMENT_EVENTS: Record<string, PortalTriggerType> = { CHARGED: "PORTAL_FEE_DUE", PAID: "PORTAL_FEE_PAID", PARTLY_PAID: "PORTAL_FEE_PAID", PAYMENT_FAILED: "PORTAL_PAYMENT_FAILED", LATE: "PORTAL_FEE_LATE", REFUNDED: "PORTAL_FEE_REFUNDED" };
const kindsOf = (names: Record<string, PortalTriggerType>, wanted: ReadonlySet<string>) => Object.keys(names).filter((kind) => wanted.has(names[kind]));

async function findEvents(tenantId: string, live: Live[]): Promise<Found[]> {
  const wanted = new Set<string>(live.map((entry) => entry.type)), found: Found[] = [];
  const since = (...types: PortalTriggerType[]) => new Date(Math.min(...live.filter((entry) => types.includes(entry.type)).map((entry) => entry.since.getTime())));
  const formKinds = kindsOf(FORM_EVENTS, wanted), payKinds = kindsOf(PAYMENT_EVENTS, wanted);
  if (formKinds.length) {
    const rows = await query<Found & { kind: string }>(
      `select 'event:' || x.id as key, x.kind, x."createdAt" as at, ${ABOUT} from "PortalSubmissionEvent" x ${JOINED}
        where x."tenantId" = $1 and x.kind = any($3::text[]) and (x.kind <> 'REOPENED' or x.details ? 'sections') and ${ready('x."createdAt"')} and ${fresh('x."createdAt"', "'event:' || x.id")} order by x."createdAt" limit ${AT_ONCE}`,
      [tenantId, since(...formKinds.map((kind) => FORM_EVENTS[kind])), formKinds]);
    found.push(...rows.map(({ kind, ...row }) => ({ ...row, type: FORM_EVENTS[kind], isAgain: kind === "SUBMITTED_AGAIN" })));
  }
  if (wanted.has("PORTAL_DOCUMENT_UPLOADED")) {
    // Once the virus check let it through.
    const at = `coalesce(x."scannedAt", x."createdAt")`;
    found.push(...(await query<Found>(
      `select 'file:' || x.id as key, ${at} as at, x."fieldKey", ${ABOUT} from "PortalFile" x ${JOINED}
        where x."tenantId" = $1 and x."deletedAt" is null and x."scanStatus" in ('CLEAN', 'NOT_SCANNED') and ${ready(at)} and ${fresh(at, "'file:' || x.id")} order by 2 limit ${AT_ONCE}`, [tenantId, since("PORTAL_DOCUMENT_UPLOADED")])).map((row) => ({ ...row, type: "PORTAL_DOCUMENT_UPLOADED" as const })));
  }
  const reviews = [["ACCEPTED", "PORTAL_DOCUMENT_ACCEPTED"], ["REFUSED", "PORTAL_DOCUMENT_REFUSED"]] as const;
  for (const [status, type] of reviews) {
    if (!wanted.has(type)) continue;
    const key = `'review:' || x.id || ':' || x."reviewStatus" || ':' || extract(epoch from x."reviewedAt")::text`;
    found.push(...(await query<Found>(
      `select ${key} as key, x."reviewedAt" as at, x."fieldKey", ${ABOUT} from "PortalFile" x ${JOINED}
        where x."tenantId" = $1 and x."deletedAt" is null and x."reviewStatus" = $3 and x."reviewedAt" is not null and ${ready('x."reviewedAt"')} and ${fresh('x."reviewedAt"', key)} order by 2 limit ${AT_ONCE}`, [tenantId, since(type), status])).map((row) => ({ ...row, type })));
  }
  if (payKinds.length) {
    const rows = await query<Found & { event: string }>(
      `select 'pay:' || y.key as key, y.change ->> 'event' as event, y."createdAt" as at, y.change ->> 'chargeId' as "chargeId", (y.change ->> 'amountMinor')::float8 as "amountMinor", ${ABOUT}
         from "PortalPaymentChange" y cross join lateral (select y.change ->> 'submissionId' as "submissionId") x ${JOINED}
        where y."tenantId" = $1 and y.change ->> 'event' = any($3::text[]) and y.change ->> 'isTest' = 'false' and ${ready('y."createdAt"')} and ${fresh('y."createdAt"', "'pay:' || y.key")} order by y."createdAt" limit ${AT_ONCE}`,
      [tenantId, since(...payKinds.map((kind) => PAYMENT_EVENTS[kind])), payKinds]);
    found.push(...rows.map(({ event, ...row }) => ({ ...row, type: PAYMENT_EVENTS[event], isPart: event === "PARTLY_PAID" })));
  }
  if (wanted.has("PORTAL_QUESTION_ASKED")) {
    found.push(...(await query<Found>(
      `select 'question:' || x.id as key, x."createdAt" as at, x."portalId", x."submissionId", ${LEAD} as "leadId" from "PortalMessage" x join "PortalAccount" a on a."tenantId" = $1 and a.id = x."accountId"
         left join "PortalSubmission" s on s."tenantId" = $1 and s.id = x."submissionId"
        where x."tenantId" = $1 and x."from" = 'PERSON' and ${ready('x."createdAt"')} and ${fresh('x."createdAt"', "'question:' || x.id")} order by x."createdAt" limit ${AT_ONCE}`, [tenantId, since("PORTAL_QUESTION_ASKED")])).map((row) => ({ ...row, type: "PORTAL_QUESTION_ASKED" as const })));
  }
  for (const one of live.filter((entry) => entry.type === "PORTAL_FORM_ABANDONED")) {
    // Once for this automation, whatever happens to the form after: its run says so for as long as the run history does.
    const at = `s."updatedAt" + make_interval(hours => $3)`, key = `'left:' || s.id || ':' || $4::text || ':' || extract(epoch from s."updatedAt")::text`, from = new Date(Math.max(one.since.getTime(), one.sameSince.getTime()));
    found.push(...(await query<Found>(
      `select ${key} as key, ${at} as at, ${ABOUT} from "PortalSubmission" s join "PortalAccount" a on a."tenantId" = $1 and a.id = s."accountId"
        where s."tenantId" = $1 and s.status = 'IN_PROGRESS' and not s."isTest" and ${OF_SOMEBODY} and ${at} <= now() and ${at} > now() - interval '${LEFT_DAYS} days' and ${fresh(at, key)}
          and not exists (select 1 from "AutomationExecution" e where e.id = ${leftRun("s.id", "$4::text")}) order by 2 limit ${AT_ONCE}`, [tenantId, from, abandonedHours(one.trigger), one.id])).map((row) => ({ ...row, type: "PORTAL_FORM_ABANDONED" as const, only: one })));
  }
  return found.sort((a, b) => a.at.getTime() - b.at.getTime());
}
const leftRun = (submission: string, automation: string) => `'pa_' || md5('left-run:' || ${submission} || ':' || ${automation})`;

// ---- What the run is told ------------------------------------------------------------------------------------------
type Round = { sites: Map<string, SiteContext | null> };
type SubmissionFacts = { status: string; applicationId: string | null; opportunityId: string | null };
// The application's own opportunity stands in when the form made an application.
const submissionFacts = (tenantId: string, id: string, client?: Queryable) => queryOne<SubmissionFacts & { number: number; formId: string; form: PortalForm; programId: string | null }>(
  `select s.status, s.number, s."formId", s.form, coalesce(p."programId", s.subject ->> 'programId') as "programId", p.id as "applicationId", coalesce(s."opportunityId", p."opportunityId") as "opportunityId"
     from "PortalSubmission" s left join "Application" p on p."tenantId" = s."tenantId" and p.id = s."applicationId" where s."tenantId" = $1 and s.id = $2`, [tenantId, id], client);
type ChargeNow = ChargeFacts & { feeId: string; name: string; currency: string };
const chargeNow = (tenantId: string, id: string, client?: Queryable) => queryOne<ChargeNow>(
  `select c."feeId", c.name, c.currency, c.status, c."payableMinor"::float8 as "payableMinor", c."paidMinor"::float8 as "paidMinor", c."refundedMinor"::float8 as "refundedMinor", c."waivedMinor"::float8 as "waivedMinor", c."dueOn"::text as "dueOn" from "PortalCharge" c where c."tenantId" = $1 and c.id = $2`, [tenantId, id], client);
// A day as every date in the CRM is kept, so that a condition compares it like one.
const dueDate = (charge: Pick<ChargeNow, "dueOn">) => (charge.dueOn ? `${charge.dueOn}T00:00:00.000Z` : null);

async function documentName(tenantId: string, submissionId: string, form: PortalForm, fieldKey: string | undefined): Promise<string> {
  if (!fieldKey) return "";
  const field = allFields(form).find((entry) => entry.key === fieldKey);
  if (field) return field.label;
  // A paper asked for besides the form's own questions.
  const paper = fieldKey.replace(/^doc:/, ""), row = await submissionById(tenantId, submissionId);
  return (row && (await packServer(row.packKey).requirements(tenantId, row)).find((entry) => entry.key === paper)?.name) || "Document";
}

async function recordOf(tenantId: string, event: Found, leadId: string, round: Round): Promise<{ record: Record<string, unknown>; isOver: boolean } | null> {
  const lead = await queryOne<Record<string, unknown>>(`select * from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, leadId]);
  const portal = await queryOne<{ name: string }>(`select name from "Portal" where "tenantId" = $1 and id = $2`, [tenantId, event.portalId]);
  if (!lead || !portal) return null;
  const submission = event.submissionId ? await submissionFacts(tenantId, event.submissionId) : null, charge = event.chargeId ? await chargeNow(tenantId, event.chargeId) : null;
  if (!round.sites.has(event.portalId)) round.sites.set(event.portalId, await siteForPortal(tenantId, event.portalId, false));
  const site = round.sites.get(event.portalId) ?? null, left = charge ? outstanding(charge) : 0;
  const facts: PortalFacts = {
    portalId: event.portalId, name: portal.name, submissionId: event.submissionId, formId: submission?.formId ?? null, formName: submission?.form.name ?? "", number: submission ? String(submission.number) : "",
    programId: submission?.programId ?? null, formState: submission?.status ?? null, link: site ? accountPageLink(site, event.submissionId) : "",
    ...(event.isAgain ? { isAgain: true } : {}), ...(event.isPart ? { isPart: true } : {}),
    ...(charge ? { chargeId: event.chargeId, feeId: charge.feeId, feeName: charge.name, currency: charge.currency, amountDue: left / 100, amount: ["PORTAL_FEE_PAID", "PORTAL_PAYMENT_FAILED", "PORTAL_FEE_REFUNDED"].includes(event.type) && event.amountMinor != null ? event.amountMinor / 100 : null, dueDate: dueDate(charge) } : {}),
    ...(event.fieldKey && submission ? { documentName: await documentName(tenantId, event.submissionId!, submission.form, event.fieldKey) } : {}),
  };
  return {
    record: { ...lead, applicationId: submission?.applicationId ?? null, opportunityId: submission?.opportunityId ?? null, portal: facts },
    // Paid, waived or withdrawn by the time it is told: no reminder for nothing.
    isOver: (event.type === "PORTAL_FEE_DUE" || event.type === "PORTAL_FEE_LATE") && left <= 0,
  };
}

/** The form, the fee and the records of a run as they are now: before its first step and after every wait. */
export async function portalFactsNow(tenantId: string, record: Record<string, unknown>, client?: Queryable): Promise<Record<string, unknown>> {
  const portal = record.portal as PortalFacts, submission = portal.submissionId ? await submissionFacts(tenantId, portal.submissionId, client) : null, charge = portal.chargeId ? await chargeNow(tenantId, portal.chargeId, client) : null;
  return {
    ...(submission ? { applicationId: submission.applicationId, opportunityId: submission.opportunityId } : {}),
    portal: { ...portal, ...(submission ? { formState: submission.status } : {}), ...(charge ? { amountDue: outstanding(charge) / 100, dueDate: dueDate(charge) } : {}) },
  };
}

/** For "Test" in the builder: the lead's latest form on a live portal, with a fee or a paper of it where the trigger is about one. Empty details when there is none. */
export async function portalTestRecord(tenantId: string, leadId: string, type: PortalTriggerType): Promise<Record<string, unknown>> {
  const about = PORTAL_TRIGGERS.find((entry) => entry.value === type)?.about;
  const row = await queryOne<{ portalId: string; submissionId: string; chargeId: string | null; fieldKey: string | null }>(
    `select s."portalId", s.id as "submissionId", c.id as "chargeId", f."fieldKey" from "PortalSubmission" s join "PortalAccount" a on a."tenantId" = s."tenantId" and a.id = s."accountId"
       left join lateral (select c.id from "PortalCharge" c where c."tenantId" = s."tenantId" and c."submissionId" = s.id order by c."createdAt" desc limit 1) c on true
       left join lateral (select f."fieldKey" from "PortalFile" f where f."tenantId" = s."tenantId" and f."submissionId" = s.id and f."deletedAt" is null order by f."createdAt" desc limit 1) f on true
      where s."tenantId" = $1 and ${LEAD} = $2 and ${OF_SOMEBODY} and not s."isTest"
      order by ${about === "fee" ? "(c.id is null), " : about === "document" ? `(f."fieldKey" is null), ` : ""}s."createdAt" desc limit 1`, [tenantId, leadId]);
  const none: Partial<PortalFacts> = { name: "", formName: "", number: "", link: "" };
  if (!row) return { applicationId: null, opportunityId: null, portal: none };
  const told = await recordOf(tenantId, { key: "", type, at: new Date(), leadId, portalId: row.portalId, submissionId: row.submissionId, ...(about === "fee" && row.chargeId ? { chargeId: row.chargeId } : {}), ...(about === "document" && row.fieldKey ? { fieldKey: row.fieldKey } : {}) }, leadId, { sites: new Map() });
  return told ? { applicationId: told.record.applicationId, opportunityId: told.record.opportunityId, portal: told.record.portal } : { applicationId: null, opportunityId: null, portal: none };
}

// ---- Starting ------------------------------------------------------------------------------------------------------
const SYSTEM = (tenantId: string) => ({ id: "system", tenantId, name: "System", email: "system@local" });

/** One event: written down as seen, and its runs queued, together or not at all. */
async function startOne(tenantId: string, event: Found, live: Live[], isOn: boolean, round: Round): Promise<number> {
  const lead = isOn ? await currentLead(tenantId, event.leadId) : null, told = lead ? await recordOf(tenantId, event, lead.id, round) : null;
  // Dynamic import: that file reads this one.
  const { enqueueAutomationEventOnClient, findTriggeredAutomations } = await import("@/lib/repositories/automations-postgres");
  return withTransaction({ id: "", tenantId } as never, async (tx) => {
    const marked = await execute(
      `insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt", "processedAt")
       values ('pa_' || md5($1 || '/' || $2), $1, '{}'::jsonb, $3, 'LEAD', $4, '{}'::jsonb, '[]'::jsonb, 'DONE', 0, now(), now()) on conflict (id) do nothing`, [tenantId, event.key, event.type, lead?.id ?? event.leadId], tx);
    if (!marked || !lead || !told || told.isOver) return 0;
    const listens = new Set(live.filter((entry) => entry.type === event.type && (!event.only || entry.id === event.only.id) && event.at.getTime() > entry.since.getTime()).map((entry) => entry.id));
    const matched = (await findTriggeredAutomations(tx, tenantId, event.type, told.record)).filter((automation) => listens.has(String(automation.id)));
    if (!matched.length) return 0;
    const executions: Array<{ automationId: string; executionId: string }> = [];
    for (const automation of matched) {
      const automationId = String(automation.id);
      const executionId = event.only ? (await queryOne<{ id: string }>(`select ${leftRun("$1::text", "$2::text")} as id`, [event.submissionId, automationId], tx))!.id : randomUUID();
      executions.push({ automationId, executionId });
    }
    // The queue is full: undone together, and tried again by the next round.
    if (!(await enqueueAutomationEventOnClient(tx, SYSTEM(tenantId), event.type, "LEAD", lead.id, told.record, executions, { queuedBy: "PORTAL_EVENT", submissionId: event.submissionId }))) throw new Error("AUTOMATION_BACKLOG_FULL");
    return executions.length;
  });
}

/** The portal round's part for automations. Returns how many runs were queued; the automations' worker runs them. */
export async function startPortalAutomations(onlyTenantId?: string): Promise<number> {
  const known = new Set<string>(PORTAL_TRIGGERS.map((entry) => entry.value)), byTenant = new Map<string, Live[]>();
  for (const row of await queryAsSystem<{ id: string; tenantId: string; trigger: Record<string, unknown>; since: Date; sameSince: Date }>(`${LIVE_SQL}${onlyTenantId ? ` and a."tenantId" = $1` : ""}`, onlyTenantId ? [onlyTenantId] : [])) {
    if (!known.has(String(row.trigger.type))) continue;
    byTenant.set(row.tenantId, [...(byTenant.get(row.tenantId) ?? []), { id: row.id, type: row.trigger.type as PortalTriggerType, trigger: row.trigger, since: new Date(row.since), sameSince: new Date(row.sameSince) }]);
  }
  let started = 0;
  for (const [tenantId, live] of byTenant) {
    await runInWorkspace(tenantId, async () => {
      // Switched off: what happens now is written down as seen, so it starts nothing later either.
      const isOn = (await isModuleEnabledForTenant(tenantId, PORTALS_MODULE_KEY)) && (await isFeatureEnabledForTenant(tenantId, "automationEnabled")), round: Round = { sites: new Map() };
      for (const event of await findEvents(tenantId, live)) {
        try { started += await startOne(tenantId, event, live, isOn, round); } catch (error) {
          const why = error instanceof Error ? error.message.slice(0, 160) : "";
          logEvent("warn", "portal_automation_event", { tenantId, event: event.key, type: event.type, error: why });
          if (why === "AUTOMATION_BACKLOG_FULL") return;
        }
      }
    }).catch((error) => logEvent("error", "portal_automations", { tenantId, error: error instanceof Error ? error.message.slice(0, 160) : "" }));
  }
  return started;
}
