import { describe, expect, it } from "vitest";
import { mergeMessages } from "@/lib/internal-tickets/merge-messages";
import type { TicketMessage, TicketMessages } from "@/lib/internal-tickets/types";

const message = (minute: number, more: Partial<TicketMessage> = {}): TicketMessage => ({
  id: `m${String(minute).padStart(2, "0")}`, kind: "MESSAGE", author: null, mine: false, body: null, event: null, files: [], createdAt: `2026-12-29T10:${String(minute).padStart(2, "0")}:00.000Z`,
  edited: false, deleted: false, canEdit: false, canDelete: false, canSeeEarlier: false, ...more,
});
const page = (from: number, to: number, hasOlder: boolean): TicketMessages => ({ items: Array.from({ length: to - from + 1 }, (_, index) => message(from + index)), hasOlder });
const ids = (messages: TicketMessages) => messages.items.map((entry) => entry.id);

describe("a fresh page over the chat on screen", () => {
  it("is the page when nothing is on screen, or nothing came", () => {
    expect(mergeMessages(null, page(1, 3, false))).toEqual(page(1, 3, false));
    expect(mergeMessages(page(1, 3, true), { items: [], hasOlder: false })).toEqual({ items: [], hasOlder: false });
  });
  it("keeps the older messages already loaded, and whether there are more before them", () => {
    const merged = mergeMessages(page(1, 10, false), page(8, 12, true));
    expect(ids(merged)).toEqual(ids(page(1, 12, false)));
    expect(merged.hasOlder).toBe(false);
    expect(mergeMessages(page(5, 10, true), page(8, 12, true)).hasOlder).toBe(true);
  });
  it("takes the page's own version of a message both have", () => {
    const fresh = { ...page(2, 3, true), items: [message(2, { edited: true }), message(3)] };
    expect(mergeMessages(page(1, 3, false), fresh).items.map((entry) => entry.edited)).toEqual([false, true, false]);
  });
  it("starts again from the page when some in between would be missing", () => {
    expect(mergeMessages(page(1, 5, false), page(20, 25, true))).toEqual(page(20, 25, true));
  });
  it("drops a newer message on screen that the page no longer has", () => {
    const fresh = { items: [message(3), message(5)], hasOlder: true };
    expect(ids(mergeMessages(page(1, 5, false), fresh))).toEqual(["m01", "m02", "m03", "m05"]);
  });
  it("puts messages of the same moment in order of their id", () => {
    const at = "2026-12-29T10:30:00.000Z";
    const same = (id: string) => message(30, { id, createdAt: at });
    expect(ids(mergeMessages({ items: [same("a"), same("b"), same("c")], hasOlder: false }, { items: [same("b"), same("c"), same("d")], hasOlder: true }))).toEqual(["a", "b", "c", "d"]);
  });
});
