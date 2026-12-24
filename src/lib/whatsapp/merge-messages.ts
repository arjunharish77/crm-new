import type { ChatMessage } from "@/lib/whatsapp/chat-types";

const older = (a: ChatMessage, b: ChatMessage) => a.at < b.at || (a.at === b.at && a.id < b.id);

/**
 * The newest page put over what is already on screen. Older messages stay, unless the new page doesn't
 * reach them: then some in between are missing, and the list starts again from the new page.
 */
export function mergeLatest(shown: ChatMessage[], page: ChatMessage[], pageHasMore: boolean): { messages: ChatMessage[]; keptOlder: boolean } {
  if (!page.length || !shown.length) return { messages: page, keptOlder: false };
  const ids = new Set(page.map((message) => message.id));
  const touches = !pageHasMore || shown.some((message) => ids.has(message.id));
  const before = touches ? shown.filter((message) => !ids.has(message.id) && older(message, page[0])) : [];
  return { messages: [...before, ...page], keptOlder: before.length > 0 };
}
