import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isLiveNow, openLiveStream } from "@/lib/live-stream";
import { REALTIME_RESYNC_EVENT, RECORD_INVALIDATED_EVENT } from "@/lib/realtime-events";
import { whenChanged, whenLookedAt } from "@/lib/when-changed";

// FE-07 (audit of January 2027): ten open tabs asked for the unread number of WhatsApp at every message, and each tab
// asked again whenever it was looked at. A tab nobody looks at asks nothing now, and misses nothing.
class Source {
  static last: Source;
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  close = vi.fn();
  private named = new Map<string, () => void>();
  constructor() { Source.last = this; }
  addEventListener(name: string, run: () => void) { this.named.set(name, run); }
  says(name: string) { this.named.get(name)?.(); }
  hears() { this.onmessage?.({ data: "{}" } as MessageEvent); }
}
const look = (state: "visible" | "hidden") => { (document as unknown as { visibilityState: string }).visibilityState = state; document.dispatchEvent(new Event("visibilitychange")); };
const change = (...refs: string[]) => window.dispatchEvent(new CustomEvent(RECORD_INVALIDATED_EVENT, { detail: { refs } }));

describe("a tab and what changes", () => {
  const run = vi.fn();
  let endStream = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    run.mockReset();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
    vi.stubGlobal("EventSource", Source);
    endStream = openLiveStream("/live", () => undefined);
    Source.last.hears();
  });
  afterEach(() => { endStream(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("asks at once while it is looked at, only about its own", () => {
    whenChanged("mine", run);
    change("other");
    expect(run).not.toHaveBeenCalled();
    change("other", "mine");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("hidden, it asks nothing, and once when it is looked at again", () => {
    whenChanged("mine", run);
    look("hidden");
    change("mine"); change("mine"); window.dispatchEvent(new Event(REALTIME_RESYNC_EVENT));
    expect(run).not.toHaveBeenCalled();
    look("visible");
    expect(run).toHaveBeenCalledTimes(1);
    look("hidden"); look("visible");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks when it is looked at and the live connection was down or silent", () => {
    whenChanged("mine", run);
    look("hidden");
    vi.advanceTimersByTime(61_000); // a laptop that slept
    look("visible");
    expect(run).toHaveBeenCalledTimes(1);
    Source.last.hears();
    look("hidden"); look("visible");
    expect(run).toHaveBeenCalledTimes(1);
    Source.last.onerror?.();
    look("hidden"); look("visible");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("with `always`, asks each time it is looked at", () => {
    whenChanged(null, run, { always: true });
    look("hidden"); look("visible");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("knows that a paused or ended connection tells nothing", () => {
    expect(isLiveNow()).toBe(true);
    Source.last.says("paused");
    expect(isLiveNow()).toBe(false);
    Source.last.hears();
    endStream();
    expect(isLiveNow()).toBe(false);
  });

  it("stops when it is ended", () => {
    whenChanged("mine", run)();
    change("mine");
    look("hidden"); look("visible");
    expect(run).not.toHaveBeenCalled();
  });

  it("a tab opened in the background waits for the first look", () => {
    look("hidden");
    whenLookedAt(run);
    expect(run).not.toHaveBeenCalled();
    look("visible"); look("hidden"); look("visible");
    expect(run).toHaveBeenCalledTimes(1);
    whenLookedAt(run);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
