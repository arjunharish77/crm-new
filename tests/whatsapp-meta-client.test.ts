import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { metaDownload, metaMedia, metaSendMessage, metaTemplates, metaUpload, setMetaHttpForTests, signatureMatches, type MetaHttp } from "@/lib/server/whatsapp/meta-client";
import { OutboundTimeoutError } from "@/lib/server/safe-fetch";

const credentials = { accessToken: "stand-in-token", appSecret: "stand-in-secret" };
const answer = (status: number, body: unknown) => ({ status, ok: status < 400, text: typeof body === "string" ? body : JSON.stringify(body) });
const respond = (http: MetaHttp) => { const spy = vi.fn(http); setMetaHttpForTests(spy); return spy; };
const failing = (error: unknown) => respond(async () => { throw error; });
const send = () => metaSendMessage(credentials, "555", { to: "+919800000001", type: "text", text: { body: "Hi" } });
afterEach(() => setMetaHttpForTests(null));

describe("sending", () => {
  it("puts the token in the header only, with the app's proof", async () => {
    const http = respond(async () => answer(200, { messages: [{ id: "wamid.1" }], contacts: [{ user_id: "IN.1" }] }));
    expect(await send()).toEqual({ kind: "ACCEPTED", providerId: "wamid.1", userId: "IN.1" });
    const [url, init] = http.mock.calls[0];
    expect(url).toContain("https://graph.facebook.com/v26.0/555/messages?appsecret_proof=");
    expect(url).not.toContain(credentials.accessToken);
    expect(init.headers.Authorization).toBe("Bearer stand-in-token");
  });
  it("tries again only when the message surely wasn't taken", async () => {
    failing(Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }));
    expect(await send()).toEqual({ kind: "RETRY", code: "UNAVAILABLE" });
    for (const error of [new Error("socket closed"), Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } }), new OutboundTimeoutError(20_000)]) { failing(error); expect(await send()).toEqual({ kind: "UNKNOWN" }); }
    respond(async () => answer(502, "<html>")); expect(await send()).toEqual({ kind: "UNKNOWN" });
    respond(async () => answer(200, "{}")); expect(await send()).toEqual({ kind: "UNKNOWN" });
    respond(async () => answer(429, { error: { code: 130429 } })); expect(await send()).toEqual({ kind: "RETRY", code: "RATE_LIMITED" });
    respond(async () => answer(400, { error: { code: 131047 } })); expect(await send()).toEqual({ kind: "REFUSED", code: "WINDOW_CLOSED", certain: true });
    // Not Meta's own no: it may have taken the message, so nothing is sent again on the strength of it.
    respond(async () => ({ status: 408, ok: false, text: "<html></html>" })); expect(await send()).toEqual({ kind: "REFUSED", code: "REFUSED" });
    respond(async () => answer(503, { error: { code: 999001 } })); expect(await send()).toEqual({ kind: "REFUSED", code: "REFUSED" });
    respond(async () => answer(400, { error: { message: "no code" } })); expect(await send()).toEqual({ kind: "REFUSED", code: "REFUSED" });
  });
});

describe("files", () => {
  const file = { bytes: Buffer.from("%PDF-"), mimeType: "application/pdf", fileName: "Fees.pdf" };
  it("uploads as a form, and an upload can always be tried again", async () => {
    const http = respond(async () => answer(200, { id: "m1" }));
    expect(await metaUpload(credentials, "555", file)).toEqual({ mediaId: "m1" });
    const [, init] = http.mock.calls[0];
    expect([(init.body as FormData).get("type"), ((init.body as FormData).get("file") as File).name, init.headers["Content-Type"]]).toEqual(["application/pdf", "Fees.pdf", undefined]);
    failing(new Error("socket closed")); expect(await metaUpload(credentials, "555", file)).toEqual({ kind: "RETRY", code: "UNAVAILABLE" });
    respond(async () => answer(400, { error: { code: 131053 } })); expect(await metaUpload(credentials, "555", file)).toEqual({ kind: "REFUSED", code: "FILE_REFUSED" });
    respond(async () => answer(401, { error: { code: 190 } })); expect(await metaUpload(credentials, "555", file)).toEqual({ kind: "REFUSED", code: "TOKEN_INVALID" });
  });
  it("sends the token only to Meta's own addresses", async () => {
    const stream = vi.fn(async (_url: string, _init: unknown, _options: unknown, consume: (response: never) => Promise<unknown>) => consume({ status: 200, ok: true, body: new Response("x").body } as never));
    setMetaHttpForTests(null, stream as never);
    for (const url of ["https://files.example.com/x", "https://fbsbx.com.example.com/x", "https://notfbsbx.com/x", "http://lookaside.fbsbx.com/x"]) await expect(metaDownload(credentials, url, async () => 1)).rejects.toThrow("FILE_ADDRESS_REFUSED");
    expect(stream).not.toHaveBeenCalled();
    expect(await metaDownload(credentials, "https://lookaside.fbsbx.com/x", async () => "saved")).toBe("saved");
  });
  it("asks for a file through our own number", async () => {
    const http = respond(async () => answer(200, { url: "https://lookaside.fbsbx.com/x", mime_type: "image/png" }));
    expect(await metaMedia(credentials, "m/1", "555")).toEqual({ url: "https://lookaside.fbsbx.com/x", mimeType: "image/png", size: null });
    // Meta says how large the file is: the CRM decides before downloading it.
    respond(async () => answer(200, { url: "https://lookaside.fbsbx.com/x", mime_type: "video/mp4", file_size: "104857600" }));
    expect((await metaMedia(credentials, "m1", "555")).size).toBe(104857600);
    expect(http.mock.calls[0][0]).toMatch(/\/m%2F1\?phone_number_id=555&/);
  });
});

it("reads every page of templates, and an error in between fails the whole read", async () => {
  respond(async (url) => answer(200, url.includes("after=n") ? { data: [{ id: "2" }] } : { data: [{ id: "1" }], paging: { cursors: { after: "n" }, next: "https://graph.facebook.com/x" } }));
  expect(await metaTemplates(credentials, "1")).toEqual([{ id: "1" }, { id: "2" }]);
  respond(async (url) => (url.includes("after=n") ? answer(500, { error: { code: 2 } }) : answer(200, { data: [{ id: "1" }], paging: { cursors: { after: "n" }, next: "x" } })));
  await expect(metaTemplates(credentials, "1")).rejects.toMatchObject({ metaCode: 2, status: 500 });
});

it("accepts only a signature made with the app's secret over the exact body", () => {
  const body = Buffer.from('{"a":1}');
  const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  expect(signatureMatches(body, sign("s1"), "s1")).toBe(true);
  for (const [raw, header, secret] of [[Buffer.from('{"a":2}'), sign("s1"), "s1"], [body, sign("s2"), "s1"], [body, null, "s1"], [body, "sha256=zz", "s1"], [body, sign(""), ""]] as const) expect(signatureMatches(raw, header, secret)).toBe(false);
});
