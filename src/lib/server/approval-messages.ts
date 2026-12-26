import { query } from "@/lib/db/query";
import type { FieldPermissionUser } from "@/lib/field-permission-map";
import type { ApprovalMessage } from "@/lib/approval-message";
import { heldMessageSql } from "@/lib/server/merged-fields";
import { hideLeadInText, isFieldHidden } from "@/lib/server/record-privacy";

// A message that waits for a second person's approval (owner, 27 Dec 2026, "A"): who reads its words, and
// who may approve it. An admin whose permission template hides a field that may be in the text gets a note
// instead of the text and can't approve it, only reject it. The decision is the one for sent messages
// (merged-fields.ts); phone numbers, addresses and the lead's name are taken out of the text by pattern and
// never hold a message back.

type Reader = FieldPermissionUser & { id: string; tenantId: string | null };
type Request = { id: string; actionType: string; targetType: string; targetId: string | null; requestedBy: string; payload: Record<string, unknown> };

const MESSAGE_ACTIONS = new Set(["AI_EXTERNAL_SEND", "CASE_MACRO_EXTERNAL_REPLY"]);
export const isMessageRequest = (request: Pick<Request, "actionType">) => MESSAGE_ACTIONS.has(request.actionType);

// A request in the shape of an outbox row, which the decision reads. A text without a template was typed.
const AS_MESSAGE = `(select r."tenantId", r.payload, r."targetType" as "entityType", r."targetId" as "entityId", coalesce(r.payload ->> 'templateId', r.payload ->> 'filledFrom') as "templateId",
  r.payload ->> 'subject' as subject, 'COMM_SERVICE' as dispatcher, 'INDIVIDUAL' as "entryPoint", null::text as "sourceType")`;

/** Which of these requests hold a message whose words this person may not read. */
export async function heldRequestIds(reader: Reader, requests: Request[]): Promise<Set<string>> {
  const ids = requests.filter(isMessageRequest).map((request) => request.id);
  const held = ids.length && reader.tenantId ? heldMessageSql(reader, "asked") : null;
  if (!held) return new Set();
  const rows = await query<{ id: string }>(
    `select r.id from "PrivilegedActionRequest" r cross join lateral ${AS_MESSAGE} asked where r."tenantId" = $1 and r.id = any($2::text[]) and ${held}`,
    [reader.tenantId, ids],
  );
  return new Set((rows ?? []).map((row) => row.id));
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/**
 * Requests as this person may read them: a message's stored text never leaves the server as it is, only what
 * `message` shows of it. Every request says who asked.
 */
export async function requestsForReader<T extends Request>(reader: Reader, requests: T[]): Promise<Array<T & { requestedByName: string | null; message?: ApprovalMessage }>> {
  if (!requests.length || !reader.tenantId) return requests.map((request) => ({ ...request, requestedByName: null, ...(isMessageRequest(request) ? { payload: {} } : {}) }));
  const messages = requests.filter(isMessageRequest);
  const templateIds = messages.map((request) => text(request.payload?.templateId)).filter((id): id is string => !!id);
  const named = (table: string, ids: string[]) => (ids.length ? query<{ id: string; name: string | null }>(`select id, name from "${table}" where "tenantId" = $1 and id = any($2::text[])`, [reader.tenantId, [...new Set(ids)]]) : []);
  const [held, people, templates, leads] = await Promise.all([
    heldRequestIds(reader, messages),
    named("User", requests.map((request) => request.requestedBy)),
    named("CommunicationTemplate", templateIds),
    messages.length && isFieldHidden(reader, "leads", "name")
      ? query<{ id: string; name: string | null }>(
        `select r.id, l.name from "PrivilegedActionRequest" r left join "Opportunity" o on r."targetType" = 'OPPORTUNITY' and o."tenantId" = r."tenantId" and o.id = r."targetId"
           left join "Case" c on r."targetType" = 'CASE' and c."tenantId" = r."tenantId" and c.id = r."targetId"
           join "Lead" l on l."tenantId" = r."tenantId" and l.id = case r."targetType" when 'LEAD' then r."targetId" when 'OPPORTUNITY' then o."leadId" else c."relatedLeadId" end
          where r."tenantId" = $1 and r.id = any($2::text[])`, [reader.tenantId, messages.map((request) => request.id)])
      : [],
  ]);
  const names = (rows: Array<{ id: string; name: string | null }> | undefined) => new Map((rows ?? []).map((row) => [row.id, row.name]));
  const [personName, templateName, leadName] = [names(people), names(templates), names(leads)];
  return requests.map((request) => {
    const base = { ...request, requestedByName: personName.get(request.requestedBy) ?? null };
    if (!isMessageRequest(request)) return base;
    const { channel, recipient, subject, body, templateId } = request.payload ?? {};
    const leftOut = held.has(request.id);
    const shown = (value: unknown) => hideLeadInText(reader, text(value), leadName.get(request.id));
    return {
      ...base,
      payload: {},
      message: {
        channel: text(channel) ?? "EMAIL",
        to: shown(recipient),
        subject: leftOut ? null : shown(subject),
        text: leftOut ? null : shown(body),
        template: text(templateId) ? templateName.get(String(templateId)) ?? "A deleted template" : null,
        leftOut,
      },
    };
  });
}
