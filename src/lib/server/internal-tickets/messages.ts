import { randomUUID } from "crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { mentionsIn, messageText, type MessageBlock, type MessageDoc, type MessageInline, type MessageParagraph } from "@/lib/internal-tickets/message-doc";
import { ENDED_STATUSES, WORKING_STATUSES, type TicketEvent, type TicketMessage, type TicketMessages, type TicketWriting } from "@/lib/internal-tickets/types";
import { ticketViewer, type TicketSides, type TicketUser, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { addFollowers } from "@/lib/server/internal-tickets/actions";
import { claimFiles, fileIdsOf } from "@/lib/server/internal-tickets/answers";
import { nameSql } from "@/lib/server/internal-tickets/categories";
import { TicketError, ticketInputError, ticketMoved } from "@/lib/server/internal-tickets/errors";
import { readTicketAlerts, sendTicketAlerts, signalTicket, type TicketAlert } from "@/lib/server/internal-tickets/notify";
import { accessOf } from "@/lib/server/internal-tickets/people";
import { activeStaff, messageFrom } from "@/lib/server/internal-tickets/raise";
import { raiserHasLeft, ticketRights } from "@/lib/server/internal-tickets/rights";
import { addEvent, clockFor, followerIds, markMentioned, markRead, openTicketFor, peopleOf, personNames, resumeDeadline, staysNew, updateTicket, waitingTeam, type TicketRow } from "@/lib/server/internal-tickets/store";
import { hideContactsInText, hideContactsInValue } from "@/lib/server/record-privacy";
import { recordRealtimeRef, signalRecordChanged } from "@/lib/server/realtime-record-refs";

// The chat of a ticket. A MESSAGE is for everyone who can open it. A NOTE is for the side that handles it and is
// never sent to anyone else: not in the list, the count, an alert, a file or the "is writing" line.

const EDIT_MINUTES = 15;
const PAGE = 50;

const sendSchema = z.object({
  kind: z.enum(["MESSAGE", "NOTE"]).default("MESSAGE"),
  body: z.unknown().optional(),
  fileIds: z.unknown().optional(),
  /** What to do about someone mentioned who can't see it: add them as a follower, or send it without telling them. */
  mentions: z.enum(["ADD", "SKIP"]).nullish(),
  requestKey: z.string().min(8).max(100).nullish(),
});

/** Mentions of people who work here, under their real names; anyone else becomes plain text. */
function withRealNames(doc: MessageDoc, names: ReadonlyMap<string, string>): MessageDoc {
  const inline = (part: MessageInline): MessageInline => {
    if (part.type !== "mention") return part;
    const name = names.get(part.attrs.id);
    return name ? { type: "mention", attrs: { id: part.attrs.id, label: name.slice(0, 200) } } : { type: "text", text: `@${part.attrs.label}` };
  };
  const paragraph = (node: MessageParagraph): MessageParagraph => (node.content ? { ...node, content: node.content.map(inline) } : node);
  return { type: "doc", content: doc.content.map((block): MessageBlock => (block.type === "paragraph" ? paragraph(block) : { ...block, content: block.content.map((item) => ({ ...item, content: item.content.map(paragraph) })) })) };
}

type Mentioned = { doc: MessageDoc; ids: string[]; cantSee: Array<{ id: string; name: string }> };
async function checkMentions(tx: Queryable, row: TicketRow, viewer: TicketViewer, doc: MessageDoc, note: boolean): Promise<Mentioned> {
  const asked = mentionsIn(doc);
  if (asked.length > 20) throw new TicketError("Mention up to 20 people in one message.");
  const people = await activeStaff(row.tenantId, asked, tx);
  const access = await accessOf(row, people.map((person) => person.id), tx);
  const sees = note ? access.handling : access.canOpen;
  return {
    doc: withRealNames(doc, new Map(people.map((person) => [person.id, person.name]))),
    ids: people.map((person) => person.id).filter((id) => sees.has(id) && id !== viewer.id),
    cantSee: people.filter((person) => !sees.has(person.id) && person.id !== viewer.id),
  };
}

const nameList = (people: Array<{ name: string }>) => people.map((person) => person.name).join(", ");

export async function sendTicketMessage(user: TicketUser, ticketId: string, value: unknown): Promise<{ id: string }> {
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  const parsed = sendSchema.safeParse(value ?? {});
  if (!parsed.success) throw ticketInputError(parsed.error);
  const input = parsed.data;
  const note = input.kind === "NOTE";
  const fileIds = fileIdsOf(input.fileIds);
  const body = messageFrom(input.body, !fileIds.length);

  const { row, alerts, id } = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    const { row, sides, category } = await openTicketFor(viewer, ticketId, tx, true);
    const can = ticketRights(viewer, row, sides, category.config, await raiserHasLeft(row, tx));
    if (note ? !can.note : !can.reply) throw ticketMoved(note ? "You can't write a team note here now." : ENDED_STATUSES.includes(row.status) ? "This ticket is closed, so nothing can be added." : "Follow this ticket first to write in it.");
    const again = input.requestKey ? await queryOne<{ id: string }>(`select id from "InternalTicketMessage" where "ticketId" = $1 and "authorId" = $2 and "requestKey" = $3`, [row.id, viewer.id, input.requestKey], tx) : null;
    if (again) return { row, alerts: [] as TicketAlert[], id: again.id };

    const mentioned = await checkMentions(tx, row, viewer, body, note);
    let told = mentioned.ids;
    if (mentioned.cantSee.length && input.mentions !== "SKIP") {
      const canAdd = !note && can.addFollower;
      if (input.mentions !== "ADD" || !canAdd) {
        const who = nameList(mentioned.cantSee);
        throw new TicketError(
          note ? `${who} can't see team notes on this ticket.` : row.visibility === "PRIVATE" ? `${who} can't open this private ticket.` : `${who} can't open this ticket.`,
          409, null, { reason: "MENTION_CANT_SEE", people: mentioned.cantSee, canAdd });
      }
      const added = await addFollowers(tx, row, viewer.id, mentioned.cantSee.map((person) => person.id));
      if (added.length) await addEvent(tx, row, viewer.id, { event: "FOLLOWER_ADDED", names: added.map((person) => person.name) });
      told = [...told, ...mentioned.cantSee.map((person) => person.id)];
    }

    const id = randomUUID();
    await execute(`insert into "InternalTicketMessage" (id, "tenantId", "ticketId", kind, "authorId", body, text, mentions, "requestKey", "createdAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())`,
      [id, tenantId, row.id, input.kind, viewer.id, jsonbParam(mentioned.doc), messageText(mentioned.doc), told, input.requestKey ?? null], tx);
    await markMentioned(tx, tenantId, row.id, told);
    await claimFiles(tx, { tenantId, userId: viewer.id, ticketId: row.id, messageId: id, fileIds });
    const now = new Date();
    const me = (await personNames(tenantId, [viewer.id], tx)).get(viewer.id) ?? "A colleague";
    const alerts: TicketAlert[] = [{ userIds: told, title: `${me} mentioned you`, type: "MENTION" }];
    if (note) {
      await updateTicket(tx, row, {}, { quiet: true });
      // Whoever wrote a note before, and is still on this side.
      const writers = (await query<{ authorId: string }>(`select distinct "authorId" from "InternalTicketMessage" where "ticketId" = $1 and kind = 'NOTE' and "authorId" is not null`, [row.id], tx)).map((entry) => entry.authorId);
      const { handling } = await accessOf(row, [...writers, ...(await peopleOf(row, tx))].filter((entry) => entry !== viewer.id), tx);
      alerts.push({ userIds: [...writers, row.handlerId].filter((entry) => entry && handling.has(entry)), title: `${me} wrote a team note`, type: "MESSAGE" });
      await clearWriting(tx, row.id, viewer.id);
      if (!(await staysNew(tx, tenantId, row.id, viewer.id, sides.handling))) await markRead(tx, tenantId, row.id, viewer.id);
      // Only the ones on this side get a signal of their own; the raiser's open page reads again and finds nothing new.
      await signalTicket(tx, tenantId, row.id, [viewer.id, ...handling, ...told]);
      return { row, alerts, id };
    }
    if (sides.handling && !sides.raiser && WORKING_STATUSES.includes(row.status)) {
      await updateTicket(tx, row, { ...(row.firstRepliedAt ? {} : { firstRepliedAt: now }), ...(row.status === "OPEN" ? { status: "IN_PROGRESS" } : {}) });
    } else if (sides.raiser && row.status === "WAITING_RAISER") {
      await updateTicket(tx, row, { status: "IN_PROGRESS", ...resumeDeadline(row, await clockFor(tenantId, category.config, tx), now) });
      await addEvent(tx, row, viewer.id, { event: "ANSWERED" });
    } else {
      // "It still doesn't work" after "resolved": it doesn't close by itself while they are talking about it.
      await updateTicket(tx, row, sides.raiser && row.status === "RESOLVED" ? { closeAt: new Date(now.getTime() + category.config.closeAfterDays * 86_400_000) } : {});
    }
    await clearWriting(tx, row.id, viewer.id);
    await markRead(tx, tenantId, row.id, viewer.id);
    const others = [
      row.raiserId, row.raisedForId, row.handlerId, ...(row.status === "WAITING_APPROVAL" ? row.approverIds : []),
      ...(row.handlerId || !row.openedAt ? [] : await waitingTeam(row, tx)), ...(row.visibility === "PRIVATE" ? [] : await followerIds(row.id, tx)),
    ];
    alerts.push({ userIds: others, title: `${me} wrote in a ticket`, type: "MESSAGE" });
    await signalTicket(tx, tenantId, row.id, [viewer.id, ...told, ...others, ...(await peopleOf(row, tx))]);
    return { row, alerts, id };
  });
  await sendTicketAlerts(tenantId, row, alerts, user.id);
  return { id };
}

const clearWriting = (tx: Queryable, ticketId: string, userId: string) => execute(`update "InternalTicketRead" set "writingUntil" = null where "ticketId" = $1 and "userId" = $2`, [ticketId, userId], tx);

// --- Reading ---

/** A message without the numbers and addresses this person may not see, also one that is half in bold. */
export function hideContactsInDoc(reader: TicketUser, doc: MessageDoc): MessageDoc {
  if (hideContactsInValue(reader as any, doc) === doc || !Array.isArray(doc?.content)) return doc;
  type Text = Extract<MessageInline, { type: "text" }>;
  const paragraph = (node: MessageParagraph): MessageParagraph => {
    if (!node.content) return node;
    const out: MessageInline[] = [];
    let run: Text[] = [];
    const flush = () => {
      const alone = run.map((part) => hideContactsInValue(reader as any, part));
      const together = hideContactsInText(reader as any, run.map((part) => part.text).join(""));
      if (alone.map((part) => part.text).join("") === together) out.push(...alone);
      else out.push({ type: "text", text: together });
      run = [];
    };
    for (const part of node.content) {
      if (part.type === "text") { run.push(part); continue; }
      flush();
      out.push(part.type === "mention" ? { ...part, attrs: { ...part.attrs, label: hideContactsInText(reader as any, part.attrs.label) } } : part);
    }
    flush();
    return { ...node, content: out };
  };
  return { ...doc, content: doc.content.map((block): MessageBlock => (block.type === "paragraph" ? paragraph(block) : { ...block, content: block.content.map((item) => ({ ...item, content: item.content.map(paragraph) })) })) };
}

type MessageRow = {
  id: string; kind: "MESSAGE" | "NOTE" | "EVENT"; authorId: string | null; authorName: string | null; body: any; createdAt: Date; editedAt: Date | null; deletedAt: Date | null; hasEarlier: boolean;
  files: Array<{ id: string; filename: string; contentType: string | null; byteSize: number }>;
};
/** What this person may see of the chat: `(…)` over "InternalTicketMessage" m. */
export const visibleMessageSql = (handling: boolean) => (handling ? "true" : `(m.kind = 'MESSAGE' or (m.kind = 'EVENT' and coalesce(m.body ->> 'teamOnly', 'false') <> 'true'))`);
const canEditNow = (viewer: TicketViewer, row: TicketRow, message: Pick<MessageRow, "kind" | "authorId" | "createdAt" | "deletedAt">) =>
  message.kind !== "EVENT" && message.authorId === viewer.id && !message.deletedAt && !ENDED_STATUSES.includes(row.status) && Date.now() - new Date(message.createdAt).getTime() < EDIT_MINUTES * 60_000;
/** Admins may read how a message was; in a private ticket only the ones named for it. */
export const canSeeEarlier = (viewer: TicketViewer, sides: TicketSides) => viewer.admin && (sides.admin || sides.named);

export async function readTicketMessages(user: TicketUser, ticketId: string, options: { before?: string | null; limit?: number } = {}): Promise<TicketMessages> {
  const viewer = await ticketViewer(user);
  const { row, sides } = await openTicketFor(viewer, ticketId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? PAGE) || PAGE, 1), 200);
  const rows = await query<MessageRow>(
    `select m.id, m.kind, m."authorId", (select ${nameSql} from "User" u where u."tenantId" = $1 and u.id = m."authorId") as "authorName", m.body, m."createdAt", m."editedAt", m."deletedAt", jsonb_array_length(m.earlier) > 0 as "hasEarlier",
            coalesce((select json_agg(json_build_object('id', f.id, 'filename', f.filename, 'contentType', f."contentType", 'byteSize', f."byteSize") order by f."createdAt", f.id) from "InternalTicketFile" f where f."messageId" = m.id), '[]'::json) as files
       from "InternalTicketMessage" m
      where m."tenantId" = $1 and m."ticketId" = $2 and ${visibleMessageSql(sides.handling)}
        and ($3::text is null or (m."createdAt", m.id) < (select b."createdAt", b.id from "InternalTicketMessage" b where b."ticketId" = $2 and b.id = $3))
      order by m."createdAt" desc, m.id desc limit $4`,
    [viewer.tenantId, row.id, options.before ?? null, limit + 1]);
  const earlier = canSeeEarlier(viewer, sides);
  return { hasOlder: rows.length > limit, items: rows.slice(0, limit).reverse().map((message) => toMessage(viewer, row, sides, message, earlier)) };
}

function toMessage(viewer: TicketViewer, row: TicketRow, sides: TicketSides, message: MessageRow, earlier: boolean): TicketMessage {
  const reader = viewer.user as any;
  const mine = message.authorId === viewer.id;
  const deleted = !!message.deletedAt;
  const own = canEditNow(viewer, row, message);
  let event: TicketEvent | null = null;
  if (message.kind === "EVENT") {
    event = { ...(message.body as TicketEvent) };
    // Why it was assigned is between the people who handle it.
    if (event.event === "REASSIGNED" && !sides.handling) delete event.reason;
    if (event.reason && !mine) event.reason = hideContactsInText(reader, event.reason);
  }
  return {
    id: message.id, kind: message.kind, mine, deleted, event,
    author: message.authorId ? { id: message.authorId, name: message.authorName ?? "Someone who left" } : null,
    // Numbers and addresses this person may not see stay hidden here too, except in their own words.
    body: message.kind === "EVENT" || deleted ? null : mine ? message.body : hideContactsInDoc(reader, message.body),
    files: deleted ? [] : message.files,
    createdAt: new Date(message.createdAt).toISOString(), edited: !!message.editedAt && !deleted,
    canEdit: own, canDelete: own, canSeeEarlier: earlier && message.hasEarlier,
  };
}

/** One message of a ticket this person can open and may see. */
async function findMessage(viewer: TicketViewer, ticketId: string, messageId: string, client?: Queryable, lock = false) {
  const ticket = await openTicketFor(viewer, ticketId, client, lock);
  const message = await queryOne<{ id: string; kind: "MESSAGE" | "NOTE" | "EVENT"; authorId: string | null; body: any; text: string; mentions: string[]; earlier: any[]; createdAt: Date; editedAt: Date | null; deletedAt: Date | null }>(
    `select m.id, m.kind, m."authorId", m.body, m.text, m.mentions, m.earlier, m."createdAt", m."editedAt", m."deletedAt" from "InternalTicketMessage" m where m."tenantId" = $1 and m."ticketId" = $2 and m.id = $3 and ${visibleMessageSql(ticket.sides.handling)}`,
    [viewer.tenantId, ticketId, messageId], client);
  if (!message) throw new TicketError("This message isn't there any more.", 404);
  return { ...ticket, message };
}

export async function editTicketMessage(user: TicketUser, ticketId: string, messageId: string, value: unknown) {
  const viewer = await ticketViewer(user);
  const doc = messageFrom((value as any)?.body, false);
  await withTransaction({ id: user.id, tenantId: viewer.tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    const { row, message } = await findMessage(viewer, ticketId, messageId, tx, true);
    if (!canEditNow(viewer, row, message)) throw ticketMoved(`A message can be changed for ${EDIT_MINUTES} minutes after it is sent.`);
    const files = await queryOne(`select id from "InternalTicketFile" where "messageId" = $1 limit 1`, [message.id], tx);
    if (!messageText(doc) && !files) throw new TicketError("Write a message, or delete it instead.");
    // Nobody new is told by an edit; a mention of someone who can't see it stays a name.
    const mentioned = await checkMentions(tx, row, viewer, doc, message.kind === "NOTE");
    await execute(`update "InternalTicketMessage" set earlier = earlier || $3::jsonb, body = $4, text = $5, "editedAt" = now() where "tenantId" = $1 and id = $2`,
      [viewer.tenantId, message.id, jsonbParam([{ body: message.body, at: (message.editedAt ?? message.createdAt) }]), jsonbParam(mentioned.doc), messageText(mentioned.doc)], tx);
    await signalRecordChanged(tx, { tenantId: viewer.tenantId, entityType: "TICKET", entityId: row.id });
  });
}

export async function deleteTicketMessage(user: TicketUser, ticketId: string, messageId: string) {
  const viewer = await ticketViewer(user);
  await withTransaction({ id: user.id, tenantId: viewer.tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    const { row, message } = await findMessage(viewer, ticketId, messageId, tx, true);
    if (!canEditNow(viewer, row, message)) throw ticketMoved(`A message can be deleted for ${EDIT_MINUTES} minutes after it is sent.`);
    await execute(`update "InternalTicketMessage" set earlier = earlier || $3::jsonb, body = '{}'::jsonb, text = '', mentions = '{}', "deletedAt" = now() where "tenantId" = $1 and id = $2`,
      [viewer.tenantId, message.id, jsonbParam([{ body: message.body, at: (message.editedAt ?? message.createdAt) }])], tx);
    const people = await peopleOf(row, tx);
    if (message.mentions.length) await execute(`update "InternalTicketRead" r set mentioned = false where r."ticketId" = $1 and r."userId" = any($2::text[]) and not exists (select 1 from "InternalTicketMessage" m where m."ticketId" = $1 and r."userId" = any(m.mentions))`, [row.id, message.mentions], tx);
    await signalTicket(tx, viewer.tenantId, row.id, people);
  });
}

/** How a message read before it was edited or deleted, oldest first, for the admins who may see it. */
export async function earlierVersions(user: TicketUser, ticketId: string, messageId: string): Promise<Array<{ body: MessageDoc; at: string }>> {
  const viewer = await ticketViewer(user);
  const { sides, message } = await findMessage(viewer, ticketId, messageId);
  if (!canSeeEarlier(viewer, sides)) throw new Error("FORBIDDEN");
  return message.earlier.map((entry) => ({ body: hideContactsInDoc(user, entry.body), at: new Date(entry.at).toISOString() }));
}

// --- Read and writing marks ---

export async function readTicket(user: TicketUser, ticketId: string) {
  const viewer = await ticketViewer(user);
  const { row } = await openTicketFor(viewer, ticketId);
  await markRead(undefined, viewer.tenantId, row.id, viewer.id);
  await readTicketAlerts(viewer.tenantId, viewer.id, row.id);
  await withTransaction({ id: user.id, tenantId: viewer.tenantId, roleId: user.roleId ?? null } as any, (tx) => signalRecordChanged(tx, { tenantId: viewer.tenantId, entityType: "TICKET", entityId: `user:${viewer.id}` }));
}

const WRITING_SECONDS = 8;
export async function markWriting(user: TicketUser, ticketId: string, value: unknown) {
  const { writing, note } = z.object({ writing: z.boolean().catch(true), note: z.boolean().catch(false) }).parse(value ?? {});
  const viewer = await ticketViewer(user);
  const { row, sides, category } = await openTicketFor(viewer, ticketId);
  const can = ticketRights(viewer, row, sides, category.config, false);
  if (note ? !can.note : !can.reply) return;
  await withTransaction({ id: user.id, tenantId: viewer.tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    await execute(
      `insert into "InternalTicketRead" ("ticketId", "userId", "tenantId", "writingUntil", "writingNote") values ($1,$2,$3,case when $4 then now() + make_interval(secs => ${WRITING_SECONDS}) end,$5)
       on conflict ("ticketId", "userId") do update set "writingUntil" = excluded."writingUntil", "writingNote" = excluded."writingNote"`, [row.id, viewer.id, viewer.tenantId, writing, note], tx);
    await signalRecordChanged(tx, { tenantId: viewer.tenantId, entityType: "TICKET", entityId: `writing:${row.id}` });
  });
}
export async function whoIsWriting(user: TicketUser, ticketId: string): Promise<TicketWriting> {
  const viewer = await ticketViewer(user);
  const { row, sides } = await openTicketFor(viewer, ticketId);
  return {
    people: await query(`select u.id, ${nameSql} as name from "InternalTicketRead" r join "User" u on u.id = r."userId" where r."tenantId" = $1 and r."ticketId" = $2 and r."userId" <> $3 and r."writingUntil" > now() and (not r."writingNote" or $4) order by lower(${nameSql}) limit 5`,
      [viewer.tenantId, row.id, viewer.id, sides.handling]),
  };
}
export const ticketRefs = (tenantId: string, ticketId: string) => ({ ticket: recordRealtimeRef(tenantId, "TICKET", ticketId), writing: recordRealtimeRef(tenantId, "TICKET", `writing:${ticketId}`) });
