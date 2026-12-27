import { displayPhone } from "@/lib/phone-client";
import { templateAllows } from "@/lib/template-actions";
import { isPartnerUser } from "@/lib/navigation-access";
import type { Queryable } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { visiblePeople } from "@/lib/server/reports/people";
import { closedLeads, inTenant, leadOpenSql, opensEveryLead, requireWhatsApp, usesLeads, WhatsAppError, type ClosedLeads, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { addChatSearch, closedLeadFields, nameInChat, toChatMessage, type MessageRow } from "@/lib/server/whatsapp/conversations";
import { inboxScopeSql } from "@/lib/server/whatsapp/inbox";
import { opportunityTypeSql } from "@/lib/server/whatsapp/shown-message";
import { CAMPAIGN_ID_SQL, parseWhatsAppFilters, PERSON_SQL, SOURCE_SQL, type WhatsAppFilters } from "@/lib/server/whatsapp/report-scope";
import { timelineLine } from "@/lib/server/whatsapp/timeline";
import { messageCampaign } from "@/lib/whatsapp/campaigns";
import { templateTitle, type ChatMessage } from "@/lib/whatsapp/chat-types";
import {
  billingCategoryName, LOG_COUNT_LIMIT, LOG_PAGE_SIZES, sourceOf, STATUS_GROUPS, statusGroupOf, type LogDetail, type LogOptions, type LogPage, type LogRow, type LogStep,
} from "@/lib/whatsapp/reports";
import { sendErrorMessage } from "@/lib/whatsapp/rules";

// Communications › WhatsApp log (owner decision W17, 25 Dec 2026): every WhatsApp message in and out,
// newest first.
//
// Who sees what is the chat's own rule (chatScopeSql, through inboxScopeSql): a message is listed only
// for someone who may open its chat. So a counsellor sees the chats of their own leads and opportunities and
// of those shared with them (with the lead itself closed, linked to the opportunity), a manager also their team's and the people below them, a role that sees every lead also the
// chats that aren't leads yet, and a partner login only its own leads' chats when the workspace lets
// partners use WhatsApp at all (requireWhatsApp). A hidden phone number is never returned and can't be
// found by typing its digits (addChatSearch, the chat list's own search).

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const idOf = (value: string | null) => { const text = value?.trim() ?? ""; return ID.test(text) ? text : null; };
// Where a page ended, exact to the microsecond (a JavaScript date would lose them and repeat or skip a row).
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const CURSOR_SQL = `to_char(m."occurredAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export type LogFilters = WhatsAppFilters & { senderId: string | null; leadId: string | null; search: string };

export function parseLogFilters(params: URLSearchParams, userId: string): LogFilters {
  const sender = params.get("sender")?.trim() ?? "";
  return {
    // The log has no "owner": who sent a message is its own filter.
    ...parseWhatsAppFilters(params, userId), ownerIds: null,
    senderId: sender === "me" ? userId : idOf(sender), leadId: idOf(params.get("lead")), search: (params.get("search") ?? "").trim().slice(0, 80),
  };
}

function parseCursor(text: string | null): [string, string] | null {
  if (!text) return null;
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { /* refused below */ }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new WhatsAppError("REQUEST_INVALID");
  const [at, id] = parsed as [string, string];
  if (!CURSOR_TIME.test(at) || !Number.isFinite(Date.parse(`${at.slice(0, 23)}Z`)) || !ID.test(id)) throw new WhatsAppError("REQUEST_INVALID");
  return [at, id];
}

const LEAD_JOIN = `left join "Lead" ld on ld."tenantId" = c."tenantId" and ld.id = c."leadId" and ld."deletedAt" is null`;

type Built = { tenantId: string; from: string; where: string[]; values: unknown[]; chats: { sql: string; values: unknown[] } | null };
/** Up to this many chats are named one by one to the query; with more, the workspace's messages are walked newest first. */
const CHAT_SET_LIMIT = 2000;

/**
 * The messages this person may list, narrowed by the filters: the workspace's messages, newest first,
 * each checked against the chat's own rule. `chats`: when the chats are narrowed (a role that doesn't see
 * every lead, a search, one lead), the statement that names them, so that a person with a few hundred
 * chats among millions of messages reads only their own (see `narrowed`). `values` starts as [workspace].
 */
function build(user: WhatsAppUser, tenantId: string, filters: LogFilters, timeZone: string): Built {
  const values: unknown[] = [tenantId];
  const add = (value: unknown, type = "text") => { values.push(value); return `$${values.length}::${type}`; };
  const ownerHidden = isFieldHidden(user as never, "leads", "ownerId");

  const chats: string[] = [`c."tenantId" = $1`];
  const scope = inboxScopeSql(user, values);
  if (scope) chats.push(scope);
  if (filters.numberId) chats.push(`c."numberId" = ${add(filters.numberId)}`);
  if (filters.connectionId) chats.push(`c."numberId" in (select n.id from public."WhatsAppNumber" n where n."tenantId" = $1 and n."connectionId" = ${add(filters.connectionId)})`);
  if (filters.leadId) chats.push(`ld.id = ${add(filters.leadId)}`);
  addChatSearch(chats, values, user, filters.search);
  // Everything bound so far belongs to the chats; the statement that only names chats takes exactly these.
  const chatValues = [...values];

  const where: string[] = [`m."tenantId" = $1`];
  const day = (value: string, extra: string) => `(((${add(value, "date")})${extra})::timestamp at time zone ${add(timeZone)})`;
  if (filters.from) where.push(`m."occurredAt" >= ${day(filters.from, "")}`);
  if (filters.to) where.push(`m."occurredAt" < ${day(filters.to, " + 1")}`);
  if (filters.direction) where.push(`m.direction = ${add(filters.direction)}`);
  if (filters.status) where.push(`m.status = any(${add([...STATUS_GROUPS[filters.status].statuses], "text[]")})`);
  if (filters.templateId) where.push(`m."templateId" = ${add(filters.templateId)}`);
  if (filters.source) where.push(`${SOURCE_SQL} = ${add(filters.source)}`);
  if (filters.senderId) where.push(`m.source = 'USER' and m."sentBy" = ${add(filters.senderId)}`);
  if (filters.teamId) {
    // The team of whoever the message belongs to: its sender, or for the rest the owner of the chat's lead.
    // Someone who may not see who owns a lead can narrow by the sender's team only.
    const team = `(select member.id from "User" member where member."tenantId" = $1 and member."teamId"::text = ${add(filters.teamId)})`;
    const bySender = `(m.source = 'USER' and m."sentBy" in ${team})`;
    where.push(ownerHidden ? bySender : opensEveryLead(user) ? `${PERSON_SQL} in ${team}` : `(${bySender} or (${leadOpenSql(user, values)} and ${PERSON_SQL} in ${team}))`);
  }

  const narrowChats = !!scope || !!filters.search || !!filters.leadId;
  return {
    tenantId, values, where: [...where, ...chats],
    from: `public."WhatsAppMessage" m join public."WhatsAppConversation" c on c."tenantId" = m."tenantId" and c.id = m."conversationId" ${LEAD_JOIN}`,
    chats: narrowChats ? { sql: `select c.id from public."WhatsAppConversation" c ${LEAD_JOIN} where ${chats.join(" and ")} limit ${CHAT_SET_LIMIT + 1}`, values: chatValues } : null,
  };
}

/**
 * Names the chats when they are few. The chat's rule stays in the statement either way; naming the chats
 * only tells the database where to look, so a counsellor's page costs what their own chats hold, not what
 * the workspace holds.
 */
async function narrowed(tx: Queryable, built: Built): Promise<Built> {
  if (!built.chats) return built;
  const ids = (await tx.query<{ id: string }>(built.chats.sql, built.chats.values)).rows.map((row) => row.id);
  if (ids.length > CHAT_SET_LIMIT) return built;
  const values = [...built.values, ids];
  return { ...built, values, where: [...built.where, `m."conversationId" = any($${values.length}::text[])`] };
}

type Listed = MessageRow & {
  conversationId: string; createdAt: Date; updatedAt: Date; sentAt: Date | null; pricing: { category?: string | null; billable?: boolean } | null;
  leadId: string | null; leadName: string | null; contactPhone: string | null; contactName: string | null; contactUsername: string | null;
  numberPhone: string; numberName: string | null; cursorAt: string; leadOpen?: boolean;
};

const DETAIL_COLUMNS = `m.id, m."conversationId", m.direction, m.kind, m.body, m.media, m."templateSnapshot", m."replyToProviderId", m."providerMessageId", m.status, m."errorCode", m.source, sender.name as "senderName",
  m."occurredAt", m."sentAt", m."deliveredAt", m."readAt", m."createdAt", m."updatedAt", m.pricing, ld.id as "leadId", ld.name as "leadName", c."contactPhone", c."contactName", c."contactUsername",
  n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", ${CURSOR_SQL} as "cursorAt", ${opportunityTypeSql("m")} as "opportunityTypeId"`;
const DETAIL_FROM = `public."WhatsAppMessage" m join public."WhatsAppConversation" c on c."tenantId" = m."tenantId" and c.id = m."conversationId" ${LEAD_JOIN}
  join public."WhatsAppNumber" n on n.id = c."numberId" left join "User" sender on sender.id = m."sentBy" and sender."tenantId" = m."tenantId"`;

type Shown = { hidePhone: boolean; nameHidden: boolean; format: Parameters<typeof displayPhone>[1] };

/** One message as the log shows it to this person: no hidden number, no hidden name, text as the chat would show it. */
function logRow(user: WhatsAppUser, row: Listed, shown: Shown, closedById: ClosedLeads): LogRow & { message: ChatMessage } {
  const closed = row.leadId ? closedById.get(row.leadId) : undefined;
  const message = toChatMessage(user, row, row.leadName, closed);
  const phone = row.contactPhone && !shown.hidePhone ? displayPhone(row.contactPhone, shown.format) : null;
  const campaign = row.direction === "OUT" ? messageCampaign(row.templateSnapshot) : null;
  const source = sourceOf({ direction: row.direction, source: row.source, campaign });
  const group = statusGroupOf(row.status);
  const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);
  return {
    id: row.id, at: iso(row.occurredAt)!, direction: row.direction,
    who: {
      leadId: row.leadId, ...closedLeadFields(user, closed),
      name: shown.nameHidden ? phone || "Name hidden" : nameInChat(user, row.leadName) || nameInChat(user, row.contactName) || (row.contactUsername ? `@${row.contactUsername}` : phone) || "Unknown customer",
      phone, phoneHidden: !!row.contactPhone && shown.hidePhone,
    },
    number: { phone: row.numberPhone, name: row.numberName },
    line: timelineLine(message),
    source,
    sourceText: source === "CUSTOMER" ? "From the customer" : source === "CHAT" ? "Chat message" : source === "CAMPAIGN" ? `Campaign: ${campaign?.name ?? "Campaign"}` : "Automation",
    sender: source === "CHAT" ? row.senderName ?? "Someone no longer here" : null,
    status: group, statusText: STATUS_GROUPS[group].label,
    message: { ...message, at: iso(message.at)!, deliveredAt: iso(message.deliveredAt), readAt: iso(message.readAt) } as ChatMessage,
  };
}

async function shownFor(tx: Queryable, user: WhatsAppUser, tenantId: string): Promise<Shown> {
  const settings = await getTenantPhoneSettings(tenantId, tx);
  return { hidePhone: isLeadPhoneHiddenFor(user as never), nameHidden: isFieldHidden(user as never, "leads", "name"), format: settings.phoneDisplayFormat };
}

async function readRows(tx: Queryable, user: WhatsAppUser, built: Built, cursor: [string, string] | null, limit: number): Promise<Listed[]> {
  const values = [...built.values];
  const where = [...built.where];
  if (cursor) {
    values.push(cursor[0], cursor[1]);
    where.push(`(m."occurredAt", m.id) < ($${values.length - 1}::timestamptz, $${values.length})`);
  }
  // The page is picked first, by ids, and only its rows get names and text.
  const page = (await tx.query<{ id: string }>(`select m.id from ${built.from} where ${where.join(" and ")} order by m."occurredAt" desc, m.id desc limit ${Math.trunc(limit)}`, values)).rows;
  if (!page.length) return [];
  const shown: unknown[] = [built.tenantId, page.map((row) => row.id)];
  return (await tx.query<Listed>(
    `select ${DETAIL_COLUMNS}, ${leadOpenSql(user, shown)} as "leadOpen" from ${DETAIL_FROM} where m."tenantId" = $1 and m.id = any($2::text[]) order by m."occurredAt" desc, m.id desc`, shown)).rows;
}

/** One page, newest first. `after` is where the page before it ended. The total is counted for the first page only, up to LOG_COUNT_LIMIT. */
export async function listMessageLog(user: WhatsAppUser, params: URLSearchParams): Promise<LogPage> {
  const filters = parseLogFilters(params, user.id);
  const cursor = parseCursor(params.get("after"));
  const asked = Math.trunc(Number(params.get("limit")));
  const limit = (LOG_PAGE_SIZES as readonly number[]).includes(asked) ? asked : LOG_PAGE_SIZES[0];
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const built = await narrowed(tx, build(user, tenantId, filters, await getTenantTimeZone(tenantId, tx)));
    const rows = await readRows(tx, user, built, cursor, limit + 1);
    const shown = await shownFor(tx, user, tenantId);
    const page = rows.slice(0, limit);
    const closed = await closedLeads(tx, user, page);
    const last = page.at(-1);
    let total = -1;
    if (!cursor) {
      // A first page that isn't full is the whole answer; otherwise count, and stop counting at the limit.
      if (rows.length <= limit) total = rows.length;
      else {
        total = (await tx.query<{ count: number }>(`select count(*)::int as count from (select 1 from ${built.from} where ${built.where.join(" and ")} limit ${LOG_COUNT_LIMIT + 1}) counted`, built.values)).rows[0]?.count ?? 0;
      }
    }
    return {
      rows: page.map((row) => { const { message: _message, ...entry } = logRow(user, row, shown, closed); return entry; }),
      next: rows.length > limit && last ? JSON.stringify([last.cursorAt, last.id]) : null,
      total: Math.min(total, LOG_COUNT_LIMIT), totalIsCapped: total > LOG_COUNT_LIMIT,
    };
  });
}

/** One message opened from the log: each step's time, why it failed, Meta's billing category, and the message as the chat shows it. */
export async function getMessageLogEntry(user: WhatsAppUser, id: string): Promise<LogDetail & { message: ChatMessage }> {
  if (!ID.test(id)) throw new WhatsAppError("NOT_FOUND");
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const values: unknown[] = [tenantId];
    const scope = inboxScopeSql(user, values);
    const idParam = values.push(id);
    const row = (await tx.query<Listed>(`select ${DETAIL_COLUMNS}, ${leadOpenSql(user, values)} as "leadOpen" from ${DETAIL_FROM} where m."tenantId" = $1 and m.id = $${idParam}${scope ? ` and ${scope}` : ""}`, values)).rows[0];
    // Not there, or in a chat this person may not open: the same answer for both.
    if (!row) throw new WhatsAppError("NOT_FOUND");
    const entry = logRow(user, row, await shownFor(tx, user, tenantId), await closedLeads(tx, user, [row]));
    const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);
    const ours = row.direction === "OUT";
    const failed = row.status === "FAILED";
    const steps: LogStep[] = ours ? [
      { label: "Queued", at: iso(row.createdAt) }, { label: "Sent", at: iso(row.sentAt) }, { label: "Delivered", at: iso(row.deliveredAt) }, { label: "Read", at: iso(row.readAt) },
      // There is no time of its own for a failure: the message's last change is when it was closed as not delivered.
      ...(failed ? [{ label: "Not delivered", at: iso(row.updatedAt) }] : []),
    ] : [{ label: "Sent by the customer", at: iso(row.occurredAt) }, { label: "Reached the CRM", at: iso(row.createdAt) }];
    const reason = ours && (failed || row.status === "UNKNOWN" || row.status === "QUEUED") ? sendErrorMessage(row.errorCode) ?? (failed ? "WhatsApp gave no reason." : null) : null;
    const category = billingCategoryName(row.pricing?.category);
    const snapshot = row.templateSnapshot as { name?: string } | null;
    return {
      ...entry, chatId: row.conversationId, steps,
      note: reason ? { label: failed ? "Why it wasn't delivered" : row.status === "UNKNOWN" ? "Not confirmed" : "Still waiting", text: reason } : null,
      billing: ours && category ? { category, billable: row.pricing?.billable === true } : null,
      campaign: ours ? messageCampaign(row.templateSnapshot)?.name ?? null : null,
      template: row.kind === "TEMPLATE" && snapshot?.name ? templateTitle(snapshot.name) : null,
    };
  });
}

/** Partner logins never export; everyone else needs Export for leads, because the file lists leads and their numbers. */
export const mayExportLog = (user: WhatsAppUser) => !isPartnerUser(user as never) && usesLeads(user, "read") && templateAllows(user as never, "leads", "export");

/** What the filters offer. People and teams only as far as this person may see them. */
export async function messageLogOptions(user: WhatsAppUser): Promise<LogOptions> {
  const people = isPartnerUser(user as never) ? new Set([user.id]) : await visiblePeople(user as never);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const numbers = (await tx.query<{ id: string; phone: string; name: string | null }>(
      `select n.id, n."displayPhone" as phone, n."verifiedName" as name from public."WhatsAppNumber" n
        where n."tenantId" = $1 and (n."isActive" or exists (select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and c."numberId" = n.id)) order by n."isActive" desc, n."isDefault" desc, n."createdAt", n."displayPhone"`, [tenantId])).rows;
    const accounts = (await tx.query<{ id: string; name: string }>(`select id, name from public."WhatsAppConnection" where "tenantId" = $1 order by "createdAt"`, [tenantId])).rows;
    const templates = (await tx.query<{ id: string; name: string; language: string }>(
      `select t.id, t.name, t.language from public."WhatsAppTemplate" t where t."tenantId" = $1 and (t.status <> 'REMOVED' or exists (select 1 from public."WhatsAppMessage" m where m."tenantId" = $1 and m."templateId" = t.id)) order by t.name, t.language limit 500`, [tenantId])).rows;
    const senders = (await tx.query<{ id: string; name: string | null; teamId: string | null }>(
      `select u.id, coalesce(nullif(btrim(u.name), ''), u.email) as name, u."teamId"::text as "teamId" from "User" u
        where u."tenantId" = $1 and u."deletedAt" is null and ($2::text[] is null or u.id = any($2::text[])) order by 2, u.id limit 500`, [tenantId, people ? [...people] : null])).rows;
    const teamIds = [...new Set(senders.map((person) => person.teamId).filter((teamId): teamId is string => !!teamId))];
    const teams = teamIds.length ? (await tx.query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and id::text = any($2::text[]) order by name, id`, [tenantId, teamIds])).rows : [];
    return {
      numbers: numbers.map((row) => ({ id: row.id, name: [row.phone, row.name].filter(Boolean).join(" · ") })), accounts,
      templates: templates.map((row) => ({ id: row.id, name: `${templateTitle(row.name)} (${row.language})` })),
      people: senders.map((row) => ({ id: row.id, name: row.name ?? "Someone" })), teams,
      canExport: mayExportLog(user),
    };
  });
}

/** The filtered log for a file: as many rows as a file holds, read a block at a time through the same query as the page. */
export async function messageLogFileRows(user: WhatsAppUser, params: URLSearchParams, most: number, chosen: Set<string> | null = null): Promise<Record<string, unknown>[]> {
  const filters = parseLogFilters(params, user.id);
  const BLOCK = 1000;
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    // The file lists leads: reading chats through opportunities isn't enough for it.
    if (!usesLeads(user, "read")) throw new WhatsAppError("NOT_ALLOWED");
    const shown = await shownFor(tx, user, tenantId);
    const built = await narrowed(tx, build(user, tenantId, filters, await getTenantTimeZone(tenantId, tx)));
    const out: Record<string, unknown>[] = [];
    let cursor: [string, string] | null = null;
    // Ticked rows are found among the newest matches; a file of ticked rows never needs more than a few pages.
    while (out.length < most) {
      const rows: Listed[] = await readRows(tx, user, built, cursor, BLOCK);
      const closed = await closedLeads(tx, user, rows);
      for (const row of rows) {
        if (chosen && !chosen.has(row.id)) continue;
        const entry = logRow(user, row, shown, closed);
        const failed = row.status === "FAILED";
        out.push({
          Time: row.occurredAt, Direction: entry.direction === "OUT" ? "Sent" : "Received", Lead: entry.who.name, ...(shown.hidePhone ? {} : { Number: entry.who.phone }),
          "Our number": [entry.number.phone, entry.number.name].filter(Boolean).join(" · "), Message: entry.line, Source: entry.sourceText, "Sent by": entry.sender, Status: entry.statusText,
          Sent: row.sentAt, Delivered: row.deliveredAt, Read: row.readAt,
          "Not delivered because": failed ? sendErrorMessage(row.errorCode) ?? "WhatsApp gave no reason." : null,
          "Billing category": row.direction === "OUT" ? billingCategoryName(row.pricing?.category) : null,
        });
        if (out.length >= most) break;
      }
      const last = rows.at(-1);
      if (rows.length < BLOCK || !last || (chosen && out.length >= chosen.size)) break;
      cursor = [last.cursorAt, last.id];
    }
    return out;
  });
}
