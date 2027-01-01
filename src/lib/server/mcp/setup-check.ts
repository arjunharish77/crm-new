import { appBaseUrlString } from "@/lib/app-url";
import { recordOf } from "@/lib/custom-field-usage";
import { query } from "@/lib/db/query";
import { getOnboardingReadinessForTenant } from "@/lib/repositories/onboarding-readiness-postgres";
import { COUNTS_AS_RUN_SQL } from "@/lib/server/ai-contact-hold";
import { getEmailSetupForTenant } from "@/lib/server/comm-email-setup";
import { getConnectorHealthForTenant } from "@/lib/server/connector-health";
import { getCustomFieldUsageForTenant } from "@/lib/server/custom-field-usage";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { listJourneyHealthForTenant } from "@/lib/server/marketing-journeys";
import type { McpCaller } from "@/lib/server/mcp/access";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { usedByLines } from "@/lib/used-by";
import { compact, cut } from "@/mcp/inputs";

// "What needs cleaning up?" for a workspace admin: what the CRM's own checks and settings pages know, in one
// list. Each part is read by itself, so one that fails is named and the others still answer. Nothing is
// changed, and no provider's error text, key or address is ever passed on: only counts and the CRM's words.

type User = McpCaller["user"];
type Row = Record<string, any>;

export const SETUP_PARTS = ["fields", "automations", "journeys", "connections", "sending", "modules", "firstSteps"] as const;
export type SetupPart = (typeof SETUP_PARTS)[number];
const LABELS: Record<SetupPart, string> = {
  fields: "Custom fields nobody uses", automations: "Automations", journeys: "Marketing journeys", connections: "Connections", sending: "Email senders and domains", modules: "Parts of the CRM", firstSteps: "First set-up steps",
};

/** broken: something doesn't work now. unfinished: set-up that was started or is needed. tidy: only in the way. */
type Urgency = "broken" | "unfinished" | "tidy";
export type Finding = { part: SetupPart; urgency: Urgency; what: string; why: string; fixIt: string; href?: string };
/** `skipped`: it wasn't looked at, so "nothing found" would be wrong. */
type PartAnswer = { findings: Finding[]; notes?: string[]; skipped?: "off" | "not yet" };

const SUPPORT = "Tell your CRM support team.";
const MAX_EACH = 15;
const PART_TIME = 25_000;
const many = (count: number, one: string, more: string) => `${count.toLocaleString("en-IN")} ${count === 1 ? one : more}`;
const named = (name: unknown) => `"${cut(String(name ?? "").replace(/\s+/g, " ").trim(), 120) ?? "No name"}"`;

// --- Fields -------------------------------------------------------------------------------------------------

const FIELD_AGE_DAYS = 14;
const FIELDS_CHECKED = 20;
const FIELD_MODULE = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", APPLICATION: "applications" } as const;

async function unusedFields(reader: User): Promise<PartAnswer> {
  // First the ones without a value: where a field is used takes many reads, so only these are looked at.
  const rows = await query<Row>(
    `select f.id, f.key, f.label, f."entityTypeId" as type, o.name as object from "FieldDefinition" f join "ObjectDefinition" o on o.id = f."objectId" and o."tenantId" = f."tenantId"
      where f."tenantId" = $1 and f."isCustom" and f."isActive" and f."deletedAt" is null and f."createdAt" < now() - make_interval(days => $2::int)
        and not exists (select 1 from "CustomFieldValue" v where v."tenantId" = f."tenantId" and v."fieldDefinitionId" = f.id
          and (nullif(v."valueString", '') is not null or v."valueNumber" is not null or v."valueBoolean" is not null or v."valueDate" is not null or coalesce(jsonb_typeof(v."valueJson"), 'null') <> 'null'))
      order by f."createdAt", f.id limit 500`, [reader.tenantId, FIELD_AGE_DAYS]);
  const empty = rows.flatMap((row) => {
    const record = recordOf(row.object);
    return record && !isFieldHidden(reader as never, FIELD_MODULE[record], row.key) ? [{ ...row, record }] : [];
  }) as Array<Row & { record: keyof typeof FIELD_MODULE }>;
  const findings: Finding[] = [];
  let used = 0;
  for (const field of empty.slice(0, FIELDS_CHECKED)) {
    const usage = await getCustomFieldUsageForTenant(reader, field.id);
    if (usage.records) continue;
    if (usedByLines(usage.uses).length) { used++; continue; }
    findings.push({
      part: "fields", urgency: "tidy", what: `The ${field.record.toLowerCase()} field ${named(field.label)} has no value in any record, and nothing in the CRM uses it.`,
      why: "Fields nobody fills in make pages, imports and filters longer.", fixIt: "Ask whoever added it, then switch it off or delete it in the field settings.", href: "/dashboard/settings/data/fields",
    });
  }
  return {
    findings,
    notes: [
      `Only fields older than ${FIELD_AGE_DAYS} days are looked at.`,
      ...(used ? [`${many(used, "field has", "fields have")} no value yet, but a form, a view, an automation or something else names ${used === 1 ? "it" : "them"}, so ${used === 1 ? "it isn't" : "they aren't"} listed.`] : []),
      ...(empty.length > FIELDS_CHECKED ? [`${many(empty.length, "field", "fields")} without a value were found; the ${FIELDS_CHECKED} oldest were checked. Ask again after cleaning up.`] : []),
    ],
  };
}

// --- Automations and journeys -------------------------------------------------------------------------------

async function automations(reader: User): Promise<PartAnswer> {
  // A journey runs on an automation of its own; that one is in the journeys' part.
  const rows = await query<{ id: string; name: string; runs: number; failed: number; late: number }>(
    `select a.id, a.name, coalesce(r.runs, 0)::int as runs, coalesce(r.failed, 0)::int as failed, coalesce(w.late, 0)::int as late
       from "AutomationV2" a
       left join (select "automationId", count(*) as runs, count(*) filter (where status = 'FAILED') as failed from "AutomationExecution"
                   where "tenantId" = $1 and "startedAt" > now() - interval '7 days' and ${COUNTS_AS_RUN_SQL} group by 1) r on r."automationId" = a.id
       left join (select "automationId", count(*) as late from "AutomationQueue" where "tenantId" = $1 and status = 'PENDING' and "runAt" < now() - interval '1 hour' group by 1) w on w."automationId" = a.id
      where a."tenantId" = $1 and a."isActive" and a."deletedAt" is null and (r.failed > 0 or w.late > 0)
        and not exists (select 1 from "MarketingJourney" j where j."tenantId" = a."tenantId" and j."automationId" = a.id)
      order by coalesce(r.failed, 0) desc, coalesce(w.late, 0) desc, a.name`, [reader.tenantId]);
  return {
    findings: rows.flatMap((row): Finding[] => {
      const href = `/dashboard/automations-v2/${encodeURIComponent(row.id)}`;
      return [
        ...(row.failed ? [{ part: "automations" as const, urgency: "broken" as const, what: `The automation ${named(row.name)} failed in ${row.failed.toLocaleString("en-IN")} of ${many(row.runs, "run", "runs")} in the last 7 days.`, why: "What it should have done for those records, such as a message, a task or a change, may not have happened.", fixIt: "Open the automation and look at its failed runs: they show the step.", href }] : []),
        ...(row.late ? [{ part: "automations" as const, urgency: "broken" as const, what: `${many(row.late, "step", "steps")} of the automation ${named(row.name)} should have run more than an hour ago.`, why: "Records are waiting in the middle of it.", fixIt: `Look again in a while. If the number doesn't go down: ${SUPPORT}`, href }] : []),
      ];
    }),
  };
}

async function journeys(reader: User): Promise<PartAnswer> {
  const list = await listJourneyHealthForTenant(reader as any);
  const findings = list.flatMap((journey): Finding[] => {
    const { automationQueue: steps, delivery } = journey;
    const problems = [
      ...(steps.stuck ? [`${many(steps.stuck, "step has", "steps have")} been waiting for more than a day`] : []), ...(steps.failed ? [`${many(steps.failed, "step", "steps")} failed`] : []),
      ...(delivery.failed ? [`${many(delivery.failed, "message", "messages")} couldn't be sent`] : []), ...(journey.neverStarted ? [`${many(journey.neverStarted, "record was", "records were")} added but never started`] : []),
    ];
    if (!problems.length) return [];
    return [{
      part: "journeys", urgency: "broken", what: `The journey ${named(journey.name)}: ${problems.join(", ")}.`, why: "People in it don't get the next step or message, and nobody notices.",
      fixIt: "Open the journey under Marketing and look at its enrolled records.", href: "/dashboard/marketing?tab=journeys",
    }];
  });
  return { findings, notes: ["Only journeys that are running are looked at."] };
}

// --- Connections and email ----------------------------------------------------------------------------------

const ON_SERVER = /^(?:database|redis|storage|ml_service|worker_queue_.*)$/;

export function connectionFindings(checks: ReadonlyArray<{ key: string; label: string; status: string; detail?: string }>, sendsThroughCrm: boolean): Finding[] {
  return checks.flatMap((check): Finding[] => {
    if (check.status !== "error" && check.status !== "degraded") return [];
    const isServer = ON_SERVER.test(check.key);
    // The queues work for every workspace, and one old failure turns them yellow: that says nothing about this one.
    if (check.key.startsWith("worker_queue_") && check.status === "degraded") return [];
    // The old email connection is switched off on purpose once the CRM sends the email itself.
    if (check.key === "channel_email" && sendsThroughCrm && /switched off/i.test(check.detail ?? "")) return [];
    return [{
      part: "connections", urgency: check.status === "degraded" && /switched (?:off|on)/i.test(check.detail ?? "") ? "unfinished" : "broken",
      what: `${check.label}: ${(check.detail ?? "isn't working properly").replace(/\.$/, "")}.`,
      why: isServer ? "Other parts of the CRM depend on it." : "Calls, messages or data sent to other systems may not arrive.",
      fixIt: isServer ? SUPPORT : "Check it under Integrations.", ...(isServer ? {} : { href: check.key === "telephony" ? "/dashboard/settings/integrations?section=phone-system" : "/dashboard/settings/integrations" }),
    }];
  });
}

/** The email set-up page's own sentences name the CRM's maker; an AI app gets "the CRM". */
export const neutral = (text: string) => text.replace(/\bUnnatify email\b/g, "the CRM's own email").replace(/\bUnnatify\b/g, "your CRM support team").replace(/(^|[.!?]\s+)([a-z])/g, (_, start: string, letter: string) => start + letter.toUpperCase());

type EmailItem = { key: string; label: string; status: string; summary: string; missing: string[]; fixedBy: string; href: string | null; required: boolean };
export function emailFindings(items: readonly EmailItem[]): PartAnswer {
  const features = items.find((item) => item.key === "features");
  const isPaused = !!features?.missing.includes("COMMUNICATIONS_PAUSED");
  // Not switched on by the workspace's plan: nothing to finish.
  if (features?.status !== "DONE" && !isPaused) return { findings: [], skipped: "off", notes: ["The CRM's own email isn't switched on for this workspace, so its senders and domains weren't looked at."] };
  return {
    findings: items.filter((item) => item.status === "ACTION" && (isPaused ? item.key === "features" : true)).map((item) => ({
      part: "sending", urgency: item.key === "reputation" || isPaused ? "broken" : "unfinished", what: `${item.label}: ${neutral(item.summary)}`,
      why: item.required ? "Emails can't go out, or are held, until this is right." : "Emails can end up in spam, or replies can get lost.",
      fixIt: item.fixedBy === "PLATFORM" || !item.href ? SUPPORT : "Follow what it says on this page.", ...(item.href && item.fixedBy !== "PLATFORM" ? { href: item.href } : {}),
    })),
  };
}
const sendsThroughCrm = (items: readonly EmailItem[]) => items.some((item) => item.key === "routing" && item.status === "DONE");

// --- Parts of the CRM and first steps -----------------------------------------------------------------------

/** What the worker found at its last look. (The settings page looks again and tells admins of problems: asking a question here must not.) */
async function moduleStates(reader: User): Promise<PartAnswer> {
  const rows = await query<{ name: string; issues: Row[]; checkedAt: Date }>(
    `select m.name, h.issues, h."checkedAt" from "TenantModuleHealth" h join "PlatformModule" m on m.key = h."moduleKey" where h."tenantId" = $1 and h."moduleKey" <> 'PAYOUTS' order by m.name`, [reader.tenantId]);
  if (!rows.length) return { findings: [], skipped: "not yet", notes: ["The CRM hasn't looked at its parts yet. It does so every few minutes."] };
  const oldest = Math.min(...rows.map((row) => new Date(row.checkedAt).getTime()));
  const findings = rows.flatMap((row) => (Array.isArray(row.issues) ? row.issues : []).flatMap((issue): Finding[] => {
    // OFF: the workspace doesn't have it, which is nothing to clean up.
    if (issue.kind === "OFF" || typeof issue.message !== "string") return [];
    const href = typeof issue.action?.href === "string" && issue.action.href.startsWith("/dashboard/") ? issue.action.href : undefined;
    return [{
      part: "modules", urgency: issue.kind === "SETUP_INCOMPLETE" ? "unfinished" : "broken", what: `${row.name}: ${issue.message}`,
      why: issue.kind === "SETUP_INCOMPLETE" ? "It is switched on but can't do its work yet." : issue.kind === "STALE_DATA" ? "Its figures may be old." : "Some of its work isn't being done.",
      fixIt: href ? `${issue.action.label ?? "Open the page"}.` : SUPPORT, ...(href ? { href } : {}),
    }];
  }));
  return { findings, notes: Date.now() - oldest > 3_600_000 ? [`This was last looked at on ${new Date(oldest).toISOString()}.`] : [] };
}

async function firstSteps(reader: User): Promise<PartAnswer> {
  const { items } = await getOnboardingReadinessForTenant(reader);
  return { findings: items.filter((item) => !item.done).map((item) => ({ part: "firstSteps", urgency: "unfinished", what: `Not done yet: ${item.label}.`, why: item.description, fixIt: "Do it on this page.", href: item.href })) };
}

// --- All together -------------------------------------------------------------------------------------------

export type Reads = Record<SetupPart, () => Promise<PartAnswer>>;

function readsOf(reader: User): Reads {
  let email: ReturnType<typeof getEmailSetupForTenant> | null = null;
  const emailSetup = () => (email ??= getEmailSetupForTenant(reader as any));
  return {
    fields: () => unusedFields(reader), automations: () => automations(reader), journeys: () => journeys(reader),
    async connections() {
      const [checks, items] = await Promise.all([getConnectorHealthForTenant(reader as any), emailSetup().then((setup) => setup.items as EmailItem[], () => [])]);
      return { findings: connectionFindings(checks, sendsThroughCrm(items)) };
    },
    sending: async () => emailFindings((await emailSetup()).items as EmailItem[]),
    modules: () => moduleStates(reader), firstSteps: () => firstSteps(reader),
  };
}

const TOO_SLOW = "SETUP_CHECK_TOO_SLOW";
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(TOO_SLOW)), PART_TIME); })]);
  } finally {
    clearTimeout(timer);
  }
}

const URGENCY: Urgency[] = ["broken", "unfinished", "tidy"];

export async function runSetupCheck(parts: readonly SetupPart[], reads: Reads) {
  const [fine, off, failed, notes]: [string[], string[], string[], string[]] = [[], [], [], []];
  const answers = await Promise.all(parts.map(async (part): Promise<Finding[]> => {
    try {
      const { findings, notes: about = [], skipped } = await inTime(Promise.resolve().then(reads[part]));
      notes.push(...about.map((note) => `${LABELS[part]}: ${note}`));
      if (skipped === "off") off.push(LABELS[part]);
      else if (!findings.length && !skipped) fine.push(LABELS[part]);
      if (findings.length > MAX_EACH) notes.push(`${LABELS[part]}: shows ${MAX_EACH} of ${findings.length} findings.`);
      return findings.slice(0, MAX_EACH);
    } catch (error) {
      if (error instanceof Error && /^(?:MODULE|FEATURE)_DISABLED/.test(error.message)) off.push(LABELS[part]);
      else {
        // The words of the error stay in the server's log.
        logEvent("error", "MCP set-up check: a part failed", { part, ...errorDetail(error) });
        failed.push(LABELS[part]);
      }
      return [];
    }
  }));
  const all = answers.flat();
  const linked = new Set(all.filter((finding) => finding.part !== "firstSteps").map((finding) => finding.href));
  // The same page twice: a first step says less than the part's own check.
  const findings = all.filter((finding) => finding.part !== "firstSteps" || !linked.has(finding.href)).sort((a, b) => URGENCY.indexOf(a.urgency) - URGENCY.indexOf(b.urgency));
  return compact({
    total: findings.length, findings: findings.map(({ part, href, ...finding }) => compact({ part: LABELS[part], ...finding, url: href ? `${appBaseUrlString()}${href}` : null })),
    nothingFoundIn: fine, notSwitchedOn: off, couldNotBeChecked: failed, notes,
    ...(failed.length ? { warning: "Some parts couldn't be checked now, so this list isn't complete. Try again later." } : {}),
  });
}

export async function checkSetup(reader: User, parts?: readonly SetupPart[]) {
  return { data: { ...await runSetupCheck(parts?.length ? [...new Set(parts)] : SETUP_PARTS, readsOf(reader)), changed: "Nothing was changed." }, count: 0 };
}
