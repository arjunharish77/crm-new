import { describe, expect, it } from "vitest";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// AUTH-01 / ATK-01 (audit of January 2027): a signed-out route reads its body through this helper, so a
// body over the route's limit is dropped while it arrives and is never parsed.
const LIMIT = 64;
const post = (body: BodyInit, headers: Record<string, string> = {}) => new Request("http://localhost/api/x", { method: "POST", body, headers, ...(typeof body === "string" ? {} : { duplex: "half" }) } as RequestInit);
const padded = (bytes: number) => { const start = '{"a":"', end = '"}'; return start + "x".repeat(bytes - start.length - end.length) + end; };

/** A body sent in pieces with no stated length; counts how many pieces were asked for. */
function pieces(total: number, pieceBytes: number) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled++;
      if (state.pulled * pieceBytes > total) return controller.close();
      controller.enqueue(new TextEncoder().encode("x".repeat(pieceBytes)));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state };
}

describe("readJsonAtMost", () => {
  it("reads a body exactly at the limit", async () => {
    const text = padded(LIMIT);
    expect(Buffer.byteLength(text)).toBe(LIMIT);
    expect(await readJsonAtMost(post(text), LIMIT)).toEqual({ tooLarge: false, body: { a: "x".repeat(LIMIT - 8) } });
  });

  it("refuses a body one byte over the limit", async () => {
    expect(await readJsonAtMost(post(padded(LIMIT + 1)), LIMIT)).toEqual({ tooLarge: true, body: null });
  });

  it("refuses on a stated length over the limit without reading the body", async () => {
    const { stream, state } = pieces(1024, 16);
    const request = post(stream, { "content-length": "1024" });
    expect(await readJsonAtMost(request, LIMIT)).toEqual({ tooLarge: true, body: null });
    expect(state.pulled).toBe(0);
  });

  it("stops reading past the limit when no length is stated", async () => {
    const { stream, state } = pieces(16 * 1000, 16);
    const request = post(stream);
    expect(request.headers.get("content-length")).toBeNull();
    expect(await readJsonAtMost(request, LIMIT)).toEqual({ tooLarge: true, body: null });
    // 64 bytes allowed, 16 a piece: the fifth piece passes the limit. The other 995 are never asked for.
    expect(state.pulled).toBeLessThanOrEqual(6);
    expect(state.cancelled).toBe(true);
  });

  it("counts bytes, not characters", async () => {
    const text = JSON.stringify({ a: "é".repeat(30) }); // 38 characters, 68 bytes
    expect(text.length).toBeLessThan(LIMIT);
    expect((await readJsonAtMost(post(text), LIMIT)).tooLarge).toBe(true);
  });

  it("gives null for text that is not JSON, and for no body", async () => {
    expect(await readJsonAtMost(post("{not json"), LIMIT)).toEqual({ tooLarge: false, body: null });
    expect(await readJsonAtMost(post(""), LIMIT)).toEqual({ tooLarge: false, body: null });
    expect(await readJsonAtMost(new Request("http://localhost/api/x", { method: "POST" }), LIMIT)).toEqual({ tooLarge: false, body: null });
  });

  it("answers 413 with a plain message", async () => {
    const response = tooLargeResponse();
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ message: "This request is too large." });
  });
});
