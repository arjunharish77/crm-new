import { describe, expect, it } from "vitest";
import { nextPollDelayMs, shouldPromptOutcome } from "@/lib/active-call";

describe("active-call tracker", () => {
  it("polls quickly at first, then slowly, then stops", () => {
    expect(nextPollDelayMs(0)).toBe(3000);
    expect(nextPollDelayMs(119_000)).toBe(3000);
    expect(nextPollDelayMs(121_000)).toBe(10_000);
    expect(nextPollDelayMs(45 * 60_000 + 1)).toBeNull();
  });
  it("prompts once, when the call has ended", () => {
    expect(shouldPromptOutcome("ringing", false)).toBe(false);
    expect(shouldPromptOutcome("completed", false)).toBe(true);
    expect(shouldPromptOutcome("no-answer", true)).toBe(false);
  });
});
