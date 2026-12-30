import { query } from "@/lib/db/query";
import { matchSmsTemplate, msg91Name, smsFields, smsTemplateSettings } from "@/lib/sms/template-settings";
import { NO_DLT, type SmsDlt } from "./types";

// Which registered template an SMS was written from. Campaigns name their template; automations, journeys and
// people only leave the finished text, so the text itself is compared with the templates that have DLT or
// MSG91 ids. The comparison is made here: the text never goes to the database.

type TemplateRow = { id: string; body: string; lockedHeader: string | null; lockedFooter: string | null; metadata: unknown };
const wholeText = (row: TemplateRow) => [row.lockedHeader, row.body, row.lockedFooter].filter(Boolean).join("\n");
// A template that is nearly all fields would fit any text.
const ENOUGH_FIXED_TEXT = 10;

export async function dltForSms(tenantId: string, message: { templateId?: string | null; body: string }, config: Record<string, any> | null | undefined): Promise<SmsDlt> {
  const entityId = config?.dltEntityId ? String(config.dltEntityId) : null;
  const rows = await query<TemplateRow>(
    `select id, body, "lockedHeader", "lockedFooter", metadata from (
       select distinct on (name, locale) id, body, "lockedHeader", "lockedFooter", metadata, "updatedAt"
         from "CommunicationTemplate"
        where "tenantId" = $1 and channel = 'SMS' and "isActive" = true and "approvalStatus" <> 'REJECTED'
        order by name, locale, version desc) latest
      where metadata -> 'sms' is not null
     union all
     select id, body, "lockedHeader", "lockedFooter", metadata from "CommunicationTemplate" where "tenantId" = $1 and channel = 'SMS' and id = $2 and metadata -> 'sms' is not null
     limit 1000`,
    [tenantId, message.templateId ?? null],
  );
  const found = rows.flatMap((row) => {
    const settings = smsTemplateSettings(row.metadata);
    const own = row.id === message.templateId;
    if (!settings.dltTemplateId && !settings.msg91TemplateId) return [];
    const match = matchSmsTemplate(wholeText(row), message.body);
    return match && (own || match.fixed >= ENOUGH_FIXED_TEXT) ? [{ row, settings, match, own }] : [];
  }).sort((a, b) => Number(b.own) - Number(a.own) || b.match.fixed - a.match.fixed);
  const best = found[0];
  if (!best) {
    // The campaign's own template, though its text was changed on the way: the phone company decides.
    const own = rows.find((row) => row.id === message.templateId);
    return { ...NO_DLT, entityId, templateId: own ? smsTemplateSettings(own.metadata).dltTemplateId ?? null : null };
  }
  const { settings, match, row } = best;
  return {
    entityId, templateId: settings.dltTemplateId ?? null,
    // A part the CRM adds by itself (a snippet) is no blank in MSG91, so the text can't go through its template.
    msg91: settings.msg91TemplateId && !Object.keys(match.values).some((name) => name.startsWith("snippet:"))
      ? { templateId: settings.msg91TemplateId, variables: Object.fromEntries(smsFields(wholeText(row)).map((field) => [msg91Name(settings, field), match.values[field] ?? ""])) }
      : null,
  };
}
