import type { FieldKind, MediaKind, ShownTemplate, TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";
import type { MessageStatus } from "@/lib/whatsapp/rules";

// What the chat API returns, as the browser sees it (src/lib/server/whatsapp/conversations.ts).
export type ChatNumber = { id: string; phone: string; name: string | null; isDefault?: boolean };
/** `canUseLeads`: may choose, link and add leads; someone with Opportunities only can't. */
export type ChatButtonState = { enabled: false } | { enabled: true; unread: number; canSend: boolean; canUseLeads: boolean; isAdmin: boolean; numbers: ChatNumber[]; ref: string };
/**
 * On a chat this person has through an opportunity while its lead is closed to them (owner decision,
 * 27 Dec 2026): the link goes to that opportunity instead of the lead. `opportunityTitle`: null when hidden.
 */
export type ClosedLeadView = { leadClosed?: true; opportunityId?: string | null; opportunityTitle?: string | null };
/** Where a chat's name leads: its lead, the opportunity when the lead is closed to this person, or nowhere. */
export const chatRecordHref = (chat: ClosedLeadView & { leadId: string | null }): string | null =>
  chat.leadClosed ? (chat.opportunityId ? `/dashboard/opportunities/${encodeURIComponent(chat.opportunityId)}` : null) : chat.leadId ? `/dashboard/leads/${encodeURIComponent(chat.leadId)}` : null;
export type ChatSummary = ClosedLeadView & {
  id: string; leadId: string | null; ownerName: string | null; name: string; phone: string | null; phoneHidden: boolean; username: string | null; number: ChatNumber;
  lastMessageAt: string | null; unread: boolean; window: { open: boolean; closesAt: string | null; msLeft: number };
  preview: { text: string | null; kind: string | null; direction: "IN" | "OUT" | null; status: MessageStatus | null };
};
export type ChatMessage = {
  id: string; providerId: string | null; direction: "IN" | "OUT"; kind: string; body: string | null; replyTo: string | null; status: MessageStatus; error: string | null; automatic: boolean;
  senderName: string | null; at: string; deliveredAt: string | null; readAt: string | null;
  /** A template message: its name and buttons, and what it shows besides its text (a heading's file or place, an offer, cards; W15). */
  template: ShownTemplate | null;
  /** A blank of the template was filled from a field this person may not see: the text has a placeholder there, and the chat says so under the message. */
  hiddenPart?: boolean;
  /** The name of the campaign that sent it, when one did. */
  campaign?: string | null;
  /** The name of the campaign a person sent it as a test of, before that campaign was launched. */
  campaignTest?: string | null;
  /** `reason`: why a received file wasn't copied from Meta ("NOT_DOWNLOADED"), in words for the chat. */
  file: { name: string | null; type: string | null; size: number | null; state: string; reason?: string | null } | null;
};
export type ChatPage = { chat: ChatSummary; messages: ChatMessage[]; hasMore: boolean; canText: boolean; textRefusal: string | null; canTemplate: boolean; templateRefusal: string | null; ref: string };
/**
 * A template in the chat's form (W12, W13). `values`: each blank as this person sees it. `blanks`: whether
 * they may change it (`editable`), and whether it holds a value hidden from them (`masked`: a placeholder
 * is shown, the real value is sent). `setupNeeded`: an admin has to set its blanks up before it can be sent.
 */
export type ChatTemplate = {
  id: string; name: string; language: string; category: string; components: TemplateComponent[]; fields: TemplateField[]; values: Record<string, string>;
  /** `kind`: what the blank holds (words when missing); `file`: a file blank's default, by name, type and size. In `values` a place is JSON text and an offer's end "after:48h" or "at:2027-01-05T18:00" (W15). */
  blanks?: Array<{ key: string; editable: boolean; masked: boolean; kind?: FieldKind; media?: MediaKind; file?: { name: string; type: string | null; size: number } | null }>;
  setupNeeded?: boolean; usesOpportunity?: boolean;
  /** Something to know before sending (a form button goes without data). */
  note?: string | null;
};
/** What the chat's template form gets for one number and lead. `insertable`: fields the sender may put into a blank they can change. */
export type ChatTemplateForm = {
  templates: ChatTemplate[]; insertable: Array<{ source: string; label: string; group: string; value: string }>;
  opportunities: Array<{ id: string; name: string }>; opportunityId: string | null; chooseOpportunity: boolean;
};

export type ChatView = "MINE" | "UNREAD" | "UNKNOWN" | "ALL";

/** "5 h 12 min" of the reply time; the server decides, this only shows it. */
export function timeLeft(closesAt: string | null, now: number): string | null {
  const ms = closesAt ? new Date(closesAt).getTime() - now : 0;
  if (!(ms > 0)) return null;
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`;
}

const KIND_NAMES: Record<string, string> = {
  IMAGE: "Photo", VIDEO: "Video", AUDIO: "Voice message", DOCUMENT: "File", STICKER: "Sticker", LOCATION: "Location", CONTACTS: "Contact", REACTION: "Reaction", UNSUPPORTED: "A message the CRM can't show. Ask the customer to send it another way.",
};
export const kindName = (kind: string | null) => (kind ? KIND_NAMES[kind] ?? null : null);

/** A template's name as people read it: "order_update" is "Order update". */
export const templateTitle = (name: string) => { const words = name.replace(/_+/g, " ").trim(); return words.charAt(0).toUpperCase() + words.slice(1); };

export const statusName: Record<MessageStatus, string> = {
  RECEIVED: "Received", QUEUED: "Waiting to send", SENDING: "Sending", ACCEPTED: "Sent to WhatsApp", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Not delivered", UNKNOWN: "Not confirmed",
};
