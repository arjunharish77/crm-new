import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("js-cookie", () => ({ default: { get: () => undefined, remove: () => undefined } }));

import { apiFetch } from "@/lib/api";

function makeAbortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

// A fetch stub that actually respects the `signal` it's given (rejects when the signal aborts),
// so these tests exercise apiFetch's real forwarding logic rather than a mock that ignores it.
function respondingToSignal() {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(makeAbortError());
        return;
      }
      signal?.addEventListener("abort", () => reject(makeAbortError()));
    });
  });
}

// Gap checklist Module 10's "performance UX polish" item, "request cancellation on tab/filter
// changes" -- previously `options.signal` was silently clobbered by spread order, so a caller
// had no way to actually cancel an in-flight apiFetch call.
describe("apiFetch request cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resolves normally when a signal is provided but never aborted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })),
    );
    const controller = new AbortController();
    const result = await apiFetch("/leads", { signal: controller.signal });
    expect(result).toEqual({ ok: true });
  });

  it("returns a successful null strategy instead of throwing while building debug metadata", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", {
      status: 200, headers: { "content-type": "application/json" },
    })));
    await expect(apiFetch("/next-best-action/strategies/LEAD")).resolves.toBeNull();
  });

  it("forwards a caller-supplied AbortSignal to fetch's own signal", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    await apiFetch("/leads", { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects with a real AbortError (not a timeout error) when the caller cancels", async () => {
    vi.stubGlobal("fetch", respondingToSignal());
    const controller = new AbortController();

    const promise = apiFetch("/leads", { signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    await expect(promise).rejects.not.toMatchObject({ message: "Request timed out. Please try again." });
  });

  it("does not throw a 408/timeout status for a caller-initiated cancellation", async () => {
    vi.stubGlobal("fetch", respondingToSignal());
    const controller = new AbortController();

    const promise = apiFetch("/leads", { signal: controller.signal });
    controller.abort();

    try {
      await promise;
      throw new Error("expected apiFetch to reject");
    } catch (error: any) {
      expect(error.status).not.toBe(408);
    }
  });

  it("still produces a 'Request timed out' error after 30s when no caller signal ever fires", async () => {
    vi.stubGlobal("fetch", respondingToSignal());

    const promise = apiFetch("/leads");
    const assertion = expect(promise).rejects.toMatchObject({ message: "Request timed out. Please try again.", status: 408 });
    await vi.advanceTimersByTimeAsync(30000);
    await assertion;
  });

  it("immediately cancels the fetch if the caller's signal is already aborted before the call", async () => {
    vi.stubGlobal("fetch", respondingToSignal());
    const controller = new AbortController();
    controller.abort();

    await expect(apiFetch("/leads", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  // F22 fix (WP12): clearTimeout previously only ran on the SUCCESS path, so any REJECTION (a
  // real network failure, or the caller's own cancellation) left the 30s timeout timer running
  // uncleared -- harmless for the timeout's own abort (the timer already fired), but a real,
  // accumulating leak for every other failure. `finally` now clears it unconditionally.
  it("clears the 30s timeout timer on a real network-error rejection, not just on success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(apiFetch("/leads")).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the 30s timeout timer when the caller cancels via an external signal", async () => {
    vi.stubGlobal("fetch", respondingToSignal());
    const controller = new AbortController();

    const promise = apiFetch("/leads", { signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// UI review M5: parts of one page that ask for the same thing at the same moment share one request.
describe("apiFetch shares identical reads that start together", () => {
  const answers = () => vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ tags: ["a"] }), { status: 200, headers: { "content-type": "application/json" } });
  });

  beforeEach(() => { vi.stubGlobal("window", { location: { pathname: "/dashboard" } }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("sends one request and gives each caller its own copy", async () => {
    const fetchMock = answers();
    vi.stubGlobal("fetch", fetchMock);
    const [first, second] = await Promise.all([apiFetch("/leads/1"), apiFetch("/leads/1")]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.tags.push("b");
    expect(second).toEqual({ tags: ["a"] });
    await apiFetch("/leads/1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks again after a change was sent, even while the first read is still on its way", async () => {
    const fetchMock = answers();
    vi.stubGlobal("fetch", fetchMock);
    const before = apiFetch("/leads/1");
    const save = apiFetch("/leads/1", { method: "PATCH", body: "{}" });
    const during = apiFetch("/leads/1");
    await save;
    await Promise.all([before, during, apiFetch("/leads/1")]);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("gives a caller that can cancel its own request, and tells every sharer about a failure", async () => {
    const fetchMock = answers();
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([apiFetch("/tasks"), apiFetch("/tasks", { signal: new AbortController().signal })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500, headers: { "content-type": "application/json" } })));
    const results = await Promise.allSettled([apiFetch("/tasks"), apiFetch("/tasks")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  });

  it("keeps the status when a missing record is answered with a bare null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404, headers: { "content-type": "application/json" } })));
    await expect(apiFetch("/opportunities/1")).rejects.toMatchObject({ status: 404 });
  });
});

// 27 Dec 2026: hundreds of refusals written for the person were replaced by "Please check your input".
describe("what a refused request says", () => {
  afterEach(() => vi.unstubAllGlobals());
  const refused = async (status: number, message: string) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), { status, headers: { "content-type": "application/json" } })));
    return apiFetch("/x", { method: "POST", body: "{}" }).then(() => "", (error: Error) => error.message);
  };

  it.each([
    [400, "Pause the campaign to change who dials it."],
    [409, "One of these records has already been merged or deleted. Run the scan again."],
    [404, "This journey no longer exists."],
    [403, "Only workspace admins can see this."],
    [400, "The setup token is not correct."],
    [400, "Give the automation a name before publishing."],
    [400, '"{{leadname}}" isn\'t a valid placeholder.'],
  ])("%i: shows our own sentence, %s", async (status, message) => {
    expect(await refused(status, message)).toBe(message);
  });

  it("ends a sentence that has no full stop", async () => {
    expect(await refused(400, "This download link has expired")).toBe("This download link has expired.");
    expect(await refused(409, "A template with this name already exists")).toBe("A template with this name already exists.");
  });

  it.each([
    [400, "Invalid input: expected string, received undefined", "Please check your input and try again."],
    [400, "Settings payload is required", "Please check your input and try again."],
    [400, "Invalid status", "Please check your input and try again."],
    [400, "queueId is required", "Please check your input and try again."],
    [400, "CASE_NOT_OPEN", "Please check your input and try again."],
    [400, "Set newOwnerId and try the call again.", "Please check your input and try again."],
    [409, 'duplicate key value violates unique constraint "Lead_pkey"', "This item already exists. Please use a different value."],
    [400, "Unexpected token < in JSON at position 0.", "Your session has expired. Please log in again."],
    [500, "The database is not available right now.", "Something went wrong on our end. Please try again later."],
    [403, "Forbidden", "You don't have permission to perform this action."],
  ])("%i: keeps %s to itself", async (status, message, shown) => {
    expect(await refused(status, message)).toBe(shown);
  });
});
