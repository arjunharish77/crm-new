import { describe, expect, it } from "vitest";
import { minutesAfterPriority } from "@/lib/server/internal-tickets/store";

describe("a deadline under another priority", () => {
  it("keeps the time already used", () => expect(minutesAfterPriority(480, 180, 240 + 120)).toEqual({ given: 360, left: 60 }));
  it("leaves at least 15 minutes, which going back doesn't turn into more time", () => {
    const up = minutesAfterPriority(480, 180, 240);
    expect(up).toEqual({ given: 315, left: 15 });
    expect(minutesAfterPriority(up.given, up.left, 480)).toEqual({ given: 480, left: 180 });
  });
});
