import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLiveStream } from "@/lib/live-stream";

// While the CRM restarts, the web server answers 503. A browser's EventSource takes any answer but 200 as
// final and never tries again by itself: the tab lost its alerts (first-call offers and incoming calls too)
// until it was loaded again.
class FakeSource {
  static all: FakeSource[] = [];
  readyState = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  close = vi.fn(() => { this.readyState = 2; });
  private named = new Map<string, () => void>();
  constructor(public url: string) { FakeSource.all.push(this); }
  addEventListener(name: string, listener: () => void) { this.named.set(name, listener); }
  pause() { this.named.get("paused")?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  refuse() { this.readyState = 2; this.onerror?.(); }
  drop() { this.readyState = 0; this.onerror?.(); }
}

describe("openLiveStream", () => {
  beforeEach(() => { FakeSource.all = []; vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.spyOn(Math, "random").mockReturnValue(0.5); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("opens again after the server refused, and passes the messages on", () => {
    const seen: string[] = [];
    openLiveStream("/live", (event) => seen.push(event.data));
    FakeSource.all[0].refuse();
    expect(FakeSource.all).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(FakeSource.all).toHaveLength(2);
    FakeSource.all[1].open();
    FakeSource.all[1].onmessage?.({ data: "hello" } as MessageEvent);
    expect(seen).toEqual(["hello"]);
  });

  it("leaves a dropped connection to the browser, which connects again by itself", () => {
    openLiveStream("/live", () => undefined);
    FakeSource.all[0].open();
    FakeSource.all[0].drop();
    vi.advanceTimersByTime(300_000);
    expect(FakeSource.all).toHaveLength(1);
  });

  it("waits longer each time, at most about a minute, and starts short again once connected", () => {
    openLiveStream("/live", () => undefined);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      FakeSource.all.at(-1)!.refuse();
      const count = FakeSource.all.length;
      let waited = 0;
      while (FakeSource.all.length === count && waited < 200_000) { vi.advanceTimersByTime(500); waited += 500; }
      waits.push(waited);
    }
    expect(waits[0]).toBeLessThanOrEqual(6_000);
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1]);
    expect(waits.at(-1)).toBeLessThanOrEqual(75_000);
    FakeSource.all.at(-1)!.open();
    FakeSource.all.at(-1)!.refuse();
    const count = FakeSource.all.length;
    vi.advanceTimersByTime(6_000);
    expect(FakeSource.all).toHaveLength(count + 1);
  });

  it("does not open again after it was closed", () => {
    const close = openLiveStream("/live", () => undefined);
    FakeSource.all[0].refuse();
    close();
    vi.advanceTimersByTime(300_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(FakeSource.all[0].close).toHaveBeenCalled();
  });

  // BE-109: a person keeps ten streams; the eleventh pauses the oldest.
  describe("when the CRM pauses it, because this person has newer ones", () => {
    let visible: boolean;
    let focused: boolean;
    let page: EventTarget & { visibilityState?: string; hasFocus?: () => boolean };
    let frame: EventTarget;
    beforeEach(() => {
      visible = false;
      focused = false;
      page = new EventTarget();
      Object.defineProperty(page, "visibilityState", { get: () => (visible ? "visible" : "hidden") });
      page.hasFocus = () => focused;
      frame = new EventTarget();
      vi.stubGlobal("document", page);
      vi.stubGlobal("window", frame);
    });
    const lookAt = () => { visible = focused = true; page.dispatchEvent(new Event("visibilitychange")); frame.dispatchEvent(new Event("focus")); };

    it("a tab nobody looks at stays closed until somebody does, and then opens once", () => {
      openLiveStream("/live", () => undefined);
      FakeSource.all[0].open();
      FakeSource.all[0].pause();
      expect(FakeSource.all[0].close).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(24 * 3_600_000);
      page.dispatchEvent(new Event("visibilitychange")); // hidden
      expect(FakeSource.all).toHaveLength(1);
      lookAt();
      lookAt();
      vi.advanceTimersByTime(300_000);
      expect(FakeSource.all).toHaveLength(2);
    });

    it("the tab somebody works in comes back after about a second, and waits longer when it is paused again and again", () => {
      visible = focused = true;
      openLiveStream("/live", () => undefined);
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) {
        const count = FakeSource.all.length;
        FakeSource.all.at(-1)!.open();
        FakeSource.all.at(-1)!.pause();
        let waited = 0;
        while (FakeSource.all.length === count && waited < 200_000) { vi.advanceTimersByTime(500); waited += 500; }
        waits.push(waited);
      }
      expect(waits[0]).toBe(1_000);
      expect(waits[1]).toBe(2_000);
      expect(waits.at(-1)).toBe(60_000);
      // After a quiet time it is quick again.
      vi.advanceTimersByTime(120_000);
      const count = FakeSource.all.length;
      FakeSource.all.at(-1)!.pause();
      vi.advanceTimersByTime(1_000);
      expect(FakeSource.all).toHaveLength(count + 1);
    });

    it("does not open again after it was ended", () => {
      const end = openLiveStream("/live", () => undefined);
      FakeSource.all[0].pause();
      end();
      lookAt();
      vi.advanceTimersByTime(300_000);
      expect(FakeSource.all).toHaveLength(1);
    });
  });
});
