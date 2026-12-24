import type { Queryable } from "@/lib/db/query";
import { displayPhone } from "@/lib/phone-client";
import { stepVariables, WHATSAPP_STEP, whatsAppStepProblem, type WhatsAppStepProblem } from "@/lib/whatsapp/automation-step";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { nextQuietHoursExit } from "@/lib/server/communications";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { canUseModule } from "@/lib/module-access";
import { inTenant, WhatsAppError, whatsAppState, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openChatWithLead } from "@/lib/server/whatsapp/conversations";
import { storeMessage } from "@/lib/server/whatsapp/messages";
import { loadTemplate, TEMPLATE_COLUMNS, templateValues, type TemplateRow } from "@/lib/server/whatsapp/templates";
import { templateBlockedReason, templateFields } from "@/lib/whatsapp/templates";

// The automation step "Send WhatsApp Template". It stores the message inside the run's transaction, so a
// run that rolls back sends nothing; the worker sends it within seconds of the commit.

export class AutomationWhatsAppStepInvalidError extends Error {
  constructor(readonly nodeId: string, readonly problem: WhatsAppStepProblem) {
    super(`AUTOMATION_WHATSAPP_STEP_INVALID:${problem}`);
    this.name = "AutomationWhatsAppStepInvalidError";
  }
}

const NUMBERS = `from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE' where n."tenantId" = $1 and n."isActive"`;

/** Checked when a workflow goes live; a draft can be incomplete. */
export async function assertWhatsAppStepsValid(tenantId: string | null, workflow: unknown, client: Queryable) {
  const nodes = (workflow as { nodes?: Array<{ id?: unknown; data?: Record<string, unknown> }> } | null)?.nodes;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const data = node?.data ?? {};
    if (data.type !== WHATSAPP_STEP) continue;
    const refuse = (problem: WhatsAppStepProblem) => { throw new AutomationWhatsAppStepInvalidError(String(node.id ?? ""), problem); };
    if (!tenantId || (await whatsAppState(client, tenantId)) === "OFF") return refuse("WHATSAPP_OFF");
    const template = data.templateId ? (await client.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, String(data.templateId)])).rows[0] ?? null : null;
    const problem = whatsAppStepProblem(data, template);
    if (problem) return refuse(problem);
    const number = (await client.query(`select 1 ${NUMBERS} and n."connectionId" = $2 and ($3::text is null or n.id = $3) limit 1`, [tenantId, template!.connectionId, data.numberId ? String(data.numberId) : null])).rows[0];
    if (!number) return refuse("NUMBER_UNAVAILABLE");
  }
}

export type TemplateStepResult = { sent: true; template: string } | { sent: false; reason: string } | { until: Date };

/** Sends the step's template to a lead. A refusal (Do not WhatsApp, no phone, an empty blank) is the step's result, not a failed run. */
export async function sendTemplateStep(tx: Queryable, input: { tenantId: string; leadId: string | null; data: Record<string, unknown>; idempotencyKey: string }): Promise<TemplateStepResult> {
  const { tenantId, leadId, data } = input;
  if (!leadId) return { sent: false, reason: "This record has no lead." };
  if (data.anyTime !== true) {
    const until = nextQuietHoursExit(new Date(), {}, await getTenantTimeZone(tenantId, tx));
    if (until) return { until };
  }
  // Undone as a whole when the message is refused, so no empty chat is left behind.
  await tx.query("savepoint whatsapp_step");
  try {
    if ((await whatsAppState(tx, tenantId)) === "OFF") throw new WhatsAppError("WHATSAPP_OFF");
    const template = await loadTemplate(tx, tenantId, String(data.templateId ?? ""));
    const lead = (await tx.query<Record<string, unknown>>(
      `select l.*, u.name as "ownerName" from "Lead" l left join "User" u on u.id = l."ownerId" and u."tenantId" = l."tenantId" where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`, [tenantId, leadId])).rows[0];
    if (!lead) throw new WhatsAppError("LEAD_NOT_FOUND");
    const customFields = (await loadCustomFieldValues(tenantId, "LEAD", [leadId], tx)).get(leadId) ?? {};
    // The number the lead already chats with comes first, then the workspace's default.
    const number = (await tx.query<{ id: string }>(
      `select n.id ${NUMBERS} and n."connectionId" = $2 and ($3::text is null or n.id = $3)
        order by (select max(x."lastMessageAt") from public."WhatsAppConversation" x where x."tenantId" = $1 and x."numberId" = n.id and x."leadId" = $4) desc nulls last, n."isDefault" desc, n.id limit 1`,
      [tenantId, template.connectionId, data.numberId ? String(data.numberId) : null, leadId])).rows[0];
    if (!number) throw new WhatsAppError("CONNECTION_OFF");
    const { phoneDisplayFormat } = await getTenantPhoneSettings(tenantId, tx);
    const values = templateValues(stepVariables(data), { ...lead, customFields }, lead.phone ? displayPhone(String(lead.phone), phoneDisplayFormat) : "");
    const conversation = await openChatWithLead(tx, tenantId, leadId, number.id);
    await storeMessage(tx, conversation, { source: "AUTOMATION", sentBy: null, idempotencyKey: input.idempotencyKey, kind: "TEMPLATE", template, values });
    await tx.query("release savepoint whatsapp_step");
    return { sent: true, template: template.name };
  } catch (error) {
    if (!(error instanceof WhatsAppError)) throw error;
    await tx.query("rollback to savepoint whatsapp_step");
    await tx.query("release savepoint whatsapp_step");
    return { sent: false, reason: error.code === "FIELDS_REQUIRED" ? "A blank of the template has no value on this lead." : error.userMessage };
  }
}

/** What the automation builder offers: templates that can be sent, and the numbers to send from. */
export async function listTemplatesForAutomations(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    if (!user.tenantId || user.isPartner || !canUseModule(user as never, "automations", "write")) throw new WhatsAppError("NOT_ALLOWED");
    if ((await whatsAppState(tx, user.tenantId)) === "OFF") throw new WhatsAppError("WHATSAPP_OFF");
    const templates = (await tx.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t join public."WhatsAppConnection" c on c.id = t."connectionId" and c.status = 'ACTIVE' where t."tenantId" = $1 and not t."isHidden" and t.status = 'APPROVED' order by t.name, t.language`, [user.tenantId])).rows;
    const numbers = (await tx.query(`select n.id, n."connectionId", n."displayPhone", n."verifiedName" ${NUMBERS} order by n."isDefault" desc, n."displayPhone"`, [user.tenantId])).rows;
    return {
      templates: templates.filter((row) => !templateBlockedReason(row)).map((row) => ({ id: row.id, connectionId: row.connectionId, name: row.name, language: row.language, category: row.category, status: row.status, components: row.components, variables: row.variables, fields: templateFields(row.components) })),
      numbers,
    };
  });
}
