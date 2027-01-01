import { createHash, randomUUID } from "crypto";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import type { ChangeSource } from "@/lib/change-source";
import { readRuleSettings, ruleSettings, type FIRST_CALL_STARTS, type RuleSettings } from "@/lib/first-call/rules";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { backgroundStep } from "@/lib/server/background-step";
import { contactWaitsFor } from "@/lib/server/ai-origin";
import { askPerson } from "@/lib/server/ai-contact-hold";
import { currentEntryOrigin } from "@/lib/server/entry-origin";
import { holdContact, takeEntry, tellAdmins } from "@/lib/server/entry-hold";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { activeStandIn } from "@/lib/server/stand-in";
import { advanceCall, endCall, giveTo } from "./engine";
import { changeCalls, openCallOf, patchCall, type CallRow } from "./store";

// What starts a first call. The hooks (a lead or an opportunity is made, somebody comes in again, a call was missed) ask
// here; the first rule that fits counts.

type Start = (typeof FIRST_CALL_STARTS)[number];
export type StoredRule = { id: string; name: string; module: "LEAD" | "OPPORTUNITY"; opportunityTypeId: string | null; starts: Start[]; conditions: Array<{ field: string; operator: string; value?: unknown }>; settings: RuleSettings };

/** Spoken to so shortly ago that another call would only annoy them, in minutes. */
const JUST_SPOKE = 30;

/** NEW for what comes in by itself, TYPED_IN for a person's own work, null for what never starts a call: imports, sample data, and calls that are being made. */
export function startOf(actor: { changeSource?: ChangeSource | null; bulkCreate?: boolean }): "NEW" | "TYPED_IN" | null {
  const kind = actor.changeSource?.kind ?? "USER";
  if (actor.bulkCreate || ["IMPORT", "DEMO_DATA", "VOICE_BOT", "TELEPHONY", "RETENTION"].includes(kind)) return null;
  return kind === "USER" || kind === "AI_APP" ? "TYPED_IN" : "NEW";
}

const activeRules = async (tenantId: string, start: Start): Promise<StoredRule[]> =>
  (await query<StoredRule>(`select id, name, module, "opportunityTypeId", starts, conditions, settings from "FirstCallRule" where "tenantId" = $1 and "isActive" and $2 = any(starts) order by position, "createdAt", id`, [tenantId, start]))
    .map((rule) => ({ ...rule, settings: readRuleSettings(rule.settings) }));

async function recordOf(tenantId: string, module: "LEAD" | "OPPORTUNITY", id: string, client?: Queryable): Promise<Record<string, unknown> | null> {
  const row = await queryOne<Record<string, unknown>>(`select * from "${module === "LEAD" ? "Lead" : "Opportunity"}" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, id], client);
  return row ? { ...((await loadCustomFieldValues(tenantId, module, [id], client)).get(id) ?? {}), ...row } : null;
}

/** Which of these rules fits this record: also what the settings page's test shows. */
export async function ruleFor(tenantId: string, rules: StoredRule[], target: { leadId: string; opportunityId: string | null }): Promise<StoredRule | null> {
  const { meetsConditions } = await import("@/lib/server/distribution-engine"), records = new Map<string, Record<string, unknown> | null>();
  const record = async (module: "LEAD" | "OPPORTUNITY") => {
    if (!records.has(module)) records.set(module, module === "LEAD" ? await recordOf(tenantId, module, target.leadId) : target.opportunityId ? await recordOf(tenantId, module, target.opportunityId) : null);
    return records.get(module) ?? null;
  };
  for (const rule of rules) {
    const own = await record(rule.module);
    if (!own || (rule.module === "OPPORTUNITY" && own.opportunityTypeId !== rule.opportunityTypeId)) continue;
    if (await meetsConditions(tenantId, rule.conditions, own)) return rule;
  }
  return null;
}

async function open(tx: Queryable, input: { tenantId: string; rule: Pick<StoredRule, "name" | "settings"> & { id: string | null; module: "LEAD" | "OPPORTUNITY" }; leadId: string; opportunityId: string | null; ownerId: string | null; start: CallRow["start"]; bookingId?: string | null }): Promise<string> {
  const id = randomUUID();
  await tx.query(
    `insert into "FirstCall" (id, "tenantId", "ruleId", "ruleName", settings, "leadId", "opportunityId", "ownerOf", start, status, "nextAt", "firstOwnerId", "bookingId") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'WAITING', now(), $10, $11)`,
    [id, input.tenantId, input.rule.id, input.rule.name, JSON.stringify(input.rule.settings), input.leadId, input.opportunityId, input.rule.module, input.start, input.ownerId, input.bookingId ?? null]);
  return id;
}

/**
 * Starts a first call when a rule says so. Answers whether this student has one now, so that the voice bot's own "call
 * new enquiries" keeps out of it. Never throws: it follows a save and must not undo it.
 */
export async function startFirstCall(tenantId: string | null | undefined, input: { start: Start | null; leadId: string | null | undefined; opportunityId?: string | null }): Promise<boolean> {
  const { start, leadId } = input;
  if (!tenantId || !start || !leadId) return false;
  return backgroundStep("first_call_start", () => runInWorkspace(tenantId, async () => {
    const rules = await activeRules(tenantId, start);
    if (!rules.length || !(await isModuleEnabledForTenant(tenantId, "TELEPHONY"))) return false;
    const target = { leadId, opportunityId: input.opportunityId ?? null }, rule = await ruleFor(tenantId, rules, target);
    // Set off by an AI app: nobody's phone rings before a person confirms it (SVC-10).
    const origin = rule ? await contactWaitsFor(tenantId) : null;
    let isHeld = false;
    const id = await changeCalls(tenantId, async (tx, later) => {
      const waiting = await openCallOf(tenantId, leadId, tx);
      if (waiting) {
        // A lead and its opportunity come in together: one call for both. Whoever comes in again is waiting for us now.
        if (!waiting.opportunityId && target.opportunityId) await patchCall(tx, waiting, { opportunityId: target.opportunityId });
        if (rule && !origin && start !== "NEW" && start !== "TYPED_IN" && waiting.status === "WAITING" && waiting.start !== "BOOKED") await patchCall(tx, waiting, { nextAt: new Date() });
        return waiting.id;
      }
      if (!rule) return null;
      if (await queryOne(`select id from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "reachedAt" > now() - make_interval(mins => $3)`, [tenantId, leadId, JUST_SPOKE], tx)) return null;
      if (origin) {
        // Asked by itself: the decision about a run of an automation isn't one about this call.
        const asked = await askPerson(tenantId, { ...origin, run: undefined }, { recordType: "LEAD", recordId: leadId }, () => ({ kind: "FIRST_CALL", start, leadId, opportunityId: target.opportunityId }), tx);
        if (typeof asked === "object") later.push(asked.tell);
        isHeld = true;
        return null;
      }
      // After an entry without a code it counts against the day's number, and above that it waits for an admin (ATK-03).
      const entry = currentEntryOrigin();
      if (entry) {
        const held = await queryOne<{ id: string }>(`select id from "HeldContact" where "tenantId" = $1 and "leadId" = $2 and "what" = 'FIRST_CALL' and "kind" = 'CALL' and "state" = 'WAITING' for update`, [tenantId, leadId], tx);
        // A lead and its opportunity come in together here as well: one call for both.
        if (held && target.opportunityId) await tx.query(`update "HeldContact" set "payload" = "payload" || $3::jsonb where "tenantId" = $1 and id = $2 and "payload" ->> 'opportunityId' is null`, [tenantId, held.id, JSON.stringify({ opportunityId: target.opportunityId })]);
        if (held || !(await takeEntry(tenantId, "CALL", { here: tx }))) {
          if (!held) {
            await holdContact(tx, { tenantId, origin: entry, kind: "CALL", what: "FIRST_CALL", leadId, payload: { start, opportunityId: target.opportunityId } });
            later.push(() => tellAdmins(tenantId, "CALL"));
          }
          isHeld = true;
          return null;
        }
      }
      const owner = await queryOne<{ ownerId: string | null }>(`select "ownerId" from "${rule.module === "OPPORTUNITY" ? "Opportunity" : "Lead"}" where "tenantId" = $1 and id = $2`, [tenantId, rule.module === "OPPORTUNITY" ? target.opportunityId : leadId], tx);
      return open(tx, { tenantId, rule, ...target, ownerId: owner?.ownerId ?? null, start });
    });
    // At once, but whoever saved the record doesn't wait for a phone to ring. The worker finds it otherwise.
    if (id) void backgroundStep("first_call_first_step", () => advanceCall(tenantId, id), { firstCallId: id }).catch(() => undefined);
    // One that waits keeps the voice bot's own call out of it as well.
    return !!id || isHeld;
  })).catch(() => false);
}

/**
 * Nobody answered a student who rang. One the CRM doesn't know becomes a lead first, when a rule says so (owner's
 * decision 15). Never throws.
 */
export async function missedCallCame(tenantId: string, log: { id: string; fromNumber?: string | null; leadId?: string | null; opportunityId?: string | null }): Promise<void> {
  await backgroundStep("first_call_missed_call", () => runInWorkspace(tenantId, async () => {
    if (log.leadId) return void (await startFirstCall(tenantId, { start: "MISSED_CALL", leadId: log.leadId }));
    const phone = log.fromNumber?.trim();
    if (!phone || !(await activeRules(tenantId, "MISSED_CALL")).some((rule) => rule.settings.unknownCallers)) return;
    const leadId = await leadOfCaller(tenantId, String(log.id), phone);
    if (leadId) await startFirstCall(tenantId, { start: "MISSED_CALL", leadId });
  })).catch(() => undefined);
}

async function leadOfCaller(tenantId: string, callLogId: string, phone: string): Promise<string | null> {
  const actor = await activeStandIn(tenantId);
  if (!actor) return null;
  const [{ LEAD_CREATE_IDEMPOTENCY_SOURCE }, { runCapture }] = await Promise.all([import("@/lib/repositories/leads-postgres"), import("@/lib/server/capture/capture")]);
  const { answer } = await runCapture({
    actor: { id: actor, tenantId, isTenantAdmin: true, changeSource: { kind: "TELEPHONY", label: "Missed call", callId: callLogId } } as never, origin: { way: "VOICE_BOT", lenient: true } as never,
    lead: { values: { name: null, phone, source: "Missed call" }, standInName: phone },
    once: { source: LEAD_CREATE_IDEMPOTENCY_SOURCE, key: `missed-call:${callLogId}`, hash: createHash("sha256").update(callLogId).digest("hex") },
    answer: (outcome) => ({ id: outcome.lead!.leadId as string }),
  });
  if (answer.id) await query(`update "TelephonyCallLog" set "leadId" = coalesce("leadId", $3::uuid) where "tenantId" = $1 and id::text = $2`, [tenantId, callLogId, answer.id]);
  return answer.id ?? null;
}

/** A call the student booked: it goes to the person they booked, and to their team when that person isn't there. */
const BOOKED: RuleSettings = ruleSettings.parse({ order: "TURNS_THEN_ALL", turns: 2, owner: "KEEP", managerAfter: 5, tries: [{ minutes: 5 }, { minutes: 30 }] });
const BOOKED_SECONDS = 180;

export async function startBookedCall(tenantId: string, input: { leadId: string; opportunityId: string | null; userId: string; bookingId: string }): Promise<boolean> {
  return runInWorkspace(tenantId, async () => {
    if (!(await isModuleEnabledForTenant(tenantId, "TELEPHONY"))) return false;
    return changeCalls(tenantId, async (tx, later) => {
      const waiting = await openCallOf(tenantId, input.leadId, tx);
      if (waiting?.status === "CALLING") return false;
      if (waiting) await endCall(tx, waiting, "BOOKED");
      const id = await open(tx, { tenantId, rule: { id: null, name: "Booked call", module: "LEAD", settings: BOOKED }, leadId: input.leadId, opportunityId: input.opportunityId, ownerId: input.userId, start: "BOOKED", bookingId: input.bookingId });
      const call = await openCallOf(tenantId, input.leadId, tx);
      if (call?.id !== id) return false;
      await giveTo(tx, call, input.userId, BOOKED_SECONDS, later, null);
      return true;
    });
  });
}
