import type { TicketMessage, TicketMessages } from "@/lib/internal-tickets/types";

const before = (a: TicketMessage, b: TicketMessage) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

/**
 * The newest page put over what is already on screen. Older messages stay, unless the new page doesn't
 * reach them: then some in between are missing, and the chat starts again from the new page.
 */
export function mergeMessages(shown: TicketMessages | null, page: TicketMessages): TicketMessages {
    if (!shown?.items.length || !page.items.length) return page;
    const ids = new Set(page.items.map((message) => message.id));
    const touches = !page.hasOlder || shown.items.some((message) => ids.has(message.id));
    const older = touches ? shown.items.filter((message) => !ids.has(message.id) && before(message, page.items[0])) : [];
    return older.length ? { items: [...older, ...page.items], hasOlder: shown.hasOlder } : page;
}
