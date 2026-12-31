import { z } from "zod";
import { canUseModule } from "@/lib/module-access";
import { hideForCaller } from "@/lib/server/mcp/hide";
import { activityContactLabels, chatMessageShape, HELD_BACK, listRecordMessages, messageTextHeldBack, proveRecord, readRecordMessage, whatsAppRefusal, withoutCustomerLinks } from "@/lib/server/mcp/messages";
import { decodeFeedCursor, getRecordFeedForUser } from "@/lib/server/record-feed";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { getChat } from "@/lib/server/whatsapp/conversations";
import { mayUseWhatsApp } from "@/lib/server/whatsapp/access";
import { listInbox } from "@/lib/server/whatsapp/inbox";
import { templateAllows } from "@/lib/template-actions";
import type { ChatMessage } from "@/lib/whatsapp/chat-types";
import type { InboxChat } from "@/lib/whatsapp/inbox";
import type { FeedField } from "@/types/record-feed";
import { compact, cut, pageInput, pageOf, personId, plainId, recordId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { defineTool, ToolError, type McpModule, type ToolContext } from "@/mcp/types";

type User = any;
type Caller = ToolContext["caller"];
const EVERYONE = ["PERSON", "AGENT"] as const;
const recordInput = { recordType: z.enum(["LEAD", "OPPORTUNITY"]), recordId: recordId("(?:lead|opportunity)", "The lead's or opportunity's id") };
const cursorInput = z.string().min(1).max(400).optional();
const limitInput = pageInput.limit;

/** Dates in a cursor or a filter are checked here: the CRM's own functions quietly ignore a wrong one. */
const wrongCursor = () => new ToolError("That place in the list isn't valid. Use `next` exactly as the last answer gave it, or leave it out.");

function readPlace(cursor: string | undefined) {
  if (!cursor) return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown[];
    if (typeof at === "string" && typeof id === "string" && !Number.isNaN(Date.parse(at)) && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return { at: new Date(at).toISOString(), id };
  } catch { /* refused below */ }
  throw wrongCursor();
}
const placeOf = (message: { at: string | Date; id: string }) => Buffer.from(JSON.stringify([new Date(message.at).toISOString(), message.id])).toString("base64url");

/** Leads or Opportunities is enough, as on the Chats page; the workspace's choice for partner logins is checked when the chats are read. */
const CHATS = { allowed: (user: User) => mayUseWhatsApp(user, "read", true) };

/** The record a chat is about: the opportunity, where the account has the chat through one and can't open the lead. */
const chatRecord = (chat: Pick<InboxChat, "leadId" | "leadClosed" | "opportunityId">) => (chat.leadClosed
  ? { opportunity: chat.opportunityId ? { id: chat.opportunityId, url: recordLink("opportunity", chat.opportunityId) } : null }
  : { lead: chat.leadId ? { id: chat.leadId, url: recordLink("lead", chat.leadId) } : null });

function chatShape(caller: Caller, chat: InboxChat) {
  return compact({
    id: chat.id, name: chat.name, phone: caller.showContacts ? chat.phone : null, ...chatRecord(chat),
    owner: chat.ownerId ? compact({ id: chat.ownerId, name: chat.ownerName?.includes("@") ? null : chat.ownerName }) : null, account: chat.number.name,
    lastMessageAt: chat.lastMessageAt, waitingSince: chat.waitingSince, unread: (caller.kind === "PERSON" && chat.unread) || null, canReplyFreely: !!chat.window?.open,
    lastMessage: chat.preview.text ? compact({ text: chat.preview.text, from: chat.preview.direction === "IN" ? "customer" : "us" }) : null,
  });
}

/** An entry's facts by their label. The label becomes the key, so the last hiding step sees what it holds. */
function facts(details: FeedField[], leaveOut: ReadonlySet<string>, contacts: ReadonlySet<string>) {
  const result: Record<string, unknown> = {};
  for (const { label, type, value, href } of details) {
    // A link on a fact is a recording; who added it and when are in the entry itself.
    if (href || leaveOut.has(label) || value === null || value === undefined || value === "") continue;
    const plain = Array.isArray(value) ? value.filter((item) => typeof item !== "object") : typeof value === "object" ? null : value;
    if (plain === null) continue;
    result[label] = contacts.has(label) ? null : typeof plain === "string" ? cut(withoutCustomerLinks(plain), type === "LONG_TEXT" ? 1_500 : 500) : plain;
  }
  return result;
}
const NOT_FACTS = new Set(["Added", "Last modified", "Recording"]);
const NOT_FACTS_HELD_BACK = new Set([...NOT_FACTS, "Subject", "Message", "Notes"]);

export const messagesModule: McpModule = {
  key: "messages",
  label: "Emails, WhatsApp chats and the timeline",
  tools: [
    defineTool({
      name: "list_messages",
      title: "List a record's messages",
      description: "Emails, SMS and WhatsApp messages of one lead or opportunity, newest first, with their status and the beginning of the text. get_message has an email's full text; for WhatsApp, read_chat has the whole conversation. An opportunity's WhatsApp messages are those of its lead, who has one chat.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "activities", need: "read" }, choices: ["recordType", "channel"],
      input: z.strictObject({ ...recordInput, channel: z.enum(["EMAIL", "WHATSAPP", "SMS"]).optional(), ...pageInput }),
      async run({ reader }, input) {
        const found = await listRecordMessages(reader, { type: input.recordType, recordId: input.recordId, channel: input.channel, page: input.page, limit: input.limit });
        return {
          data: { ...pageOf({ total: found.total, page: input.page, last_page: Math.max(1, Math.ceil(found.total / input.limit)) }), messages: found.messages.map((message) => compact(message)) },
          recordType: input.recordType, recordIds: [input.recordId], count: Math.max(1, found.messages.length),
        };
      },
    }),
    defineTool({
      name: "get_message",
      title: "Read an email or SMS",
      description: "One sent email or SMS with its text and what happened to it (delivered, opened, bounced). The id comes from list_messages or get_timeline. For WhatsApp use read_chat.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "activities", need: "read" },
      input: z.strictObject({ messageId: plainId("The message's id") }),
      async run({ reader }, { messageId }) {
        const { message, type, recordId: id } = await readRecordMessage(reader, messageId);
        return { data: compact({ ...message, [type === "LEAD" ? "lead" : "opportunity"]: { id, url: recordLink(type === "LEAD" ? "lead" : "opportunity", id) } }), recordType: type, recordIds: [id] };
      },
    }),
    defineTool({
      name: "list_chats",
      title: "List WhatsApp chats",
      description: "WhatsApp conversations this account may open, newest first; WAITING has the customers who wait for a reply, longest first. UNKNOWN: people who aren't leads yet.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["COMMUNICATIONS_WHATSAPP"], permission: CHATS, choices: ["view"],
      input: z.strictObject({
        view: z.enum(["ALL", "WAITING", "UNKNOWN", "MINE", "TEAM", "UNREAD"]).default("ALL"),
        search: z.string().trim().min(2).max(80).optional().describe("A part of the person's name. To find someone by phone number, use the search tool."),
        owner: personId.optional(), teamId: plainId("Chats of this team's leads, from list_teams").optional(), next: cursorInput.describe("`next` of the last answer, for more"), limit: limitInput,
      }),
      async run({ caller, reader }, input) {
        if (caller.kind === "AGENT" && ["MINE", "TEAM", "UNREAD"].includes(input.view)) throw new ToolError("An agent has no chats of its own. Use ALL or WAITING, with an owner if you like.");
        const hidden = isFieldHidden(reader as User, "leads", "phone") || isFieldHidden(reader as User, "leads", "email");
        // A name can be a number: with numbers hidden, no digit may be tried.
        if (input.search && hidden && /[\d@]/.test(input.search)) throw new ToolError("Phone numbers are hidden here, so chats can only be searched by name, without digits. The search tool finds a lead by a whole number.");
        if ((input.owner || input.teamId) && isFieldHidden(reader as User, "leads", "ownerId")) throw new Error("FORBIDDEN");
        const found = await listInbox(reader as User, {
          view: input.view, search: input.search ?? "", limit: input.limit, ...(input.owner ? { owner: input.owner === "me" ? reader.id : input.owner } : {}), ...(input.teamId ? { team: input.teamId } : {}),
          ...(input.next ? { after: input.next } : {}),
        }).catch((error) => { throw whatsAppRefusal(error); });
        // A match on a part of the name that is hidden here would confirm it, so such a chat isn't listed.
        const chats = found.chats.filter((chat) => !input.search || !hidden || String(hideForCaller(caller, chat.name)).toLowerCase().includes(input.search.toLowerCase()));
        return { data: { chats: chats.map((chat) => chatShape(caller, chat)), ...compact({ next: found.next }) }, recordType: "WHATSAPP_CHAT", recordIds: chats.map((chat) => chat.id) };
      },
    }),
    defineTool({
      name: "read_chat",
      title: "Read a WhatsApp chat",
      description: "The messages of one WhatsApp conversation, oldest first, beginning with the latest part. Reading it here doesn't mark it as read. Give `next` for older messages.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["COMMUNICATIONS_WHATSAPP"], permission: CHATS,
      input: z.strictObject({ chatId: plainId("The chat's id, from list_chats or list_messages"), next: cursorInput.describe("`next` of the last answer, for older messages"), limit: limitInput }),
      async run({ caller, reader }, input) {
        const found = await getChat(reader as User, input.chatId, readPlace(input.next)).catch((error) => { throw whatsAppRefusal(error); });
        const messages = found.messages.slice(-input.limit) as unknown as ChatMessage[];
        const older = found.hasMore || found.messages.length > messages.length;
        const chat = found.chat;
        return {
          data: { ...compact({
            id: chat.id, name: chat.name, phone: caller.showContacts ? chat.phone : null, ...chatRecord(chat),
            owner: chat.ownerName?.includes("@") ? null : chat.ownerName, account: chat.number.name, canReplyFreely: !!chat.window?.open, replyUntil: chat.window?.closesAt,
            next: older && messages[0] ? placeOf(messages[0]) : null,
          }), messages: messages.map((message) => compact(chatMessageShape(message, input.limit > 20 ? 1_500 : 4_000))) },
          recordType: "WHATSAPP_CHAT", recordIds: [chat.id], count: Math.max(1, messages.length),
        };
      },
    }),
    defineTool({
      name: "get_timeline",
      title: "Read a record's timeline",
      description: "Everything that happened with one lead or opportunity, newest first: calls, emails, WhatsApp, meetings, page visits, notes, and what was deleted. The best way to catch up on a record.",
      version: 1, level: "read", callers: EVERYONE, permission: { none: "The record itself has to be open to the account, with its module's level; without the activities level only its notes are given." }, choices: ["recordType", "show"],
      input: z.strictObject({
        ...recordInput, show: z.enum(["ALL", "NOTES"]).default("ALL"), typeId: plainId("Only this kind of activity, from list_activity_types").optional(),
        since: z.iso.date().optional().describe("Only from this day on, e.g. 2026-12-01"), next: cursorInput.describe("`next` of the last answer, for older entries"), limit: limitInput,
      }),
      async run({ caller, reader }, input) {
        const user = reader as User;
        await proveRecord(reader, input.recordType, input.recordId);
        const activities = canUseModule(user, "activities", "read");
        if (input.typeId && (!activities || !templateAllows(user, "activities", "view", input.typeId))) throw new Error("FORBIDDEN");
        if (input.next && !decodeFeedCursor(input.next)) throw wrongCursor();
        const [page, contactLabels] = await Promise.all([
          getRecordFeedForUser(user, input.recordType, input.recordId, { cursor: input.next, kind: input.typeId ?? (input.show === "NOTES" ? "notes" : "all"), since: input.since, limit: input.limit }),
          caller.showContacts ? new Set<string>() : activityContactLabels(reader),
        ]);
        // The CRM's timeline doesn't take a hidden lead name out of an email ("Dear Devi"), so there it counts too.
        const held = messageTextHeldBack(reader) || isFieldHidden(user, "leads", "name");
        const entry = (item: (typeof page.items)[number]) => {
          // Of something deleted only that it was: its last text is no longer part of the record.
          const base = { id: item.id, at: item.at, what: item.title, by: item.addedBy?.text?.includes("@") ? null : item.addedBy?.text };
          if (item.kind === "deleted") return compact(base);
          if (item.note) return compact({ ...base, pinned: item.note.isPinned || null, text: cut(item.note.content, 1_500) });
          // An email or SMS: its words can hold a hidden field's value (see messageTextHeldBack).
          const written = !item.whatsapp && (!!item.message || item.details.some((detail) => detail.label === "Channel"));
          const details = facts(item.details, written && held ? NOT_FACTS_HELD_BACK : NOT_FACTS, contactLabels);
          return compact({
            ...base, result: item.outcome?.label, text: written && held ? HELD_BACK : Object.keys(details).some((label) => ["Notes", "Message", "Subject"].includes(label)) || !item.excerpt ? null : withoutCustomerLinks(item.excerpt), details,
            // A push into the CRM: what was passed and what became of it, without the fields hidden here.
            passed: item.capture?.filter((field) => caller.showContacts || !["PHONE", "EMAIL"].includes(field.type)).map((field) => ({ field: field.label, value: typeof field.value === "string" ? cut(withoutCustomerLinks(String(hideForCaller(caller, field.value))), 500) : field.value, result: field.outcome })),
            messageId: item.message?.ref, chatId: item.whatsapp?.chatId, happened: item.message?.events.slice(-10).map((event) => ({ what: event.label, at: event.at })),
            about: item.links.map((link) => link.label),
          });
        };
        const pinned = (page.pinned ?? []).filter((note) => !page.items.some((item) => item.id === note.id));
        return {
          data: {
            entries: page.items.map(entry),
            ...compact({ pinnedNotes: pinned.map(entry), next: page.nextCursor, note: activities ? null : "This account's role doesn't include activities, so only notes are listed." }),
          },
          recordType: input.recordType, recordIds: [input.recordId], count: Math.max(1, page.items.length + pinned.length),
        };
      },
    }),
  ],
};
