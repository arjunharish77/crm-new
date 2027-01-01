import { execute, jsonbParam, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { HELD_CONTACT, REQUEST_HOURS, type RequestContact, type RequestView } from "@/lib/mcp/request-view";
import { canUseModule } from "@/lib/module-access";
import { sendStepTemplateId, WAIT_FOR_ENGAGEMENT_NODE } from "@/lib/automation-engagement";
import { AI_HOLD, buildSendStepMessage, CONTACT_STEPS, DECLINED_BOT_CALL, ENTRY_HOLD } from "@/lib/repositories/automations-postgres";
import { contactWaitsFor } from "@/lib/server/ai-origin";
import { getActingUserById } from "@/lib/server/acting-user";
import { askPerson, stepKey, tellOfContact, type HeldItem, type HeldPayload } from "@/lib/server/ai-contact-hold";
import { isPortalRecord, messageRecordOf, usesCurrentValues, withCurrentValues } from "@/lib/server/automation-current-values";
import { heldMessageSql, mergedTokenFields, TEXT_LEFT_OUT } from "@/lib/server/merged-fields";
import { systemTemplateSources } from "@/lib/server/whatsapp/blanks";
import { campaignValuesFor } from "@/lib/server/whatsapp/shown-message";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { assertCanOpen } from "@/lib/server/record-history";
import { hideContactsInText, isFieldHidden, visibleAddress } from "@/lib/server/record-privacy";
import { recordLink, type LinkedRecord } from "@/mcp/links";
import { ToolError } from "@/mcp/types";
import { stepSettings, WHATSAPP_STEP } from "@/lib/whatsapp/automation-step";
import { renderTemplate, type TemplateComponent } from "@/lib/whatsapp/templates";

// "Contact after an AI change" (SVC-10): what the person sees, and what Confirm, Reject and the end of the day do with
// it. Keeping it in the first place is in ai-contact-hold.ts. Confirm only lets the waiting work go on: who is called
// or written to, when, and whether that is allowed at all is decided where it always is, at that moment.
// Messages and calls above the day's number of unproven entries (entry-held.ts) wait, go on and end with the same helpers.

type Viewer = { id: string; tenantId: string; [key: string]: unknown };
export type Row = Record<string, any>;
type Edge = { source: string; target: string };
type StepItem = Extract<HeldItem, { kind: "STEP" }>;

const HIDDEN = "Hidden from you", TAKEN_OUT = "This step was taken out of the automation. Nothing will be sent.";
const words: Record<string, string> = { EMAIL: "Email", SMS: "SMS", WHATSAPP: "WhatsApp message" };

export const heldRows = (tenantId: string, items: HeldItem[], client?: Queryable, lock = false) => {
  const ids = items.flatMap((item) => (item.kind === "STEP" ? [item.queueId] : []));
  return ids.length ? query<Row>(
    `select q.id, q."automationId", q."entityType", q."entityId", q.record, q."waitingNodeId", a.name, a.workflow, (a."isActive" and a."deletedAt" is null) as on
       from "AutomationQueue" q join "AutomationV2" a on a.id = q."automationId" and a."tenantId" = q."tenantId"
      where q."tenantId" = $1 and q.id = any($2::text[]) and q.status = 'HELD' order by q."createdAt", q.id${lock ? " for update of q" : ""}`, [tenantId, ids], client) : Promise.resolve([]);
};

const nodesOf = (workflow: any): Array<{ id: string; data?: Row }> => (Array.isArray(workflow?.nodes) ? workflow.nodes : []);
const nodeOf = (row: Row) => nodesOf(row.workflow).find((node) => node.id === row.waitingNodeId)?.data ?? {};

/** Published again since without this step, or with something else in its place. */
export const isGone = (row: Row, item: Pick<StepItem, "step">) => nodeOf(row).type !== item.step;

type Later = { key: string; name: string };
// What is beyond these isn't named, so it is asked for again when its time comes.
const MOST_LATER = 100, MOST_DEEP = 10, MOST_LOOKS = 300;
/**
 * The steps of one run that can still write or call, from where the run waits now: the same Confirm lets them go out.
 * Automations that it starts are looked into as well, as the engine does it: never one that is running already.
 */
async function laterSteps(tenantId: string, run: string, items: StepItem[], rows: ReadonlyMap<string, Row>): Promise<Later[]> {
  const first = items.map((item) => rows.get(item.queueId)).find(Boolean);
  if (!first) return [];
  const waiting = await query<Row>(
    `select a.id, a.name, a.workflow, q."resumeNodeIds" as "from" from "AutomationQueue" q join "AutomationV2" a on a.id = q."automationId" and a."tenantId" = q."tenantId" and a."isActive" and a."deletedAt" is null
      where q."tenantId" = $1 and q."entityType" = $2 and q."entityId" = $3 and q.status = 'PENDING' and q."waitingNodeId" is not null and q.record -> $4 ->> 'run' = $5 order by q."createdAt", q.id`, [tenantId, first.entityType, first.entityId, AI_HOLD, run]);
  const found: Later[] = [], others = new Map<string, Row | null>();
  let looks = 0;
  const walk = async (automation: Row, from: string[], chain: string[]) => {
    const nodes = new Map(nodesOf(automation.workflow).map((node) => [node.id, node.data ?? {}])), edges: Edge[] = Array.isArray(automation.workflow?.edges) ? automation.workflow.edges : [];
    const seen = new Set<string>(from), queue = [...from];
    while (queue.length && found.length < MOST_LATER) {
      const id = queue.shift()!, data = nodes.get(id);
      if (!data) continue;
      if (CONTACT_STEPS.has(String(data.type ?? ""))) found.push({ key: stepKey(automation.id, id, data), name: `${data.label || data.type}${chain.length > 1 ? ` (in “${automation.name || "another automation"}”)` : ""}` });
      const target = data.type === "run_automation" ? String(data.targetAutomationId ?? "") : "";
      if (target && !chain.includes(target) && chain.length < MOST_DEEP && ++looks <= MOST_LOOKS) {
        if (!others.has(target)) others.set(target, await queryOne<Row>(`select id, name, workflow from "AutomationV2" where "tenantId" = $1 and id = $2 and "isActive" and "deletedAt" is null`, [tenantId, target]));
        const other = others.get(target), all = nodesOf(other?.workflow), start = all.find((node) => node.data?.type === "trigger") ?? all[0];
        if (other && start) await walk(other, [start.id], [...chain, target]);
      }
      for (const edge of edges) if (edge.source === id && !seen.has(edge.target)) { seen.add(edge.target); queue.push(edge.target); }
    }
  };
  for (const row of waiting) await walk(row, Array.isArray(row.from) ? row.from : [], [row.id]);
  for (const item of items) {
    const row = item.waits && rows.get(item.queueId);
    if (!row || !row.on) continue;
    const next = (Array.isArray(row.workflow?.edges) ? row.workflow.edges as Edge[] : []).filter((edge) => edge.source === item.nodeId).map((edge) => edge.target);
    await walk({ id: row.automationId, name: row.name, workflow: row.workflow }, [...new Set([...next, ...item.waits!])], [row.automationId]);
  }
  return found;
}

/**
 * Whether this person may not read a message that isn't written yet: the rule for sent ones and for approvals (owner,
 * 27 Dec 2026). Without `merged` the fields are the template's.
 */
export async function mayNotRead(viewer: Viewer, about: { entityType: string; entityId: string }, templateId: string | null, merged: string[] | null): Promise<boolean> {
  const held = heldMessageSql(viewer as never, "asked");
  if (!held) return false;
  const row = await queryOne<{ held: boolean }>(
    `select ${held} as held from (select $1::text as "tenantId", $2::jsonb as payload, $3::text as "entityType", $4::text as "entityId", $5::text as "templateId", null::text as subject, 'COMM_SERVICE'::text as dispatcher, 'INDIVIDUAL'::text as "entryPoint", null::text as "sourceType") asked`,
    [viewer.tenantId, JSON.stringify(merged ? { mergedFields: merged } : {}), about.entityType, about.entityId, templateId]);
  return row?.held !== false;
}

/** `leftOut`: it shows a field that is hidden from this person, so they don't read it and can't confirm it. */
export async function contactOfStep(viewer: Viewer, row: Row, phone: string | null, then: string[]): Promise<RequestContact & { leftOut?: boolean }> {
  const { tenantId } = viewer, data = nodeOf(row), type = String(data.type ?? ""), { [AI_HOLD]: _origin, [ENTRY_HOLD]: _entry, ...record } = (row.record ?? {}) as Row;
  const to = (address: unknown) => { const text = String(address ?? "").trim(); return text ? visibleAddress(viewer as never, text) ?? HIDDEN : "No number or address"; };
  const text = (value: unknown) => hideContactsInText(viewer as never, String(value ?? "").trim()) || null;
  const base = { by: `Automation: ${row.name || "without a name"}`, then };
  if (type === "send_email") {
    const now = usesCurrentValues(row.entityType, row.workflow, record) ? await withCurrentValues(tenantId, row.entityType, row.entityId, record) : record;
    const message = await buildSendStepMessage({ id: viewer.id, tenantId }, row.entityType, now, { id: row.waitingNodeId, ...data }).catch(() => null);
    const channel = words[message?.channel ?? String(data.channel ?? "EMAIL").toUpperCase()] ?? "Message";
    const about = messageRecordOf(row.entityType, row.entityId, now), second = message?.fallback ?? null;
    const leftOut = !!message && ((await mayNotRead(viewer, about, message.template?.id ?? null, message.template ? null : message.mergedFields)) || (!!second && (await mayNotRead(viewer, about, null, second.mergedFields))));
    return {
      ...base, what: message?.template ? `${channel}, template “${message.template.name}”` : channel, to: to(message?.recipient), subject: leftOut ? null : text(message?.subject), text: leftOut ? TEXT_LEFT_OUT : text(message?.body), leftOut,
      fallback: second && { what: words[second.channel] ?? "Message", to: to(second.recipient), text: leftOut ? null : text([second.subject, second.body].filter(Boolean).join("\n")) },
    };
  }
  if (type === WHATSAPP_STEP) {
    const template = await queryOne<{ name: string; category: string; components: TemplateComponent[] | null; variables: unknown }>(`select name, category, components, variables from "WhatsAppTemplate" where "tenantId" = $1 and id = $2`, [tenantId, String(data.templateId ?? "")]);
    // Each blank has its own source; the text here shows the blanks, never what fills them.
    const sources = template ? systemTemplateSources({ components: template.components, category: template.category, variables: stepSettings(data, { ...template, components: template.components ?? [] } as never), legacyBlanks: false } as never) : {};
    const leftOut = campaignValuesFor(viewer as never, Object.fromEntries(Object.keys(sources).map((key) => [key, ""])), sources).hiddenPart;
    return { ...base, leftOut, what: template ? `WhatsApp message, template “${template.name}”` : "WhatsApp message", to: to(phone), text: leftOut ? TEXT_LEFT_OUT : template ? text(renderTemplate(template.components ?? [], {}, template.category).body) : null };
  }
  if (type === "call_with_voice_bot") {
    const bot = await queryOne<{ name: string }>(`select name from "VoiceBot" where "tenantId" = $1 and id = $2`, [tenantId, String(data.botId ?? "")]);
    return { ...base, what: bot ? `Call by the voice bot ${bot.name}` : "Call by a voice bot", to: to(phone) };
  }
  if (row.entityType === "CASE") {
    const about = await queryOne<Row>(`select "requesterEmail", "requesterPhone" from "Case" where "tenantId" = $1 and id = $2`, [tenantId, row.entityId]);
    if (type === "apply_case_macro") {
      const macro = await queryOne<{ name: string; channel: string | null; body: string | null }>(`select name, channel, "bodyTemplate" as body from "CaseMacro" where "tenantId" = $1 and id = $2`, [tenantId, String(data.macroId ?? "")]);
      return { ...base, what: macro ? `Case macro “${macro.name}”` : "Case macro", to: to(macro?.channel === "EMAIL" || !macro?.channel ? about?.requesterEmail : about?.requesterPhone), text: text(macro?.body) };
    }
    if (type === "close_case") return { ...base, what: "The case is closed, and the CRM may ask for a rating", to: to(about?.requesterEmail || about?.requesterPhone) };
    const channel = String(data.channel ?? "EMAIL").toUpperCase();
    return { ...base, what: `${words[channel] ?? "Message"} about the case`, to: to(channel === "EMAIL" ? about?.requesterEmail : about?.requesterPhone), text: text(data.body) };
  }
  return { ...base, what: "A new stage, which the portal tells the applicant", to: to(phone) };
}

/**
 * Whether this step's message can show a field that is hidden from this person, for any record like `row`'s (the same
 * kind, and type of opportunity). Asked once for many. True wherever contactOfStep says `leftOut`, and also for a field
 * that a single record happens not to have: then the message waits for somebody else.
 */
export async function stepHidesFrom(viewer: Viewer, row: Row): Promise<boolean> {
  const data = nodeOf(row);
  if (data.type === WHATSAPP_STEP) return !!(await contactOfStep(viewer, row, null, [])).leftOut;
  if (data.type !== "send_email") return false;
  const record = (row.record ?? {}) as Row, { entityType } = row, about = messageRecordOf(entityType, row.entityId, record), templateId = sendStepTemplateId(data) || null;
  const fields = mergedTokenFields([...(templateId ? [] : [data.subject, data.message ?? data.body]), data.fallbackSubject, data.fallbackMessage]);
  // The owner may be the opportunity's.
  const hasOpportunity = entityType === "OPPORTUNITY" || (entityType !== "APPLICATION" && usesCurrentValues(entityType, row.workflow, record) && (!!record.opportunityId || isPortalRecord(record)));
  if (hasOpportunity && fields.some((field) => field.startsWith("owner."))) fields.push("opportunity.ownerId");
  return (await mayNotRead(viewer, about, null, fields)) || (!!templateId && (await mayNotRead(viewer, about, templateId, null)));
}

/** The voice bot that calls new enquiries from this source, as voice-bot-calls.ts picks it. */
export async function enquiryBot(tenantId: string, source: unknown): Promise<{ id: string; name: string } | null> {
  const key = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (!key || key === "voice bot (inbound)") return null;
  const { voiceBotsOnFor } = await import("@/lib/server/voice-bot-calls");
  if (!(await voiceBotsOnFor(tenantId))) return null;
  return queryOne<{ id: string; name: string }>(
    `select id, name from "VoiceBot" where "tenantId" = $1 and status = 'LIVE' and "archivedAt" is null and coalesce((config -> 'enquiryCalls' ->> 'enabled')::boolean, false)
        and exists (select 1 from jsonb_array_elements_text(coalesce(config -> 'enquiryCalls' -> 'sources', '[]'::jsonb)) as item where lower(trim(item)) = $2) order by lower(name) limit 1`, [tenantId, key]);
}

/** True: the bot's call to this new lead waits for a person, or may not be made at all. Nothing is queued then. */
export async function holdEnquiryCall(tenantId: string, lead: { id: string; source?: unknown }): Promise<boolean> {
  const origin = await contactWaitsFor(tenantId);
  if (!origin) return false;
  try {
    if (!(await enquiryBot(tenantId, lead.source))) return true;
    const asked = await withTransaction({ id: "", tenantId }, (tx) => askPerson(tenantId, { ...origin, run: undefined }, { recordType: "LEAD", recordId: lead.id }, () => ({ kind: "BOT_CALL", leadId: lead.id }), tx));
    if (typeof asked === "object") await asked.tell();
  } catch (error) {
    logEvent("error", "AI_CONTACT_HOLD_FAILED", { tenantId, leadId: lead.id, error: errorDetail(error) });
  }
  return true;
}

// ---- What the person sees ----------------------------------------------------------------------------------

/** The person or record it is about, with the viewer's own eyes. Null: it isn't theirs to open. */
async function aboutOf(viewer: Viewer, payload: HeldPayload): Promise<{ name: string; phone: string | null; source: unknown; href: string } | null> {
  const { recordType, recordId } = payload, { tenantId } = viewer;
  try { await assertCanOpen(viewer as never, recordType as never, recordId); } catch { return null; }
  const href = recordLink(recordType.toLowerCase() as LinkedRecord, recordId);
  if (recordType !== "LEAD") {
    const row = await queryOne<{ name: string }>(recordType === "CASE" ? `select '#' || "caseNumber" || ' ' || subject as name from "Case" where "tenantId" = $1 and id = $2` : recordType === "TASK" ? `select title as name from "Task" where "tenantId" = $1 and id = $2` : `select $2::text as name where $1::text is not null`, [tenantId, recordId]);
    return { name: recordType === "CASE" || recordType === "TASK" ? hideContactsInText(viewer as never, row?.name ?? "") || "a record" : "a record", phone: null, source: null, href };
  }
  const lead = await queryOne<Row>(`select name, phone, source from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, recordId]);
  return lead ? { name: isFieldHidden(viewer as never, "leads", "name") ? "a lead" : hideContactsInText(viewer as never, lead.name) || "Unnamed lead", phone: lead.phone, source: lead.source, href } : null;
}

/** What the person sees. `named`: the steps a Confirm of it is for. `mayDecide`: false when they can't open the record or can't read one of the messages: they may only reject it. */
async function lookAtContact(viewer: Viewer, raw: Row): Promise<{ view: RequestView; mayDecide: boolean; named: string[] }> {
  const payload = raw as HeldPayload, { tenantId } = viewer;
  const about = payload.recordType !== "LEAD" || canUseModule(viewer as never, "leads", "read") ? await aboutOf(viewer, payload) : null;
  if (!about) return { mayDecide: false, named: [], view: { summary: "Contact after an AI change", facts: [], records: [], warnings: [], blocked: "You can't open this record, so you can't confirm contact with it. You can reject it, or leave it to a workspace admin.", confirmLabel: "Confirm" } };
  const rows = new Map((await heldRows(tenantId, payload.items)).map((row) => [row.id, row])), contacts: RequestContact[] = [];
  const runs = new Set<string>(), named: string[] = [];
  let isOff = false, isTakenOut = false, calls = 0, isLeftOut = false;
  const to = about.phone ? visibleAddress(viewer as never, about.phone) ?? HIDDEN : "No phone number";
  for (const item of payload.items) {
    if (item.kind === "FIRST_CALL") { contacts.push({ what: "Phone call to a new lead", to, by: "First calls: the first rule that fits" }); calls++; continue; }
    if (item.kind === "BOT_CALL") {
      const bot = await enquiryBot(tenantId, about.source);
      if (bot) { contacts.push({ what: `Call by the voice bot ${bot.name}`, to, by: "The voice bot that calls new enquiries" }); calls++; }
      continue;
    }
    // Taken back in the meantime, for example because the person left the journey.
    const row = rows.get(item.queueId);
    if (!row) continue;
    // Only waits for such a message.
    if (item.step === WAIT_FOR_ENGAGEMENT_NODE) continue;
    if (!row.on) { isOff = true; continue; }
    if (isGone(row, item)) { isTakenOut = true; continue; }
    if (nodeOf(row).type === "call_with_voice_bot") calls++;
    // What the run may still send is said once, with its first message.
    const { run } = item, later = !run || runs.has(run) ? [] : await laterSteps(tenantId, run, payload.items.filter((other): other is StepItem => other.kind === "STEP" && other.run === run), rows);
    if (run) runs.add(run);
    named.push(stepKey(item.automationId, item.nodeId, nodeOf(row)), ...later.map((step) => step.key));
    const { leftOut, ...contact } = await contactOfStep(viewer, row, about.phone, later.map((step) => step.name));
    if (leftOut) isLeftOut = true;
    contacts.push(contact);
  }
  const messages = contacts.length - calls;
  return {
    mayDecide: !isLeftOut, named: [...new Set(named)],
    view: {
      summary: `Contact after an AI change: ${about.name}`,
      facts: [{ label: "When you confirm", value: "It goes out within a few minutes, if calling hours, “Do not contact” and your limits allow it then." }],
      contacts, records: [{ id: payload.recordId, name: about.name, href: about.href }],
      warnings: [
        ...(isOff ? ["One of the automations was switched off or archived since. Its message isn't sent."] : []),
        ...(isTakenOut && contacts.length ? ["Another step was taken out of its automation since. Nothing will be sent for it."] : []),
      ],
      blocked: !contacts.length ? (isTakenOut ? TAKEN_OUT : "Nothing waits here any more.") : isLeftOut ? "A message shows a field that is hidden from you, so you can only reject it. A workspace admin who may see the field can confirm it." : null,
      confirmLabel: !calls ? (messages > 1 ? "Send messages" : "Send message") : !messages ? (calls > 1 ? "Start calls" : "Start call") : "Send and call",
    },
  };
}
export const previewHeldContact = (viewer: Viewer, raw: Row) => lookAtContact(viewer, raw);

const ADMINS_SQL = `select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`;
async function canDecide(tenantId: string, userId: string, payload: HeldPayload): Promise<boolean> {
  const user = await getActingUserById(userId);
  return !!user && user.tenantId === tenantId && !user.deletedAt && (user.status ?? "ACTIVE") === "ACTIVE" && (await lookAtContact({ ...user, tenantId } as Viewer, payload)).mayDecide;
}

/**
 * Who decides, looked at once the work that asked is saved and again in every round of `mcp.upkeep`: the person it was
 * asked of, and when they can't open the record or read a message, the workspace's admins as well, with a whole day for
 * it. They are told once. True: it went to the admins now.
 */
export async function settleWhoDecides(tenantId: string, requestId: string, isNew: boolean): Promise<boolean> {
  return runInWorkspace(tenantId, async () => {
    const row = await queryOne<{ payload: HeldPayload; confirmer: string }>(`select "payload", "confirmerUserId" as confirmer from "McpActionRequest" where "tenantId" = $1 and id = $2 and "tool" = $3 and "state" = 'WAITING' and "result" is null`, [tenantId, requestId, HELD_CONTACT]);
    if (!row) return false;
    // One message for a handful of changes in a row; the count in the menu has them all.
    const toldJustNow = async (which: string, values: unknown[]) => !!(await queryOne(`select 1 as yes from "McpActionRequest" where "tenantId" = $1 and "tool" = $2 and id <> $3 and "createdAt" > now() - interval '10 minutes' and ${which} limit 1`, [tenantId, HELD_CONTACT, requestId, ...values]));
    if (await canDecide(tenantId, row.confirmer, row.payload)) {
      if (isNew && !(await toldJustNow(`"confirmerUserId" = $4 and "result" is null`, [row.confirmer]))) await tellOfContact(tenantId, requestId, row.payload.from, [row.confirmer], false);
      return false;
    }
    const given = await execute(`update "McpActionRequest" set "result" = '{"forAdmins":true}'::jsonb, "expiresAt" = greatest("expiresAt", now() + make_interval(hours => $3)) where "tenantId" = $1 and id = $2 and "state" = 'WAITING' and "result" is null`, [tenantId, requestId, REQUEST_HOURS]);
    if (!given) return false;
    if (await toldJustNow(`"result" ->> 'forAdmins' = 'true'`, [])) return true;
    const admins = await query<{ id: string }>(`${ADMINS_SQL} and u.id <> $2`, [tenantId, row.confirmer]);
    await tellOfContact(tenantId, requestId, row.payload.from, admins.map((admin) => admin.id), true);
    return true;
  });
}

/** For the round of `mcp.upkeep`, before anything expires: access can be lost after the request was made. */
export async function giveToAdmins(): Promise<number> {
  const open = await queryAsSystem<{ id: string; tenantId: string }>(`select id, "tenantId" from "McpActionRequest" where "tool" = $1 and "state" = 'WAITING' and "result" is null order by "expiresAt" limit 1000`, [HELD_CONTACT]);
  let given = 0;
  for (const { id, tenantId } of open) if (await settleWhoDecides(tenantId, id, false).catch((error) => { logEvent("error", "AI_CONTACT_WHO_FAILED", { tenantId, requestId: id, error: errorDetail(error) }); return false; })) given++;
  return given;
}

/** For the same round, just before requests expire: one that nobody in the workspace could have confirmed is closed here, and the admins hear of it once. */
export async function closeUnreadContact(): Promise<number> {
  const over = await queryAsSystem<{ id: string; tenantId: string; payload: HeldPayload; confirmer: string }>(`select id, "tenantId", "payload", "confirmerUserId" as confirmer from "McpActionRequest" where "tool" = $1 and "state" = 'WAITING' and "expiresAt" <= now() and "result" ->> 'forAdmins' = 'true' order by "expiresAt" limit 500`, [HELD_CONTACT]);
  const closed = new Map<string, number>();
  for (const { id, tenantId, payload, confirmer } of over) {
    await runInWorkspace(tenantId, async () => {
      // A lead that was deleted since is nobody's to open, and nothing to hear of.
      if (payload.recordType === "LEAD" && !(await queryOne(`select id from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, payload.recordId]))) return;
      for (const userId of [confirmer, ...(await query<{ id: string }>(ADMINS_SQL, [tenantId])).map((admin) => admin.id)]) if (await canDecide(tenantId, userId, payload)) return;
      if (await execute(`update "McpActionRequest" set "state" = 'EXPIRED' where "tenantId" = $1 and id = $2 and "state" = 'WAITING' and "expiresAt" <= now()`, [tenantId, id])) closed.set(tenantId, (closed.get(tenantId) ?? 0) + 1);
    }).catch((error) => logEvent("error", "AI_CONTACT_UNREAD_FAILED", { tenantId, requestId: id, error: errorDetail(error) }));
  }
  for (const [tenantId, count] of closed) {
    await runInWorkspace(tenantId, async () => {
      for (const admin of await query<{ id: string }>(ADMINS_SQL, [tenantId])) {
        await createUserNotification({
          tenantId, userId: admin.id, category: "INTEGRATIONS", title: "Contact after an AI change wasn't sent",
          message: `${count === 1 ? "A request" : `${count} requests`} to confirm a message or call after an AI app's change ran out, because nobody in the workspace may open the record or read the message. Nothing was sent and nobody was called. It needs an admin who can open the record and see all its fields.`,
          data: { event: "MCP_REQUEST_UNREAD" },
        }).catch(() => undefined);
      }
    }).catch((error) => logEvent("error", "AI_CONTACT_UNREAD_FAILED", { tenantId, error: errorDetail(error) }));
  }
  return [...closed.values()].reduce((sum, count) => sum + count, 0);
}

// ---- What the decision does --------------------------------------------------------------------------------

/** Says in the history of the run what came of the step that waited. The run is over when nothing else of it waits. */
export async function settleStep(tx: Queryable, tenantId: string, row: Row, step: { status: "COMPLETED" | "DECLINED"; result: string }) {
  const runs = await query<{ id: string; log: { steps?: Row[] } }>(
    `select id, "executionLog" as log from "AutomationExecution" where "tenantId" = $1 and "automationId" = $2 and "entityType" = $3 and "entityId" = $4 and "executionLog" -> 'steps' @> $5::jsonb for update`,
    [tenantId, row.automationId, row.entityType, row.entityId, JSON.stringify([{ heldStep: row.id }])], tx);
  for (const run of runs) {
    const steps = (run.log.steps ?? []).map((entry) => (entry.heldStep === row.id ? { ...entry, ...step } : entry)), isOver = !steps.some((entry) => entry.status === "WAITING");
    // A run that is still on (a slow webhook) ends by itself.
    await execute(`update "AutomationExecution" set "executionLog" = $3::jsonb, status = case when $4 and status = 'WAITING' then 'COMPLETED' else status end, "completedAt" = case when $4 and status = 'WAITING' then now() else "completedAt" end where "tenantId" = $1 and id = $2`,
      [tenantId, run.id, jsonbParam({ ...run.log, steps }), isOver], tx);
  }
}

/** The held step isn't done. A run that waited for its result goes on as if there was none. */
export async function dropStep(tx: Queryable, tenantId: string, row: Row, item: Pick<StepItem, "step" | "waits">, why: string, result: string, code = `AI_CONTACT_${why}`) {
  if (row.on && item.waits?.length) {
    await execute(`update "AutomationQueue" set status = 'PENDING', "runAt" = now(), "resumeNodeIds" = $3::jsonb, record = record || $4::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, row.id, jsonbParam(item.waits), JSON.stringify(item.step === "call_with_voice_bot" ? { voiceBotCall: { ...DECLINED_BOT_CALL, botId: nodeOf(row).botId ?? null } } : {})], tx);
  } else await execute(`update "AutomationQueue" set status = 'CANCELLED', "lastError" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, row.id, code], tx);
  await settleStep(tx, tenantId, row, { status: "DECLINED", result });
}

/** The held steps whose rows still wait, in the order they were asked. */
async function heldSteps(tenantId: string, items: HeldItem[], tx: Queryable): Promise<Array<{ row: Row; item: StepItem }>> {
  const rows = new Map((await heldRows(tenantId, items, tx, true)).map((row) => [row.id, row]));
  return items.flatMap((item) => { const row = item.kind === "STEP" && rows.get(item.queueId); return row ? [{ row, item: item as StepItem }] : []; });
}

/** Confirm. Every held step is done from its own row, once: a row that is no longer HELD is left alone. */
export async function confirmHeldContact(tenantId: string, raw: Row): Promise<{ message: string }> {
  const { items } = raw as HeldPayload;
  let going = await withTransaction({ id: "", tenantId }, async (tx) => {
    let count = 0;
    for (const { row, item } of await heldSteps(tenantId, items, tx)) {
      if (item.step !== WAIT_FOR_ENGAGEMENT_NODE && isGone(row, item)) { await dropStep(tx, tenantId, row, item, "TAKEN_OUT", "This step was taken out of the automation"); continue; }
      const origin = { ...row.record[AI_HOLD], ...(item.waits ? { waits: true } : { only: true }) };
      await execute(`update "AutomationQueue" set status = 'PENDING', "runAt" = now() + make_interval(secs => $3::float8 / 1000), record = record || $4::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'HELD'`, [tenantId, row.id, count++, JSON.stringify({ [AI_HOLD]: origin })], tx);
      await settleStep(tx, tenantId, row, { status: "COMPLETED", result: "A person confirmed it" });
    }
    return count;
  });
  for (const item of items) {
    if (item.kind === "FIRST_CALL") {
      const { startFirstCall } = await import("@/lib/server/first-call/start");
      if (await startFirstCall(tenantId, { start: item.start, leadId: item.leadId, opportunityId: item.opportunityId })) going++;
    } else if (item.kind === "BOT_CALL") {
      const { queueEnquiryVoiceBotCall } = await import("@/lib/server/voice-bot-calls");
      const lead = await queryOne<{ id: string; source: string | null }>(`select id, source from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, item.leadId]);
      if (lead && (await queueEnquiryVoiceBotCall(tenantId, lead))?.callId) going++;
    }
  }
  if (!going) throw new ToolError("Nothing was sent or called: what waited here is no longer there.");
  return { message: "Confirmed. It goes out within a few minutes, if calling hours, “Do not contact” and the limits allow it. The automation's run history shows what became of it." };
}

/** Rejected, or nobody decided in time. The held steps are dropped; a run that waited for the result goes on as if there was none. */
export async function endHeldContact(tenantId: string, requestId: string, why: "DECLINED" | "EXPIRED"): Promise<void> {
  const result = why === "DECLINED" ? "A person declined it" : "Nobody confirmed it in time";
  await withTransaction({ id: "", tenantId }, async (tx) => {
    const request = await queryOne<{ payload: HeldPayload }>(`select "payload" from "McpActionRequest" where "tenantId" = $1 and id = $2 and "tool" = $3`, [tenantId, requestId, HELD_CONTACT], tx);
    for (const { row, item } of await heldSteps(tenantId, request?.payload.items ?? [], tx)) await dropStep(tx, tenantId, row, item, why, result);
  });
}

/** For the round of `mcp.upkeep`: whatever still waits behind a request that is over. Nothing of it was sent. */
export async function endOldHeldContact(): Promise<number> {
  const over = await queryAsSystem<{ id: string; tenantId: string; state: string }>(
    `select distinct r.id, r."tenantId", r."state" from "AutomationQueue" q join "McpActionRequest" r on r."tenantId" = q."tenantId" and r."tool" = $1 and r."state" in ('REJECTED', 'EXPIRED', 'FAILED') and r."payload" -> 'items' @> jsonb_build_array(jsonb_build_object('queueId', q.id))
      where q.status = 'HELD' limit 500`, [HELD_CONTACT]);
  for (const { id, tenantId, state } of over) await runInWorkspace(tenantId, () => endHeldContact(tenantId, id, state === "EXPIRED" ? "EXPIRED" : "DECLINED")).catch((error) => logEvent("error", "AI_CONTACT_END_FAILED", { tenantId, requestId: id, error: errorDetail(error) }));
  return over.length;
}
