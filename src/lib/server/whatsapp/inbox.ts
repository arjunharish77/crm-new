import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { FieldRuleError } from "@/lib/field-rules";
import { isPartnerUser } from "@/lib/navigation-access";
import { templateAllows } from "@/lib/template-actions";
import { INBOX_VIEWS, defaultInboxView, inboxViewsFor, type AssignResult, type ChatAssignment, type InboxChat, type InboxCounts, type InboxOptions, type InboxPage, type InboxPerson, type InboxView } from "@/lib/whatsapp/inbox";
import type { ChatNumber } from "@/lib/whatsapp/chat-types";
import { createAuditLog } from "@/lib/server/crm";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getObjectMetadataForTenant } from "@/lib/server/metadata";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { recordRealtimeRef } from "@/lib/server/realtime-record-refs";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { recordAccessLevel, reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";
import { assertCanChangeOwner, assertLeadAction } from "@/lib/server/template-access";
import { chatScopeSql, closedLeads, inTenant, leadOpenSql, LIVE_LEAD_SQL, mayUseWhatsApp, opensEveryLead, requireWhatsApp, usesLeads, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { numbersForPerson } from "@/lib/server/whatsapp/numbers";
import { parseInput } from "@/lib/server/whatsapp/connections";
import { addChatSearch, CHAT_COLUMNS, chatView, closedLeadFields, mineSql, PREVIEW_COLUMNS, PREVIEW_JOIN, requireChat, unreadSql, type ChatListRow } from "@/lib/server/whatsapp/conversations";
import { chatRecipients, leadsWithPhone, linkLead, signalChat } from "@/lib/server/whatsapp/store";
import { WAITING_SINCE_SQL, WAITING_SQL } from "@/lib/server/whatsapp/waiting";

// The WhatsApp inbox page (owner decision W10, 25 Dec 2026). A chat is always its lead's owner's: there
// is no second kind of assignee. Who may open a chat is decided where it always was (chatScopeSql: as
// visible as its lead or an opportunity of it), and "mine" and "unread" are the corner window's own rules (mineSql, unreadSql).
// This file adds the lists a team needs, their counts, and assigning a chat, which changes the lead's
// owner through the normal owner change. For a chat whose lead is closed to the person (they have it through
// an opportunity; owner decision, 27 Dec 2026) no list, filter or answer here says who owns the lead, and
// assigning it is refused.

const PAGE = 30;
const MAX_PAGE = 200;
const id = z.string().min(1).max(100);
const filters = { owner: id.optional(), team: id.optional(), number: id.optional() };
const listInput = z.object({
  view: z.enum(INBOX_VIEWS).default("MINE"), search: z.string().trim().max(80).default(""), ...filters,
  after: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(PAGE),
}).strict();
const countInput = z.object(filters).strict();
const assignInput = z.object({ ownerId: id, reason: z.string().max(2000).nullish() }).strict();
/** What the assignment history says when no reason was typed: the words the lead's own owner change records (api/assignment/reassign). */
const NO_REASON = "No reason given";

const adminOf = (user: WhatsAppUser) => user.isTenantAdmin === true || user.isPlatformAdmin === true;
/** Sees every lead, and so also the chats that aren't leads yet (the rule chatScopeSql applies). */
const seesEverything = (user: WhatsAppUser) => usesLeads(user, "read") && (adminOf(user) || recordAccessLevel(user as never) === "ALL");

// Waiting for a reply, and since when: the chat's own "waitingSince", kept by syncWaiting. Only a person's
// reply that didn't fail is an answer; the rule is stated once, in src/lib/server/whatsapp/waiting.ts
// (waitingSince in src/lib/whatsapp/inbox.ts says the same for the browser). The reports read it from here.
export { WAITING_SQL };
// Whether whoever the chat belongs to has read the customer's last message: the lead's owner; for a chat
// with no working owner, anyone (the admins look after it). Needs the joins "ld" (live lead) and "ow" (its owner).
const OWNER_SEEN_SQL = `case when c."lastReceivedAt" is null then null else exists (select 1 from public."WhatsAppConversationRead" r where r."conversationId" = c.id and r."lastReadAt" >= c."lastReceivedAt"
    and (r."userId" = ld."ownerId" or not (ow.id is not null and ow."deletedAt" is null and coalesce(ow.status, 'ACTIVE') = 'ACTIVE'))) end`;
const LEAD_JOIN = `left join "Lead" ld on ld.id = c."leadId" and ld."tenantId" = $1 and ld."deletedAt" is null`;

/**
 * "My team": chats of leads owned by someone else this person may see. For most people that is everything
 * they may open that isn't their own (their team, the people below them, leads shared with them: the record
 * access rules, already applied by chatScopeSql). Someone who sees every lead gets their own team and the
 * people below them, not the whole workspace ("All" is for that). $1 workspace, $2 this person.
 */
function teamSql(user: WhatsAppUser, values: unknown[]): string {
  const owner = teamOwnerSql(user, values, "t");
  return owner ? `exists (select 1 from "Lead" t where t.id = c."leadId" and t."tenantId" = $1 and t."deletedAt" is null and ${owner})` : "false";
}
/** The same rule about the owner of a lead already at hand under `alias`. Null: nobody is in this person's team. */
function teamOwnerSql(user: WhatsAppUser, values: unknown[], alias: string): string | null {
  const other = `${alias}."ownerId" is distinct from $2`;
  if (!seesEverything(user)) return other;
  const who: string[] = [];
  if (user.teamId) { values.push(String(user.teamId)); who.push(`${alias}."ownerId" in (select m.id from "User" m where m."tenantId" = $1 and m."teamId"::text = $${values.length})`); }
  if (usesHierarchy(user as never)) who.push(`${alias}."ownerId" in ${reportingLineSql(2, 1)}`);
  return who.length ? `${other} and (${who.join(" or ")})` : null;
}

/**
 * Who may open a chat, as chatScopeSql says it; null when that is everyone in the workspace. For a role
 * that sees every lead chatScopeSql reads "not a live lead, or a live lead": always true, and worked out
 * again for every chat. Leaving it out there keeps counting quick (tests/whatsapp-inbox.test.ts holds the
 * two together).
 */
export function inboxScopeSql(user: WhatsAppUser, values: unknown[]): string | null {
  return opensEveryLead(user) ? null : chatScopeSql(user, values);
}

function viewSql(user: WhatsAppUser, values: unknown[], view: InboxView): string[] {
  if (view === "MINE") return [mineSql(user, 2)];
  if (view === "TEAM") return [teamSql(user, values)];
  if (view === "WAITING") return [WAITING_SQL];
  if (view === "UNREAD") return [unreadSql(user, 2), mineSql(user, 2)];
  if (view === "UNKNOWN") return [`not ${LIVE_LEAD_SQL}`];
  return [];
}

/** The chats this person may open, narrowed by the filters. `values` starts as [workspace, person]. */
function baseWhere(user: WhatsAppUser, values: unknown[], filter: { owner?: string; team?: string; number?: string }): string[] {
  const scope = inboxScopeSql(user, values);
  const where = [`c."tenantId" = $1`, ...(scope ? [scope] : []), `c."lastMessageAt" is not null`];
  // Someone who may not see who owns a lead can't narrow by owner or team either.
  const ownerHidden = isFieldHidden(user as never, "leads", "ownerId");
  // Nor can they find out who owns a lead that is closed to them.
  if ((filter.owner || filter.team) && !ownerHidden && !opensEveryLead(user)) where.push(leadOpenSql(user, values));
  if (filter.owner && !ownerHidden) {
    values.push(filter.owner);
    where.push(`exists (select 1 from "Lead" f where f.id = c."leadId" and f."tenantId" = $1 and f."deletedAt" is null and f."ownerId" = $${values.length})`);
  }
  if (filter.team && !ownerHidden) {
    values.push(filter.team);
    where.push(`exists (select 1 from "Lead" f join "User" fu on fu.id = f."ownerId" and fu."tenantId" = $1 where f.id = c."leadId" and f."tenantId" = $1 and f."deletedAt" is null and fu."teamId"::text = $${values.length})`);
  }
  if (filter.number) { values.push(filter.number); where.push(`c."numberId" = $${values.length}`); }
  return where;
}

// Where a page ended: the last row's place in the order, exact to the microsecond (a JavaScript date
// would lose them and skip or repeat rows), and its id for rows at the same instant.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
function parseCursor(text: string): [string, string] {
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { /* refused below */ }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new WhatsAppError("REQUEST_INVALID");
  const [at, chatId] = parsed as [string, string];
  if (!CURSOR_TIME.test(at) || !Number.isFinite(Date.parse(`${at.slice(0, 23)}Z`)) || !chatId || chatId.length > 100) throw new WhatsAppError("REQUEST_INVALID");
  return [at, chatId];
}

type InboxRow = ChatListRow & { ownerId: string | null; mine: boolean; ownerSeen: boolean | null; waitingSince: Date | null; cursorAt: string };

/**
 * One page of a list. Newest first, except "Waiting for a reply": the customer who has waited longest first.
 * The page is picked first, by ids, and only its rows get a preview, names and marks.
 */
export async function listInbox(user: WhatsAppUser, input: unknown): Promise<InboxPage> {
  const filter = parseInput(listInput, input);
  const cursor = filter.after ? parseCursor(filter.after) : null;
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const settings = await getTenantPhoneSettings(tenantId, tx);
    const hidePhone = isLeadPhoneHiddenFor(user as never);
    const values: unknown[] = [tenantId, user.id];
    const where = [...baseWhere(user, values, filter), ...viewSql(user, values, filter.view)];
    addChatSearch(where, values, user, filter.search);
    const from = `public."WhatsAppConversation" c ${filter.search ? LEAD_JOIN : ""} where ${where.join(" and ")}`;
    const waiting = filter.view === "WAITING";
    let after = "";
    if (cursor) {
      values.push(cursor[0], cursor[1]);
      const [at, chat] = [`$${values.length - 1}::timestamptz`, `$${values.length}`];
      after = waiting ? `and (${WAITING_SINCE_SQL}, c.id) > (${at}, ${chat})` : `and c."lastMessageAt" <= ${at} and (c."lastMessageAt", c.id) < (${at}, ${chat})`;
    }
    // Waiting: in the order of the chat's own "waitingSince" (its index holds only the chats that wait).
    const page = waiting
      ? `select c.id, ${WAITING_SINCE_SQL} as k from ${from} ${after} order by ${WAITING_SINCE_SQL}, c.id limit ${filter.limit + 1}`
      : `select c.id, c."lastMessageAt" as k from ${from} ${after} order by c."lastMessageAt" desc nulls last, c.id desc limit ${filter.limit + 1}`;
    const rows = (await tx.query<InboxRow>(
      `with page as materialized (${page})
       select ${CHAT_COLUMNS}, ${leadOpenSql(user, values)} as "leadOpen", ld.name as "leadName", ow.name as "ownerName", ld."ownerId" as "ownerId", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName",
              (${unreadSql(user, 2)} and ${mineSql(user, 2)}) as unread, ${mineSql(user, 2)} as mine, ${OWNER_SEEN_SQL} as "ownerSeen",
              ${WAITING_SINCE_SQL} as "waitingSince", to_char(p.k at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorAt",
              ${PREVIEW_COLUMNS}
         from page p join public."WhatsAppConversation" c on c."tenantId" = $1 and c.id = p.id
         join public."WhatsAppNumber" n on n.id = c."numberId" ${LEAD_JOIN} left join "User" ow on ow.id = ld."ownerId" and ow."tenantId" = $1
         ${PREVIEW_JOIN}
        order by p.k ${waiting ? "asc" : "desc"}, c.id ${waiting ? "asc" : "desc"}`, values)).rows;
    const shown = rows.slice(0, filter.limit);
    const last = shown.at(-1);
    const ownerHidden = isFieldHidden(user as never, "leads", "ownerId");
    const closed = await closedLeads(tx, user, shown);
    return {
      view: filter.view,
      chats: shown.map((row): InboxChat => ({
        ...(chatView(user, row, hidePhone, settings.phoneDisplayFormat, closed) as unknown as InboxChat),
        ownerId: ownerHidden || closed.has(row.leadId ?? "") ? null : row.ownerId, mine: row.mine, ownerSeen: closed.has(row.leadId ?? "") ? null : row.ownerSeen, waitingSince: row.waitingSince ? row.waitingSince.toISOString() : null,
      })),
      hasMore: rows.length > filter.limit, next: rows.length > filter.limit && last ? JSON.stringify([last.cursorAt, last.id]) : null,
      refs: { inbox: recordRealtimeRef(tenantId, "WHATSAPP", "inbox"), mine: recordRealtimeRef(tenantId, "WHATSAPP", `user:${user.id}`) },
    };
  });
}

/** How many chats each list holds for this person, with the owner, team and number filters applied. Null: a list they don't get. */
export async function inboxCounts(user: WhatsAppUser, input: unknown): Promise<InboxCounts> {
  const filter = parseInput(countInput, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const values: unknown[] = [tenantId, user.id];
    const where = baseWhere(user, values, filter);
    // Every list this person could get; which of them are shown is decided with inboxOptions.
    const views = inboxViewsFor({ isAdmin: user.isTenantAdmin === true, seesEverything: seesEverything(user), hasOthers: true });
    // One pass over the chats with each one's lead and owner beside it, so nothing is looked up again for
    // every list. "Mine" here says what mineSql says, on the joined lead: the owner; for an admin also a
    // chat with no working owner. Only "unread" still asks per chat, and only for this person's own.
    const mine = `(ld."ownerId" = $2${user.isTenantAdmin ? ` or ld.id is null or not (ow.id is not null and ow."deletedAt" is null and coalesce(ow.status, 'ACTIVE') = 'ACTIVE')` : ""})`;
    const team = teamOwnerSql(user, values, "ld");
    const rule: Record<InboxView, string> = {
      MINE: mine, TEAM: team ? `(ld.id is not null and ${team})` : "false", WAITING: WAITING_SQL, UNREAD: `(${mine} and ${unreadSql(user, 2)})`, UNKNOWN: "ld.id is null", ALL: "true",
    };
    const row = (await tx.query<Partial<Record<InboxView, number>>>(
      `select ${views.map((view) => `count(*) filter (where ${rule[view]})::int as "${view}"`).join(", ")}
         from public."WhatsAppConversation" c ${LEAD_JOIN} left join "User" ow on ow.id = ld."ownerId"
        where ${where.join(" and ")}`, values)).rows[0] ?? {};
    return Object.fromEntries(INBOX_VIEWS.map((view) => [view, views.includes(view) ? row[view] ?? 0 : null])) as InboxCounts;
  });
}

/** Whether there is anyone else whose chats this person may open: a team-mate, someone below them, or a lead shared with them. */
async function inboxPerson(tx: Queryable, user: WhatsAppUser, tenantId: string): Promise<InboxPerson> {
  const everything = seesEverything(user);
  const teamId = user.teamId && (everything || recordAccessLevel(user as never) === "TEAM") ? String(user.teamId) : null;
  let hasOthers = !!(await tx.query(
    `select 1 from "User" u where u."tenantId" = $1 and u.id <> $2 and u."deletedAt" is null and (($3::text is not null and u."teamId"::text = $3) or ($4::boolean and u."managerId" = $2)) limit 1`,
    [tenantId, user.id, teamId, usesHierarchy(user as never)])).rows[0];
  if (!hasOthers && !everything) {
    const values: unknown[] = [tenantId, user.id];
    const scope = chatScopeSql(user, values);
    hasOthers = !!(await tx.query(`select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and c."lastMessageAt" is not null and ${scope} and ${teamSql(user, values)} limit 1`, values)).rows[0];
  }
  return { isAdmin: user.isTenantAdmin === true, seesEverything: everything, hasOthers };
}

/** May change a lead's owner: the rule of the lead page's own owner change. Partner logins never assign. */
async function mayAssign(user: WhatsAppUser): Promise<boolean> {
  if (isPartnerUser(user as never) || !usesLeads(user, "write")) return false;
  return assertCanChangeOwner(user as never, "LEAD", []).then(() => true, () => false);
}

/** What the page needs once: this person's lists, what they may do, and the choices for the filters. */
export async function inboxOptions(user: WhatsAppUser): Promise<InboxOptions> {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const person = await inboxPerson(tx, user, tenantId);
    const canUseLeads = usesLeads(user, "write");
    const values: unknown[] = [tenantId];
    // Only of the leads they can open themselves; a chat they have through an opportunity names no owner.
    const scope = leadOpenSql(user, values);
    // Owners of the chats this person may open: the filter never offers a name they couldn't see on a chat.
    const ownersHidden = isFieldHidden(user as never, "leads", "ownerId");
    const owners = ownersHidden ? [] : (await tx.query<{ id: string; name: string | null; teamId: string | null }>(
      `select u.id, u.name, u."teamId"::text as "teamId" from "User" u where u."tenantId" = $1 and u.id in (
         select t."ownerId" from public."WhatsAppConversation" c join "Lead" t on t.id = c."leadId" and t."tenantId" = $1 and t."deletedAt" is null
          where c."tenantId" = $1 and c."lastMessageAt" is not null and ${scope})
        order by u.name nulls last, u.id limit 500`, values)).rows;
    const teamIds = [...new Set(owners.map((owner) => owner.teamId).filter((teamId): teamId is string => !!teamId))];
    const teams = teamIds.length ? (await tx.query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and id::text = any($2::text[]) order by name, id`, [tenantId, teamIds])).rows : [];
    const numbers = (await tx.query<ChatNumber>(
      `select n.id, n."displayPhone" as phone, n."verifiedName" as name, n."isDefault" from public."WhatsAppNumber" n
        where n."tenantId" = $1 and (n."isActive" or exists (select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and c."numberId" = n.id))
        order by n."isActive" desc, n."isDefault" desc, n."createdAt", n."displayPhone"`, [tenantId])).rows;
    // The numbers this person may start a chat from (W16), the one their new chats start from first.
    const sendFrom: ChatNumber[] = (await numbersForPerson(tx, user, tenantId)).map((number) => ({ id: number.id, phone: number.phone, name: number.name, isDefault: number.isDefault }));
    return {
      me: user.id, views: inboxViewsFor(person), defaultView: defaultInboxView(person),
      owners: owners.map((owner) => ({ id: owner.id, name: owner.name ?? "Someone", teamId: owner.teamId })), teams, ownersHidden, numbers, sendFrom,
      canSend: mayUseWhatsApp(user, "write", true), canUseLeads, canAssign: await mayAssign(user),
      canAddLead: canUseLeads && !isPartnerUser(user as never) && templateAllows(user as never, "leads", "create"),
    };
  });
}

type PendingRow = { at: Date; toName: string | null; byName: string | null };
const pendingAssignment = async (tx: Queryable, tenantId: string, leadId: string) => (await tx.query<PendingRow>(
  `select r."createdAt" as at, t.name as "toName", b.name as "byName" from "PrivilegedActionRequest" r
     left join "User" t on t.id = r.payload ->> 'newOwnerId' and t."tenantId" = $1 left join "User" b on b.id = r."requestedBy" and b."tenantId" = $1
    where r."tenantId" = $1 and r."actionType" = 'DISTRIBUTION_REASSIGNMENT' and r."targetType" = 'LEAD' and r."targetId" = $2 and r.status = 'PENDING'
    order by r."createdAt" desc limit 1`, [tenantId, leadId])).rows[0] ?? null;

/** Whose chat it is now, and an owner change that still waits for approval. */
export async function chatAssignment(user: WhatsAppUser, chatId: string): Promise<ChatAssignment> {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const conversation = await requireChat(tx, user, chatId);
    const ref = recordRealtimeRef(tenantId, "WHATSAPP", chatId);
    if (!conversation.leadId) return { ref, leadId: null, owner: null, pending: null };
    const closed = (await closedLeads(tx, user, [conversation])).get(conversation.leadId);
    if (closed) return { ref, leadId: conversation.leadId, ...closedLeadFields(user, closed), owner: null, pending: null };
    const ownerHidden = isFieldHidden(user as never, "leads", "ownerId");
    const owner = (await tx.query<{ id: string | null; name: string | null }>(
      `select l."ownerId" as id, u.name from "Lead" l left join "User" u on u.id = l."ownerId" and u."tenantId" = $1 where l."tenantId" = $1 and l.id = $2`, [tenantId, conversation.leadId])).rows[0];
    const pending = await pendingAssignment(tx, tenantId, conversation.leadId);
    return {
      ref, leadId: conversation.leadId, owner: owner?.id && !ownerHidden ? { id: owner.id, name: owner.name } : null,
      pending: pending ? { toName: ownerHidden ? null : pending.toName, byName: pending.byName, at: pending.at.toISOString() } : null,
    };
  });
}

/**
 * Assigns a chat: its lead gets a new owner, through the normal owner change (reason, assignment history,
 * the workspace's approval rule and its limit on owner changes). With approval required nothing moves:
 * a request is made and the chat says it is waiting.
 */
export async function assignChat(user: WhatsAppUser, chatId: string, input: unknown): Promise<AssignResult> {
  const data = parseInput(assignInput, input);
  // The reason is optional, as on the lead's own owner change (owner's answer 19, 25 Dec 2026). The
  // assignment history and a request for approval always get one, so they say that none was given.
  const reason = data.reason?.trim() || NO_REASON;
  if (reason.length > 500) throw new WhatsAppError("REQUEST_INVALID");
  const before = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if (isPartnerUser(user as never)) throw new WhatsAppError("NOT_ALLOWED");
    const conversation = await requireChat(tx, user, chatId);
    if (!conversation.leadId) throw new WhatsAppError("CHAT_NOT_A_LEAD");
    if (conversation.leadOpen === false) throw new WhatsAppError("LEAD_CLOSED");
    // Edit rights on the lead and an Owner field that isn't read-only or hidden, as on the lead itself.
    await assertCanChangeOwner(user as never, "LEAD", [conversation.leadId]);
    const target = (await tx.query<{ id: string; name: string | null }>(
      `select id, name from "User" where "tenantId" = $1 and id = $2 and "deletedAt" is null and coalesce(status, 'ACTIVE') = 'ACTIVE'`, [tenantId, data.ownerId])).rows[0];
    if (!target) throw new WhatsAppError("ASSIGNEE_NOT_FOUND");
    const owner = (await tx.query<{ ownerId: string | null }>(`select "ownerId" from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, conversation.leadId])).rows[0];
    if (owner?.ownerId === target.id) throw new WhatsAppError("ALREADY_OWNER");
    if (await pendingAssignment(tx, tenantId, conversation.leadId)) throw new WhatsAppError("ASSIGN_WAITING_APPROVAL");
    return { tenantId, leadId: conversation.leadId, target, recipients: await chatRecipients(tx, tenantId, conversation.leadId) };
  });
  const { reassignRecordOwner } = await import("@/lib/server/distribution-engine");
  const outcome = await reassignRecordOwner(user as never, "LEAD", before.leadId, { newOwnerId: before.target.id, reason }).catch((error: unknown) => {
    const code = error instanceof Error ? error.message : "";
    if (code === "REASSIGNMENT_LIMIT_EXCEEDED") throw new WhatsAppError("ASSIGN_LIMIT_REACHED");
    if (code === "REASSIGNMENT_TARGET_USER_NOT_FOUND") throw new WhatsAppError("ASSIGNEE_NOT_FOUND");
    throw error;
  });
  if (!outcome) throw new WhatsAppError("CHAT_NOT_FOUND");
  const pendingApproval = "pendingApproval" in outcome && outcome.pendingApproval === true;
  // Open screens hear about it: the lead's chats, the inbox, and the people it left and reached.
  const visible = await inTenant(user, async (tx) => {
    const people = pendingApproval ? [] : [...new Set([...before.recipients, ...(await chatRecipients(tx, before.tenantId, before.leadId))])];
    const chats = (await tx.query<{ id: string }>(`select id from public."WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2`, [before.tenantId, before.leadId])).rows;
    for (const chat of chats) await signalChat(tx, { id: chat.id, tenantId: before.tenantId, leadId: before.leadId }, people);
    return requireChat(tx, user, chatId).then(() => true, () => false);
  });
  return { pendingApproval, ownerName: isFieldHidden(user as never, "leads", "ownerId") ? null : before.target.name, visible };
}

/**
 * The Create lead form's own rule about compulsory fields (its "is required" marks), held here as well:
 * this route is only ever called by that form. Field key -> the message beside it; empty when nothing is
 * missing. The phone is left out (the chat's number is filled in below) and so is the status (a lead
 * without one gets the workspace's first open status, as everywhere). A number or a tick box is never
 * "missing", as in the form.
 */
export function missingLeadFields(fields: Array<{ key: string; label: string; type?: string; isRequired?: boolean; isCustom?: boolean }>, form: Record<string, unknown>): Record<string, string> {
  const custom = [form.data, form.customFields].find((value) => value && typeof value === "object" && !Array.isArray(value)) as Record<string, unknown> | undefined;
  const missing: Record<string, string> = {};
  for (const field of fields) {
    if (!field.isRequired || field.key === "phone" || field.key === "status" || field.type === "NUMBER" || field.type === "BOOLEAN") continue;
    const value = field.isCustom ? custom?.[field.key] : form[field.key];
    const empty = value === null || value === undefined || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);
    if (empty) missing[field.key] = `${field.label} is required`;
  }
  return missing;
}

/**
 * A chat from someone who isn't a lead yet becomes a lead, through the CRM's normal Create lead form
 * (owner's answer 18, 25 Dec 2026). `input` is what that form sends to the leads list: the lead is made by
 * the normal lead creation (the creator owns it, as for every lead a person adds; field rules, dependent
 * dropdowns and duplicate rules as there), and the chat is linked to it in the same step. The phone is
 * never taken from the form: the server fills in the chat's number, so a person who may not see numbers
 * needs none. Returns the new lead as the leads list does (hidden fields left out), and its id.
 */
export async function addLeadFromChat(user: WhatsAppUser, chatId: string, input: unknown): Promise<Record<string, unknown> & { leadId: string }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new WhatsAppError("REQUEST_INVALID");
  const form = input as Record<string, unknown>;
  if (["name", "email", "company", "source", "status"].some((key) => form[key] !== undefined && form[key] !== null && typeof form[key] !== "string")) throw new WhatsAppError("REQUEST_INVALID");
  const afterCommit: Array<() => Promise<unknown>> = [];
  const created = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if (isPartnerUser(user as never) || !usesLeads(user, "write")) throw new WhatsAppError("NOT_ALLOWED");
    assertLeadAction(user as never, "create");
    // Locked, so two clicks make one lead.
    const conversation = await requireChat(tx, user, chatId, true);
    if (conversation.leadId) throw new WhatsAppError("CHAT_LINKED");
    // The same customer can have a chat on two of our numbers: one at a time for a phone, so two people
    // pressing the button on those two chats in the same moment make one lead, not two.
    if (conversation.contactPhone) await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`whatsapp-add-lead:${tenantId}:${conversation.contactPhone}`]);
    // One lead with this number would have been linked by itself when the customer wrote; several were left unlinked on purpose.
    if ((await leadsWithPhone(tx, tenantId, conversation.contactPhone)).length) throw new WhatsAppError("LEAD_WITH_NUMBER_EXISTS");
    // A compulsory field left empty is refused with a message beside each field, as a field rule is: the form shows them.
    const missing = missingLeadFields((await getObjectMetadataForTenant("lead", tenantId))?.fields ?? [], form);
    if (Object.keys(missing).length) throw new FieldRuleError(missing, Object.keys(missing).length === 1 ? Object.values(missing)[0] : "Fill in the fields marked as required.");
    const { createLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    // The chat's number, whatever the form sent; a chat known only by a WhatsApp username has none, and
    // then the form's own phone box counts. A source left empty says where the lead came from.
    const payload = { ...form, name: String(form.name).trim(), phone: conversation.contactPhone ?? form.phone, source: (typeof form.source === "string" && form.source.trim()) || "WhatsApp" };
    const lead = (await createLeadForTenant(user as never, payload, null, { tx: tx as never, afterCommit }, { creatorOwns: true })) as Record<string, unknown> & { id: string };
    await signalChat(tx, await linkLead(tx, conversation, lead.id), await chatRecipients(tx, tenantId, lead.id));
    await createAuditLog(user as never, "UPDATE", "LEAD", lead.id, null, null, { whatsappChatLinked: chatId }, tx as never);
    return lead;
  });
  // Automations and the rest of what follows a new lead, once it is saved; they never undo it.
  for (const run of afterCommit) await run().catch(() => undefined);
  return { ...created, leadId: created.id };
}
