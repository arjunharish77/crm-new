import type { TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";
import type { MessageStatus } from "@/lib/whatsapp/rules";

// What the chat API returns, as the browser sees it (src/lib/server/whatsapp/conversations.ts).
export type ChatNumber = { id: string; phone: string; name: string | null; isDefault?: boolean };
export type ChatButtonState = { enabled: false } | { enabled: true; unread: number; canSend: boolean; isAdmin: boolean; numbers: ChatNumber[]; ref: string };
export type ChatSummary = {
  id: string; leadId: string | null; ownerName: string | null; name: string; phone: string | null; phoneHidden: boolean; username: string | null; number: ChatNumber;
  lastMessageAt: string | null; unread: boolean; window: { open: boolean; closesAt: string | null; msLeft: number };
  preview: { text: string | null; kind: string | null; direction: "IN" | "OUT" | null; status: MessageStatus | null };
};
export type ChatMessage = {
  id: string; providerId: string | null; direction: "IN" | "OUT"; kind: string; body: string | null; replyTo: string | null; status: MessageStatus; error: string | null; automatic: boolean;
  senderName: string | null; at: string; deliveredAt: string | null; readAt: string | null; template: { name: string | null; buttons: string[] } | null;
  /** `reason`: why a received file wasn't copied from Meta ("NOT_DOWNLOADED"), in words for the chat. */
  file: { name: string | null; type: string | null; size: number | null; state: string; reason?: string | null } | null;
};
export type ChatPage = { chat: ChatSummary; messages: ChatMessage[]; hasMore: boolean; canText: boolean; textRefusal: string | null; canTemplate: boolean; templateRefusal: string | null; ref: string };
export type ChatTemplate = { id: string; name: string; language: string; category: string; components: TemplateComponent[]; fields: TemplateField[]; values: Record<string, string> };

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

export const statusName: Record<MessageStatus, string> = {
  RECEIVED: "Received", QUEUED: "Waiting to send", SENDING: "Sending", ACCEPTED: "Sent to WhatsApp", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Not delivered", UNKNOWN: "Not confirmed",
};
