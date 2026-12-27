import type { ChatNumber, ChatSummary, ClosedLeadView } from "@/lib/whatsapp/chat-types";

// The WhatsApp inbox page (owner decision W10, 25 Dec 2026): which lists a person gets, what "waiting for
// a reply" means and how it is worded. Pure and browser-safe; the server's SQL in
// src/lib/server/whatsapp/inbox.ts follows the same rules and scripts/whatsapp-inbox-smoke.ts compares them.

export const INBOX_PATH = "/dashboard/communications/whatsapp";

export const INBOX_VIEWS = ["MINE", "TEAM", "WAITING", "UNREAD", "UNKNOWN", "ALL"] as const;
export type InboxView = (typeof INBOX_VIEWS)[number];

export const INBOX_VIEW_NAMES: Record<InboxView, string> = {
  MINE: "Mine", TEAM: "My team", WAITING: "Waiting for a reply", UNREAD: "Unread", UNKNOWN: "Not leads yet", ALL: "All",
};
export const INBOX_EMPTY: Record<InboxView, string> = {
  MINE: "Chats with your leads appear here.",
  TEAM: "Chats with the leads of your team appear here.",
  WAITING: "Nobody is waiting for a reply.",
  UNREAD: "You've read everything.",
  UNKNOWN: "Messages from people who aren't leads yet appear here.",
  ALL: "No WhatsApp chats yet.",
};

/**
 * What decides a person's lists.
 * `seesEverything`: a workspace admin, or a role that sees every lead (they also get chats that aren't leads yet).
 * `hasOthers`: there is someone else whose chats this person may open: a team-mate, someone who reports
 * to them, or a lead shared with them.
 */
export type InboxPerson = { isAdmin: boolean; seesEverything: boolean; hasOthers: boolean };

/** The lists this person gets, in the order they are shown. A chat is its lead's owner's, so "Mine" is always there. */
export function inboxViewsFor(person: InboxPerson): InboxView[] {
  const views: InboxView[] = ["MINE"];
  if (person.hasOthers) views.push("TEAM");
  views.push("WAITING", "UNREAD");
  if (person.seesEverything) views.push("UNKNOWN", "ALL");
  return views;
}

/** An admin looks after the whole workspace and opens on everything, as in the corner window; everyone else on their own chats. */
export const defaultInboxView = (person: InboxPerson): InboxView => (person.isAdmin && person.seesEverything ? "ALL" : "MINE");

/** The list to show for what the address asks: a list this person doesn't get falls back to their first one. */
export function inboxViewOr(asked: string | null | undefined, person: InboxPerson): InboxView {
  const views = inboxViewsFor(person);
  return views.includes(asked as InboxView) ? (asked as InboxView) : defaultInboxView(person);
}

/** What "waiting for a reply" needs to know about a message. `arrivedAt`: when a customer's message reached us (else its own time). */
export type WaitingMessage = { direction: "IN" | "OUT"; source: string; status: string; occurredAt: Date | string; arrivedAt?: Date | string | null };
const ms = (value: Date | string) => new Date(value).getTime();

/**
 * An answer to the customer: a reply a person wrote that didn't fail (owner's answers 1 and 16, 25 Dec 2026).
 * A message of an automation or a campaign is not one, and neither is a reply Meta refused or later reported
 * as failed. A reply still on its way counts.
 */
export const isAnswer = (message: Pick<WaitingMessage, "direction" | "source" | "status"> & { campaignTest?: boolean }) => message.direction === "OUT" && message.source === "USER" && message.status !== "FAILED" && !message.campaignTest;

/**
 * Waiting for a reply, and since when: the customer's own time of their first message that reached us after
 * the last answer was written (a message can arrive after a later one of ours was written, and then still
 * waits). Null: nobody is waiting. A customer who writes again an hour later has still waited from the first
 * message. The server keeps the same on the chat ("waitingSince", syncWaiting in
 * src/lib/server/whatsapp/waiting.ts); scripts/whatsapp-inbox-smoke.ts compares the two.
 */
export function waitingSince(messages: readonly WaitingMessage[]): Date | null {
  let answered = Number.NEGATIVE_INFINITY, since = Number.POSITIVE_INFINITY;
  for (const message of messages) if (isAnswer(message)) answered = Math.max(answered, ms(message.occurredAt));
  for (const message of messages) if (message.direction === "IN" && ms(message.arrivedAt ?? message.occurredAt) > answered) since = Math.min(since, ms(message.occurredAt));
  return Number.isFinite(since) ? new Date(since) : null;
}

/** "12 min", "3 h 20 min", "2 d 5 h": how long since `since`. Null when there is nothing to say. */
export function waitedText(since: Date | string | null | undefined, now: number): string | null {
  if (!since) return null;
  const from = new Date(since).getTime();
  if (Number.isNaN(from)) return null;
  const minutes = Math.max(0, Math.floor((now - from) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** A customer who has waited this long stands out in the list. */
export const LONG_WAIT_MS = 60 * 60 * 1000;
export const isLongWait = (since: Date | string | null | undefined, now: number) => !!since && now - new Date(since).getTime() >= LONG_WAIT_MS;

/**
 * Keeps answers in order when several requests are on their way: `begin()` before asking, and the answer
 * is used only while `isLatest(ticket)`. A late answer to an older question never replaces a newer one.
 */
export function latestOnly() {
  let current = 0;
  return { begin: () => ++current, isLatest: (ticket: number) => ticket === current, cancel: () => { current += 1; } };
}

// ---- What the inbox API returns, as the browser sees it ------------------------------------------------

export type InboxChat = ChatSummary & {
  /** The lead's owner; null for a chat that isn't a lead yet, a lead without an owner, a hidden owner, or a lead closed to this person. */
  ownerId: string | null;
  /** This person is the one the chat belongs to (its lead's owner; an admin for a chat nobody owns). */
  mine: boolean;
  /** Whether whoever the chat belongs to has read the customer's last message. Null: the customer has never written, or the lead is closed to this person. */
  ownerSeen: boolean | null;
  /** Since when the customer has been waiting for a reply: their first message nobody answered. Null: not waiting. */
  waitingSince: string | null;
};
export type InboxPage = { view: InboxView; chats: InboxChat[]; hasMore: boolean; next: string | null; refs: { inbox: string; mine: string } };
export type InboxCounts = Record<InboxView, number | null>;
export type InboxOptions = {
  me: string;
  views: InboxView[];
  defaultView: InboxView;
  /** People and teams whose chats this person may open, for the filters; empty when owners are hidden from them. */
  owners: Array<{ id: string; name: string; teamId: string | null }>;
  teams: Array<{ id: string; name: string }>;
  /** This person may not see who owns a lead: no owner names, no owner or team filter. */
  ownersHidden: boolean;
  /** Every number of ours that has chats, for the filter; `sendFrom` are the ones a chat can be started on now. */
  numbers: ChatNumber[];
  sendFrom: ChatNumber[];
  canSend: boolean;
  /** May choose or link a lead; someone with Opportunities only starts a chat from the opportunity. */
  canUseLeads: boolean;
  /** May change a lead's owner (the same rule as on the lead). */
  canAssign: boolean;
  /** May add a lead (for a chat that isn't a lead yet). */
  canAddLead: boolean;
};
export type ChatAssignment = ClosedLeadView & {
  /** The signal to listen to for this chat. */
  ref: string;
  leadId: string | null;
  owner: { id: string; name: string | null } | null;
  /** An owner change of this lead that waits for approval: nothing has moved yet. */
  pending: { toName: string | null; byName: string | null; at: string } | null;
};
export type AssignResult = { pendingApproval: boolean; ownerName: string | null; visible: boolean };

/**
 * What the Create lead form starts with for a chat that isn't a lead yet (owner's answer 18, 25 Dec 2026):
 * the name WhatsApp gave us, when there is one (not a number, "@username" or our own placeholder), the
 * source, and the chat's number. The server fills the number in when the lead is saved, so it is shown and
 * not typed; a person who may not see numbers is told so and never gets it. A chat known only by a
 * WhatsApp username has no number: the form's own phone box is there to type one.
 */
export function leadDraftFromChat(chat: Pick<ChatSummary, "name" | "phone" | "phoneHidden">): { initialData: { name: string; phone: string; source: string }; fixedPhone?: { text: string; help: string } } {
  const name = chat.name === chat.phone || chat.name.startsWith("@") || chat.name === "Unknown customer" || chat.name === "Name hidden" ? "" : chat.name;
  const fixedPhone = chat.phone ? { text: chat.phone, help: "This chat's WhatsApp number. It is saved with the lead." }
    : chat.phoneHidden ? { text: "Hidden from you", help: "You can't see phone numbers. This chat's number is saved with the lead." }
    : undefined;
  return { initialData: { name, phone: chat.phone ?? "", source: "WhatsApp" }, ...(fixedPhone ? { fixedPhone } : {}) };
}

/** The address of the inbox with one chat open. */
export const inboxChatHref = (chatId: string) => `${INBOX_PATH}?chat=${encodeURIComponent(chatId)}`;
