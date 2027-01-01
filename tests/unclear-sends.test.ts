import { randomUUID } from "node:crypto";
import { createServer as httpServer, type Server as HttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// SVC-01: which failed sends may be tried again (nothing went out) and which may not (nobody knows). The network
// errors come from real connections to this computer; the providers' answers are made up.
vi.mock("server-only", () => ({}));
const { queryOne, execute } = vi.hoisted(() => ({ queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne, execute, queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn(), jsonbParam: (value: unknown) => value }));
const guard = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("@/lib/server/outbound-request-guard", async (original) => ({ ...(await original<object>()), resolveSafeOutboundDestination: guard.resolve }));

import { codeText } from "@/lib/communication-copy/codes";
import { statusDisplay } from "@/lib/display/status";
import { sendUnqueuedMessage } from "@/lib/server/communications";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";
import { sendConnectorSms, smsTransport } from "@/lib/server/sms";
import { NO_DLT } from "@/lib/server/sms/types";
import { isPermanentSendError } from "@/lib/server/smtp-sender";
import { isUnclearSendError, nothingWasSent } from "@/lib/server/unclear-send";

const servers: (Server | HttpServer)[] = [];
const listen = (server: Server | HttpServer) => new Promise<number>((resolve) => { servers.push(server); server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)); });
const sockets = new Set<Socket>();
const raw = (onData: (socket: Socket) => void) => listen(createServer((socket) => { sockets.add(socket); socket.on("error", () => undefined); socket.once("data", () => onData(socket)); }));
afterAll(() => { for (const socket of sockets) socket.destroy(); for (const server of servers) server.close(); });
const here = (port: number, scheme = "http") => `${scheme}://127.0.0.1:${port}/send`;
const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error("it was sent"); }, (error: any) => error);

const realFetch = smsTransport.fetch;
beforeAll(() => { guard.resolve.mockImplementation(async (url: string) => ({ url: new URL(url), hostname: new URL(url).hostname, addresses: [{ address: "127.0.0.1", family: 4 }] })); });
afterEach(() => { smsTransport.fetch = realFetch; queryOne.mockReset(); });

describe("what a network error proves", () => {
  const post = (url: string, timeoutMs = 2000) => failure(safeOutboundFetch(url, { method: "POST", body: "hello" }, { timeoutMs }));

  it("nothing was sent: refused, wrong kind of connection, our own refusal, a name that isn't found", async () => {
    const closed = createServer();
    const port = await new Promise<number>((resolve) => closed.listen(0, "127.0.0.1", () => resolve((closed.address() as AddressInfo).port)));
    await new Promise((resolve) => closed.close(resolve));
    expect(nothingWasSent(await post(here(port)))).toBe(true);
    const plain = await listen(httpServer((_request, response) => response.end("{}")));
    expect(nothingWasSent(await post(here(plain, "https")))).toBe(true);
    guard.resolve.mockRejectedValueOnce(new UnsafeDestinationError("Not allowed"));
    expect(nothingWasSent(await post("https://internal.example.com/"))).toBe(true);
    guard.resolve.mockImplementationOnce(() => new Promise(() => undefined));
    expect(nothingWasSent(await post("https://slow-names.example.com/", 50))).toBe(true);
    for (const code of ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
      expect([code, nothingWasSent(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code }) }))]).toEqual([code, true]);
    }
    expect(nothingWasSent(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ETIMEDOUT", syscall: "connect" }) }))).toBe(true);
  });

  it("nobody knows: no answer in time, a cut connection, half an answer", async () => {
    const silent = await raw(() => undefined);
    const late = await post(here(silent), 300);
    expect(late).toBeInstanceOf(OutboundTimeoutError);
    expect(nothingWasSent(late)).toBe(false);
    expect(nothingWasSent(await post(here(await raw((socket) => socket.destroy()))))).toBe(false);
    expect(nothingWasSent(await post(here(await raw((socket) => socket.resetAndDestroy()))))).toBe(false);
    expect(nothingWasSent(await post(here(await raw((socket) => { socket.write("HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{"); setTimeout(() => socket.destroy(), 50); }))))).toBe(false);
    for (const odd of [new Error("x"), null, "x", Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ETIMEDOUT", syscall: "read" }) })]) expect(nothingWasSent(odd)).toBe(false);
  });
});

const secret = () => randomUUID().replaceAll("-", "");
const TO = "+919800000001", BODY = "482913 is your sign-in code.";
const setups = {
  MSG91: { config: { senderId: "CAMPUS" }, secretConfig: { authKey: secret() } },
  PLIVO: { config: { senderId: "+14150000000", authId: secret().slice(0, 20) }, secretConfig: { authToken: secret() } },
  TWILIO: { config: { senderId: "+14150000000", accountSid: `AC${secret()}` }, secretConfig: { authToken: secret() } },
};
type Type = keyof typeof setups;
const kindOf = (error: unknown) => (isUnclearSendError(error) ? "unclear" : isPermanentSendError(error) ? "refused" : "later");
const sms = (type: Type) => failure(sendConnectorSms({ provider: { providerType: type, ...setups[type] }, sender: setups[type].config.senderId, recipient: TO, body: BODY, dlt: NO_DLT, statusCallback: null }));

describe("the SMS providers", () => {
  const html = `<html>${BODY} ${TO}</html>`;
  const cases: [Type, number, unknown, string][] = [
    ["MSG91", 200, html, "unclear"], ["MSG91", 200, {}, "unclear"], ["MSG91", 502, html, "unclear"], ["MSG91", 500, {}, "unclear"], ["MSG91", 504, "", "unclear"],
    ["MSG91", 503, html, "later"], ["MSG91", 429, html, "later"], ["MSG91", 200, { type: "error", code: "301" }, "later"], ["MSG91", 200, { type: "error", code: "202" }, "refused"], ["MSG91", 400, html, "refused"],
    ["PLIVO", 202, { message: "queued" }, "unclear"], ["PLIVO", 202, html, "unclear"], ["PLIVO", 500, { error: "x" }, "unclear"], ["PLIVO", 503, {}, "later"], ["PLIVO", 429, {}, "later"], ["PLIVO", 402, {}, "later"], ["PLIVO", 400, {}, "refused"],
    ["TWILIO", 201, {}, "unclear"], ["TWILIO", 201, html, "unclear"], ["TWILIO", 502, html, "unclear"], ["TWILIO", 500, { code: 20500 }, "later"], ["TWILIO", 429, {}, "later"], ["TWILIO", 201, { sid: "SM1", status: "failed", error_code: 30007 }, "refused"], ["TWILIO", 400, { code: 21211 }, "refused"],
  ];
  it.each(cases)("%s answers %i %j: %s", async (type, status, body, kind) => {
    smsTransport.fetch = (async () => ({ status, ok: status < 300, headers: new Headers(), text: typeof body === "string" ? body : JSON.stringify(body), truncated: false })) as unknown as typeof smsTransport.fetch;
    const error = await sms(type);
    expect(kindOf(error)).toBe(kind);
    for (const value of [BODY.slice(0, 6), TO.slice(3), ...Object.values(setups[type].secretConfig)]) expect(`${error.message} ${error.stack}`).not.toContain(value);
  });
  it("no answer at all", async () => {
    const fails = (error: unknown) => { smsTransport.fetch = (async () => { throw error; }) as unknown as typeof smsTransport.fetch; };
    fails(new OutboundTimeoutError(20_000));
    const unclear = await sms("TWILIO");
    expect(kindOf(unclear)).toBe("unclear");
    expect(unclear.message).toMatch(/^SMS_UNCONFIRMED: /);
    expect(codeText(unclear.message)).not.toMatch(/SMS_/);
    expect(unclear.cause).toBeUndefined();
    fails(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }));
    expect(kindOf(await sms("TWILIO"))).toBe("later");
  });
});

describe("a provider's own web API", () => {
  async function send(port: number) {
    queryOne.mockResolvedValueOnce({ id: "p1", tenantId: "w1", channel: "SMS", providerType: "GENERIC_HTTP", config: { endpointUrl: here(port) }, secretConfig: {} }).mockResolvedValue(null);
    return sendUnqueuedMessage({ id: randomUUID(), tenantId: "w1", channel: "SMS", recipient: TO, body: BODY, templateId: null });
  }
  const answering = (status: number, body = "", headers: Record<string, string> = {}) => listen(httpServer((_request, response) => { response.writeHead(status, headers); response.end(body); }));
  it.each([[500, "unclear"], [502, "unclear"], [504, "unclear"], [302, "unclear"], [303, "unclear"], [503, "later"], [429, "later"], [408, "later"], [400, "later"], [301, "later"]] as const)("answers %i: %s", async (status, kind) => {
    expect(kindOf(await failure(send(await answering(status, "", { Location: "/done" }))))).toBe(kind);
  });
  it("takes a yes without a readable id as sent, and never as a failure", async () => {
    for (const body of ["null", "OK", "", "[]", "7"]) expect(await send(await answering(200, body))).toEqual({ providerMessageId: null });
  });
  it("a cut connection is unclear, a refused one isn't", async () => {
    const cut = await failure(send(await raw((socket) => socket.destroy())));
    expect([kindOf(cut), cut.message]).toEqual(["unclear", expect.stringMatching(/^HTTP_CONNECTOR_UNCONFIRMED/)]);
    expect(codeText(cut.message)).not.toMatch(/HTTP_/);
  });
});

it("says so in the words the message log uses", () => {
  expect(statusDisplay("delivery", "UNKNOWN_ACCEPTANCE")).toEqual({ label: "Waiting for the provider's answer", tone: "warning" });
});
