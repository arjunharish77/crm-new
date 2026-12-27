import { isContactKey, readerOf } from "@/lib/server/mcp/hide";
import { HELD_BACK, messageTextHeldBack, withoutCustomerLinks } from "@/lib/server/mcp/messages";
import type { ToolContext } from "@/mcp/types";
import { compact, cut } from "@/mcp/inputs";
import { activityLink, recordLink } from "@/mcp/links";

// What an AI app gets of each record, field by field. A new column in the CRM never appears in an answer
// by itself: it has to be added here.

type Row = Record<string, any>;
type Caller = ToolContext["caller"];

const person = (id: unknown, name: unknown) => (id ? compact({ id, name }) : null);

/** Custom fields by their label. A key that names a contact counts as one, whatever its label says. */
export function customFields(caller: Caller, row: Row) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries((row.customFields ?? {}) as Row)) {
    const label = String(row.customFieldLabels?.[key] ?? key);
    const plain = Array.isArray(value) ? value.filter((item) => typeof item !== "object") : typeof value === "object" ? null : value;
    if (plain === null || plain === "" || (Array.isArray(plain) && !plain.length)) continue;
    if (!caller.showContacts && (isContactKey(key) || isContactKey(label))) result[label] = null;
    else result[Object.hasOwn(result, label) ? `${label} (${key})` : label] = typeof plain === "string" ? cut(plain, 2_000) : plain;
  }
  return result;
}

const doNotContact = (row: Row) => [["doNotCall", "calls"], ["doNotEmail", "email"], ["doNotSms", "SMS"], ["doNotWhatsapp", "WhatsApp"]].filter(([key]) => row[key]).map(([, name]) => name);

export function leadShape(caller: Caller, row: Row) {
  return compact({
    id: row.id, name: row.name, phone: row.phone, email: row.email, company: row.company, source: row.source, status: row.status, score: row.score, tags: row.tags,
    owner: person(row.ownerId, row.ownerName), createdAt: row.createdAt, updatedAt: row.updatedAt, lastActivityAt: row.lastActivityAt,
    nextTask: row.nextTask ? compact({ id: row.nextTask.id, title: row.nextTask.title, dueAt: row.nextTask.dueAt }) : null,
    doNotContactBy: doNotContact(row), customFields: customFields(caller, row), url: recordLink("lead", row.id),
  });
}

/** The linked lead. One this account can't open has only its name, and that where it can open an opportunity of that lead. */
const leadOf = (row: Row) => (row.lead ? compact({ id: row.lead.id, name: row.lead.name }) : row.leadName ? { name: row.leadName } : null);

export function opportunityShape(caller: Caller, row: Row) {
  return compact({
    id: row.id, title: row.title, amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    type: row.opportunityType ? compact({ id: row.opportunityTypeId, name: row.opportunityType.name }) : null,
    stage: row.stage ? compact({ id: row.stageId, name: row.stage.label ?? row.stage.name, closed: !!row.stage.isClosed, won: !!row.stage.isWon }) : null,
    lead: leadOf(row), phone: row.phone, email: row.email,
    owner: person(row.ownerId, row.ownerName), priority: row.priority, expectedCloseDate: row.expectedCloseDate, tags: row.tags,
    createdAt: row.createdAt, updatedAt: row.updatedAt, customFields: customFields(caller, row), url: recordLink("opportunity", row.id),
  });
}

const MESSAGE_TYPES = new Set(["EMAIL", "WHATSAPP", "SMS"]);

/** An activity's notes. For a sent message they hold its text, which was filled from the record's fields. */
function activityNotes(caller: Caller, row: Row) {
  if (!row.notes) return null;
  if (MESSAGE_TYPES.has(row.type?.systemKey) && messageTextHeldBack(readerOf(caller))) return HELD_BACK;
  return withoutCustomerLinks(String(row.notes));
}

export function activityShape(caller: Caller, row: Row, notesLength = 1_000) {
  return compact({
    id: row.id, type: row.type?.name, outcome: row.outcomeLabel ?? row.outcome, notes: cut(activityNotes(caller, row), notesLength),
    lead: leadOf(row),
    opportunity: row.opportunity ? compact({ id: row.opportunity.id, title: row.opportunity.title }) : null,
    dueAt: row.dueAt, completedAt: row.completedAt, createdAt: row.createdAt, by: row.user?.name ?? row.createdByUser?.name,
    customFields: customFields(caller, row), url: activityLink(row),
  });
}

export function taskShape(row: Row, full = false) {
  return compact({
    id: row.id, title: row.title, description: cut(row.description, full ? 5_000 : 500), status: row.status, priority: row.priority, dueAt: row.dueAt, reminderAt: row.reminderAt,
    owner: person(row.ownerId, row.owner?.name), lead: leadOf(row),
    opportunity: row.opportunity ? compact({ id: row.opportunity.id, title: row.opportunity.title }) : null,
    completedAt: row.completedAt, completionNote: cut(row.completionNote, 1_000), createdAt: row.createdAt, repeats: row.recurrenceRule ? true : null,
    ...(full ? { checklist: (row.checklist ?? []).map((item: Row) => ({ title: item.title, done: !!item.isDone })), waitingFor: (row.blockedBy ?? []).map((item: Row) => compact({ id: item.taskId, title: item.title, status: item.status })) } : {}),
    url: recordLink("task", row.id),
  });
}
