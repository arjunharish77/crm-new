import { describe, expect, it } from "vitest";
import { timeLeft, type ChatMessage } from "@/lib/whatsapp/chat-types";
import { mergeLatest } from "@/lib/whatsapp/merge-messages";

const message = (n: number, more: Partial<ChatMessage> = {}) => ({ id: `m${n}`, at: new Date(Date.UTC(2026, 11, 22, 10, n)).toISOString(), status: "SENT", ...more }) as ChatMessage;
const ids = (messages: ChatMessage[]) => messages.map((item) => item.id).join(" ");

describe("refreshing an open chat", () => {
  it("keeps older messages the reader has loaded, and takes the newest state", () => {
    const { messages, keptOlder } = mergeLatest([message(1), message(2), message(3)], [message(3, { status: "READ" }), message(4)], true);
    expect([ids(messages), messages[2].status, keptOlder]).toEqual(["m1 m2 m3 m4", "READ", true]);
  });
  it("starts again when messages in between are missing", () => {
    expect(mergeLatest([message(1), message(2)], [message(8), message(9)], true)).toMatchObject({ messages: [{ id: "m8" }, { id: "m9" }], keptOlder: false });
  });
  it("shows the page as it is the first time", () => {
    expect(ids(mergeLatest([], [message(1)], false).messages)).toBe("m1");
  });
});

it("the reply time left, in words", () => {
  const now = Date.UTC(2026, 11, 22, 10);
  const at = (minutes: number) => timeLeft(new Date(now + minutes * 60_000).toISOString(), now);
  expect([at(24 * 60), at(312), at(59), at(0.5), at(0), at(-5), timeLeft(null, now)]).toEqual(["24 h", "5 h 12 min", "59 min", "1 min", null, null, null]);
});
