import type { Queryable } from "@/lib/db/query";
import { stepSettings, WHATSAPP_STEP, whatsAppStepProblem, withPortalWords, type WhatsAppStepProblem } from "@/lib/whatsapp/automation-step";
import { nextQuietHoursExit } from "@/lib/server/communications";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { canUseModule } from "@/lib/module-access";
import { inTenant, WhatsAppError, whatsAppState, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openChatWithLead } from "@/lib/server/whatsapp/conversations";
import { storeMessage } from "@/lib/server/whatsapp/messages";
import { offerHasEnded, systemTemplateSources, systemTemplateValues } from "@/lib/server/whatsapp/blanks";
import { numberPerson } from "@/lib/server/whatsapp/numbers";
import { loadTemplate, settingsForBrowser, TEMPLATE_COLUMNS, type TemplateRow } from "@/lib/server/whatsapp/templates";
import { blankRules, idList, mayStartFrom, templateOnNumber } from "@/lib/whatsapp/blanks";
import { FLOW_NOTE, hasFlowButton, isLoginCodeTemplate, templateBlockedReason, templateFields } from "@/lib/whatsapp/templates";
import { liveLead } from "@/lib/server/live-lead";

// The automation step "Send WhatsApp Template". It stores the message inside the run's transaction, so a
// run that rolls back sends nothing; the worker sends it within seconds of the commit.

export class AutomationWhatsAppStepInvalidError extends Error {
  constructor(readonly nodeId: string, readonly problem: WhatsAppStepProblem) {
    super(`AUTOMATION_WHATSAPP_STEP_INVALID:${problem}`);
    this.name = "AutomationWhatsAppStepInvalidError";
  }
}

const NUMBERS = `from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE' where n."tenantId" = $1 and n."isActive"`;

/**
 * Checked when a workflow goes live; a draft can be incomplete. Only a workspace admin can put an
 * automation live, and an admin may use every number, so a number's teams (W16) need no check here.
 * `triggerType`: what starts it; the portal's details fit only a trigger that has them.
 */
export async function assertWhatsAppStepsValid(tenantId: string | null, workflow: unknown, client: Queryable, triggerType?: unknown) {
  const nodes = (workflow as { nodes?: Array<{ id?: unknown; data?: Record<string, unknown> }> } | null)?.nodes;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const data = node?.data ?? {};
    if (data.type !== WHATSAPP_STEP) continue;
    const refuse = (problem: WhatsAppStepProblem) => { throw new AutomationWhatsAppStepInvalidError(String(node.id ?? ""), problem); };
    if (!tenantId || (await whatsAppState(client, tenantId)) === "OFF") return refuse("WHATSAPP_OFF");
    const template = data.templateId ? (await client.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, String(data.templateId)])).rows[0] ?? null : null;
    const problem = whatsAppStepProblem(data, template, triggerType);
    if (problem) return refuse(problem);
    const numbers = (await client.query<{ id: string; connectionId: string }>(`select n.id, n."connectionId" ${NUMBERS} and n."connectionId" = $2 and ($3::text is null or n.id = $3)`, [tenantId, template!.connectionId, data.numberId ? String(data.numberId) : null])).rows;
    if (!numbers.length) return refuse("NUMBER_UNAVAILABLE");
    // An admin can limit a template to some of its account's numbers (W14).
    if (!numbers.some((number) => templateOnNumber(template!, number))) return refuse("TEMPLATE_NOT_ON_NUMBER");
  }
}

export type TemplateStepResult = { sent: true; template: string } | { sent: false; reason: string } | { until: Date };

/** Sends the step's template to a lead. A refusal (Do not WhatsApp, no phone, an empty blank) is the step's result, not a failed run. */
/**
 * `opportunityId`: the opportunity the automation runs on; its opportunity blanks read that one (W13).
 * `portal`: the words of the portal's details, when a portal started the automation.
 */
export async function sendTemplateStep(tx: Queryable, input: { tenantId: string; leadId: string | null; opportunityId?: string | null; portal?: Record<string, string> | null; data: Record<string, unknown>; idempotencyKey: string }): Promise<TemplateStepResult> {
  const { tenantId, leadId } = input, data = withPortalWords(input.data, input.portal ?? {});
  if (!leadId) return { sent: false, reason: "This record has no lead." };
  // A login code is wanted now, whatever the hour: it never waits for the morning (W15).
  const kind = (await tx.query<{ category: string; components: TemplateRow["components"] }>(`select category, components from public."WhatsAppTemplate" where "tenantId" = $1 and id = $2`, [tenantId, String(data.templateId ?? "")])).rows[0];
  const loginCode = !!kind && isLoginCodeTemplate(kind);
  if (data.anyTime !== true && !loginCode) {
    const until = nextQuietHoursExit(new Date(), {}, await getTenantTimeZone(tenantId, tx));
    if (until) return { until };
  }
  // Undone as a whole when the message is refused, so no empty chat is left behind.
  await tx.query("savepoint whatsapp_step");
  try {
    if ((await whatsAppState(tx, tenantId)) === "OFF") throw new WhatsAppError("WHATSAPP_OFF");
    const template = await loadTemplate(tx, tenantId, String(data.templateId ?? ""));
    const lead = (await tx.query<Record<string, unknown> & { id: string; ownerTeamId: string | null }>(
      `select l.*, u.name as "ownerName", u."teamId"::text as "ownerTeamId" from "Lead" l left join "User" u on u.id = l."ownerId" and u."tenantId" = l."tenantId" where l."tenantId" = $1 and l.id = $2 and ${liveLead("l")}`, [tenantId, leadId])).rows[0];
    if (!lead) throw new WhatsAppError("LEAD_NOT_FOUND");
    // The number chosen in the step, when one was chosen. Otherwise the number the lead already chats with,
    // then the workspace's default; only numbers this template may be sent from (W14). A team's default
    // number is for the chats people start, not for automations (owner, 26 Dec 2026).
    const numbers = (await tx.query<{ id: string; connectionId: string }>(
      `select n.id, n."connectionId" ${NUMBERS} and n."connectionId" = $2 and ($3::text is null or n.id = $3)
        order by (select max(x."lastMessageAt") from public."WhatsAppConversation" x where x."tenantId" = $1 and x."numberId" = n.id and x."leadId" = $4) desc nulls last, n."isDefault" desc, n.id`,
      [tenantId, template.connectionId, data.numberId ? String(data.numberId) : null, leadId])).rows;
    const number = numbers.find((item) => templateOnNumber(template, item));
    if (!number) throw new WhatsAppError(numbers.length ? "TEMPLATE_NOT_ON_NUMBER" : "CONNECTION_OFF");
    // The step's own choices fill the blanks (an admin made them in the step); a campaign or an automation
    // never asks anyone. On a lead, opportunity blanks read its open opportunity changed most recently.
    // A heading's file or place and an offer's end are the template's own defaults (W15); the step chooses the words.
    const settings = { components: template.components, category: template.category, variables: stepSettings(data, template), legacyBlanks: false };
    if (await offerHasEnded(tx, tenantId, settings)) throw new WhatsAppError("OFFER_ENDED");
    const values = (await systemTemplateValues(tx, tenantId, settings,
      { leads: [lead], opportunities: input.opportunityId ? new Map([[leadId, input.opportunityId]]) : "LATEST_OPEN" })).get(leadId) ?? {};
    const conversation = await openChatWithLead(tx, tenantId, leadId, number.id);
    await storeMessage(tx, conversation, { source: "AUTOMATION", sentBy: null, idempotencyKey: input.idempotencyKey, kind: "TEMPLATE", template, values, sources: systemTemplateSources(settings), opportunityId: input.opportunityId ?? null });
    await tx.query("release savepoint whatsapp_step");
    return { sent: true, template: template.name };
  } catch (error) {
    if (!(error instanceof WhatsAppError)) throw error;
    await tx.query("rollback to savepoint whatsapp_step");
    await tx.query("release savepoint whatsapp_step");
    // Never the value: a login code is not written into a run's history.
    return { sent: false, reason: error.code === "FIELDS_REQUIRED" ? (loginCode ? "This lead has no login code in the field the step reads." : "A blank of the template has no value on this lead.") : error.userMessage };
  }
}

/** What the automation builder offers: templates that can be sent, and the numbers to send from. */
export async function listTemplatesForAutomations(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    if (!user.tenantId || user.isPartner || !canUseModule(user as never, "automations", "write")) throw new WhatsAppError("NOT_ALLOWED");
    if ((await whatsAppState(tx, user.tenantId)) === "OFF") throw new WhatsAppError("WHATSAPP_OFF");
    const templates = (await tx.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t join public."WhatsAppConnection" c on c.id = t."connectionId" and c.status = 'ACTIVE' where t."tenantId" = $1 and not t."isHidden" and t.status = 'APPROVED' order by t.name, t.language`, [user.tenantId])).rows;
    // Someone who isn't an admin chooses only among the numbers their team may use (W16).
    const person = numberPerson(user);
    const numbers = (await tx.query<{ id: string; connectionId: string; displayPhone: string; verifiedName: string | null; teamIds: unknown }>(
      `select n.id, n."connectionId", n."displayPhone", n."verifiedName", n."teamIds" ${NUMBERS} order by n."isDefault" desc, n."displayPhone"`, [user.tenantId])).rows
      .filter((row) => mayStartFrom(person, { teamIds: idList(row.teamIds) })).map((row) => ({ id: row.id, connectionId: row.connectionId, displayPhone: row.displayPhone, verifiedName: row.verifiedName }));
    return {
      templates: templates.filter((row) => !templateBlockedReason(row, "automation")).map((row) => ({
        id: row.id, connectionId: row.connectionId, name: row.name, language: row.language, category: row.category, status: row.status, components: row.components, variables: settingsForBrowser(row.variables), fields: templateFields(row.components, row.category),
        /** A login-code template: the step supplies the code, and it is sent at any hour (W15). */
        loginCode: isLoginCodeTemplate(row),
        /** A heading's file or place, or an offer's end, that has no default yet: the step can't go live until an admin sets it. */
        notSetUp: blankRules(row).filter((rule) => (rule.kind === "file" || rule.kind === "location" || rule.kind === "expiry") && !rule.hasDefault).map((rule) => rule.label),
        note: hasFlowButton(row.components) ? FLOW_NOTE : null,
        /** The numbers it may be sent from; null for every number of its account (W14). */
        numberIds: idList(row.numberIds),
      })),
      numbers,
    };
  });
}
