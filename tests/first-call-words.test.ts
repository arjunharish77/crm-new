import { describe, expect, it } from "vitest";
import { clockText, isFirstCallOffer, offerTitle, secondsLeft, waitText } from "@/lib/first-call/offer";
import { offerText, stateOf, tryLine, whoText } from "@/lib/first-call/words";

const now = Date.parse("2026-12-31T10:00:00Z"), ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
const people = (...names: string[]) => names.map((name) => ({ id: name, name })) as any;

describe("the offer window", () => {
  it("says why the call is there", () => {
    const title = (start: string, tryNo = 0, kind = "TURN") => offerTitle({ start, tryNo, mine: { kind } } as any);
    expect([title("NEW"), title("NEW", 2), title("REPEAT"), title("MISSED_CALL"), title("BOOKED"), title("NEW", 0, "GIVEN"), title("BOOKED", 0, "RING")])
      .toEqual(["New lead to call", "A lead to call again", "A lead came in again", "Call back: they rang us", "Your booked call starts now", "You were given this lead to call", "Your phone is ringing"]);
  });
  it("counts down with the server's clock", () => {
    const end = new Date(now + 30_000).toISOString();
    expect([secondsLeft(end, now), secondsLeft(end, now + 5_000, 5_000), secondsLeft(end, now + 60_000), secondsLeft(null, now)]).toEqual([30, 30, 0, null]);
    expect([clockText(9), clockText(60), clockText(125)]).toEqual(["9 s", "1:00", "2:05"]);
  });
  it("tells how long somebody waits", () => {
    expect([40, 720, 3600, 11_100, 86_400, 200_000].map((seconds) => waitText(ago(seconds), now))).toEqual(["40 s", "12 min", "1 h", "3 h 5 min", "1 day", "2 days"]);
    expect(waitText(ago(-5), now)).toBe("0 s");
  });
  it("only opens for its own notices", () => {
    expect([isFirstCallOffer({ data: { type: "FIRST_CALL" } }), isFirstCallOffer({ data: { type: "CASE" } }), isFirstCallOffer({ data: null })]).toEqual([true, false, false]);
  });
});

describe("a first call in words", () => {
  const state = (more: object) => stateOf({ status: "WAITING", asked: [], endReason: null, tryNo: 0, nextAt: null, taken: null, ...more } as any, now).label;
  it("has a state for each step", () => {
    expect([state({ status: "OFFERING", asked: people("Anu") }), state({ status: "OFFERING" }), state({ nextAt: ago(-60) }), state({ nextAt: ago(-60), tryNo: 1 }), state({ nextAt: ago(1) }), state({ status: "ENDED", endReason: "REACHED" })])
      .toEqual(["Being offered", "Nobody is free", "Waits for working time", "No answer yet", "Starting", "Spoke to them"]);
    expect(tryLine({ tryNo: 0, tries: 4 } as any)).toBe("Call 1 of 5");
  });
  it("names who has it", () => {
    const who = (status: string, asked: any, taken: any = null) => whoText({ status, asked, taken } as any);
    expect([who("OFFERING", people("Anu", "Bala")), who("OFFERING", people("Anu", "Bala", "Eve")), who("CALLING", [], people("Anu")[0]), who("BOT", []), who("ENDED", [])]).toEqual(["Anu, Bala", "Anu and 2 others", "Anu", "Voice bot", ""]);
  });
  it("tells a missed offer from one nobody saw", () => {
    const offer = (more: object) => offerText({ kind: "TURN", status: "MISSED", seen: true, givenBy: null, ...more } as any);
    expect([offer({}), offer({ seen: false }), offer({ kind: "RING", seen: false }), offer({ kind: "GIVEN", givenBy: "Dev", status: "OPEN" })])
      .toEqual(["Asked, didn't take it", "Asked, didn't see it", "Their phone rang, didn't take it", "Given by Dev, waiting for an answer"]);
  });
});
