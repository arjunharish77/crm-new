// Opens the chat window from places that sit outside it (notification lists, toasts).
export const OPEN_CHAT_EVENT = "whatsapp:open-chat";

export const isChatNotification = (data: unknown): data is { conversationId: string } =>
  !!data && typeof data === "object" && (data as { type?: unknown }).type === "WHATSAPP_MESSAGE" && typeof (data as { conversationId?: unknown }).conversationId === "string";

/** True when the chat window took it; false when WhatsApp isn't available here, so the caller can do something else. */
export function openChatFromNotification(data: unknown): boolean {
  if (typeof window === "undefined" || !isChatNotification(data)) return false;
  return !window.dispatchEvent(new CustomEvent(OPEN_CHAT_EVENT, { cancelable: true, detail: { chatId: data.conversationId } }));
}

/** The chat on screen now, so a message in it doesn't also raise a toast. */
export const isChatOnScreen = (data: unknown): boolean =>
  typeof document !== "undefined" && document.visibilityState === "visible" && isChatNotification(data) && document.documentElement.dataset.openChat === data.conversationId;
