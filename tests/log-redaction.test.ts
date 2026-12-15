import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CIRCULAR,
  REDACTED,
  REDACTION_LIMITS,
  TRUNCATED,
  isRedactedKey,
  redactBreadcrumb,
  redactForLog,
  redactSentryEvent,
  redactText,
} from "@/lib/log-redaction";
import { logEvent, errorDetail } from "@/lib/server/logger";
import { sentryOptions } from "@/lib/server/error-reporting";

// G5 credential contract §3.6 rule 2 and §4.4 "Redaction".

const V1 = "v1:q83vEjRWeJA=:AAECAwQFBgcICQoLDA0ODw==:c2VjcmV0LXZhbHVl";
const V2 = "v2:k1:ZWRrLWJ5dGVzLWhlcmU=:aXYtYnl0ZXM=:dGFnLWJ5dGVz:Y2lwaGVydGV4dA==";
const AKIA = "AKIAIOSFODNN7EXAMPLE";
const ASIA = "ASIAZ3EXAMPLE7KEY123";
const BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-def_ghi";
const BASIC = "Basic dXNlcjpwYXNzd29yZA==";

const DENYLISTED_KEYS = [
  "secret", "clientSecret", "webhook_secret", "SECRET_KEY",
  "token", "accessToken", "refresh_token", "X-Auth-Token",
  "password", "basicPassword", "passwd", "db_passwd",
  "authorization", "Authorization", "proxy-authorization",
  "apiKey", "api_key", "api-key", "x-api-key", "APIKEY",
  "credential", "credentials", "awsCredentials",
  "signature", "x-plivo-signature-v3", "X-Hub-Signature-256",
  "cookie", "Cookie", "set-cookie",
  "__enc", "value__enc",
  "privateKey", "private_key", "private-key", "PRIVATEKEY",
];

describe("redactor: keys", () => {
  it.each(DENYLISTED_KEYS)("drops the value of key %s", (key) => {
    expect(isRedactedKey(key)).toBe(true);
    expect(redactForLog({ [key]: "plain-value", keep: "ok" })).toEqual({ [key]: REDACTED, keep: "ok" });
  });

  it("drops non-string values under a denylisted key too", () => {
    expect(redactForLog({ secretConfig: { apiKey: "x", region: "ap-south-1" }, token: 123, password: null })).toEqual({
      secretConfig: REDACTED, token: REDACTED, password: REDACTED,
    });
  });

  it("leaves non-secret fields unchanged", () => {
    const input = {
      ts: "2026-12-13T00:00:00.000Z", level: "error", msg: "JOB_FAILED", tenantId: "t-1", requestId: "r-1",
      count: 3, ok: false, missing: null, undef: undefined, status: 502, code: "PROVIDER_TIMEOUT",
      nested: { channel: "sms", provider: "plivo", attempts: [1, 2, 3], keyName: "user-agent" },
      text: "Basic validation failed for the bearer of this message", version: "v1:2", path: "/api/v1/leads",
    };
    expect(redactForLog(input)).toEqual(input);
    expect(JSON.stringify(redactForLog(input))).toBe(JSON.stringify(input));
  });
});

describe("redactor: values", () => {
  it.each([
    ["v1 ciphertext", V1],
    ["v2 ciphertext", V2],
    ["AWS AKIA key id", AKIA],
    ["AWS ASIA key id", ASIA],
    ["Bearer credential", BEARER],
    ["lower-case bearer credential", "bearer abc123.def"],
    ["Basic credential", BASIC],
  ])("masks a whole-value %s", (_name, value) => {
    expect(redactText(value)).toBe(REDACTED);
    expect(redactForLog({ note: value })).toEqual({ note: REDACTED });
  });

  it("masks credential shapes inside longer strings (error messages)", () => {
    expect(redactText(`decrypt failed for ${V1} (row 7)`)).toBe(`decrypt failed for ${REDACTED} (row 7)`);
    expect(redactText(`stored=${V2};`)).toBe(`stored=${REDACTED};`);
    expect(redactText(`The AWS Access Key Id ${AKIA} does not exist`)).toBe(`The AWS Access Key Id ${REDACTED} does not exist`);
    expect(redactText(`Authorization: ${BEARER} rejected`)).toBe(`Authorization: ${REDACTED} rejected`);
    expect(redactText(`header "${BASIC}" was refused`)).toBe(`header "${REDACTED}" was refused`);
    expect(redactText(`a ${AKIA} and b ${ASIA}`)).toBe(`a ${REDACTED} and b ${REDACTED}`);
  });

  it("does not mask look-alikes", () => {
    for (const text of [
      "AKIA123", // too short
      `X${AKIA}`, // part of a longer word
      "apiv1:a:b:c", // not a v1 prefix
      "v1:only:three", // 3 parts
      "Basic plan", // prose
      "Basic Authentication is required", // capitalised word, not base64
      "Basic validation failed", // lower-case word
      "basic dXNlcjpwYXNzd29yZA==", // scheme as written in a header only
    ]) expect(redactText(text)).toBe(text);
  });

  it("masks inside arrays and nested objects at any depth", () => {
    const input = { a: [{ b: [{ c: { d: [V1, "fine", { e: BEARER }] } }] }], list: [AKIA, "x"] };
    expect(redactForLog(input)).toEqual({ a: [{ b: [{ c: { d: [REDACTED, "fine", { e: REDACTED }] } }] }], list: [REDACTED, "x"] });
  });

  it("redacts denylisted keys nested in arrays of headers", () => {
    const input = { request: { headers: [{ authorization: "x" }, { "content-type": "application/json" }] } };
    expect(redactForLog(input)).toEqual({ request: { headers: [{ authorization: REDACTED }, { "content-type": "application/json" }] } });
  });
});

describe("redactor: structure and bounds", () => {
  it("is cycle safe and keeps shared (non-cyclic) references", () => {
    const shared = { name: "s" };
    const a: Record<string, unknown> = { shared, again: shared, token: "t" };
    a.self = a;
    const list: unknown[] = [1];
    list.push(list);
    a.list = list;
    const out = redactForLog(a) as Record<string, unknown>;
    expect(out.self).toBe(CIRCULAR);
    expect(out.list).toEqual([1, CIRCULAR]);
    expect(out.shared).toEqual({ name: "s" });
    expect(out.again).toEqual({ name: "s" });
    expect(out.token).toBe(REDACTED);
    expect(() => JSON.stringify(out)).not.toThrow();
  });

  it("never mutates its input", () => {
    const input = { password: "p", nested: { note: V1 } };
    redactForLog(input);
    expect(input).toEqual({ password: "p", nested: { note: V1 } });
  });

  it("bounds depth", () => {
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < REDACTION_LIMITS.maxDepth + 10; i += 1) deep = { child: deep };
    const json = JSON.stringify(redactForLog(deep));
    expect(json).toContain(TRUNCATED);
    expect(json).not.toContain("leaf");
  });

  it("bounds array length, string length and node count", () => {
    const big = Array.from({ length: REDACTION_LIMITS.maxArrayLength + 50 }, (_, i) => i);
    const out = redactForLog(big) as unknown[];
    expect(out).toHaveLength(REDACTION_LIMITS.maxArrayLength + 1);
    expect(out[out.length - 1]).toBe(`${TRUNCATED} 50 more`);

    const longString = `${"a".repeat(REDACTION_LIMITS.maxStringLength + 10)}`;
    expect(redactText(longString).length).toBeLessThan(REDACTION_LIMITS.maxStringLength + 20);
    expect(redactText(longString).endsWith(TRUNCATED)).toBe(true);

    const wide = Array.from({ length: 200 }, () => Array.from({ length: 200 }, () => ({ v: 1 })));
    const started = Date.now();
    const json = JSON.stringify(redactForLog(wide));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(json).toContain(TRUNCATED);
  });

  it("handles a large string with many credential shapes in linear time", () => {
    const text = `${BEARER} ${V1} `.repeat(700);
    const started = Date.now();
    const out = redactText(text);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out).not.toContain("eyJ");
    expect(out).not.toContain("v1:");
  });

  it("keeps Errors as Errors with masked message and stack and JSON-equal output", () => {
    const error = Object.assign(new TypeError(`provider said ${BEARER}`), { code: "E_AUTH", status: 401, headers: { authorization: "x", "x-request-id": "r" } });
    const out = redactForLog(error);
    expect(out).toBeInstanceOf(TypeError);
    expect(out).not.toBe(error);
    expect(out.message).toBe(`provider said ${REDACTED}`);
    expect(out.stack).not.toContain("eyJ");
    expect(out.stack).toContain(REDACTED);
    expect(JSON.parse(JSON.stringify(out))).toEqual({ code: "E_AUTH", status: 401, headers: { authorization: REDACTED, "x-request-id": "r" } });
    expect(error.message).toContain("eyJ"); // input untouched
  });

  it("redacts an Error's cause and its denylisted own properties", () => {
    const cause = new Error(`inner ${V1}`);
    const error = new Error("outer", { cause });
    (error as unknown as Record<string, unknown>).apiKey = "k";
    const out = redactForLog(error) as Error & { apiKey?: unknown };
    expect((out.cause as Error).message).toBe(`inner ${REDACTED}`);
    expect(Object.prototype.propertyIsEnumerable.call(out, "cause")).toBe(false);
    expect(out.apiKey).toBe(REDACTED);
  });

  it("follows toJSON like JSON.stringify and keeps Dates", () => {
    const when = new Date("2026-12-13T00:00:00.000Z");
    const custom = { toJSON: () => ({ apiKey: "k", ok: 1 }) };
    expect(JSON.stringify(redactForLog({ when, custom }))).toBe(JSON.stringify({ when, custom: { apiKey: REDACTED, ok: 1 } }));
  });

  it("passes primitives through", () => {
    expect(redactForLog(5)).toBe(5);
    expect(redactForLog(null)).toBe(null);
    expect(redactForLog(undefined)).toBe(undefined);
    expect(redactForLog(true)).toBe(true);
  });
});

describe("logEvent output", () => {
  afterEach(() => vi.restoreAllMocks());

  it("redacts every denylisted key and value pattern before writing", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fields: Record<string, unknown> = { tenantId: "t-1", callLogId: "log-1" };
    for (const key of DENYLISTED_KEYS) fields[key] = "leak-me";
    fields.values = { v1: V1, v2: V2, akia: AKIA, asia: ASIA, bearer: BEARER, basic: BASIC };
    fields.error = errorDetail(new Error(`upstream 401 for ${BEARER} using ${AKIA}`));
    logEvent("error", "PROVIDER_SEND_FAILED", fields);

    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0][0] as string;
    const parsed = JSON.parse(line);
    expect(parsed.msg).toBe("PROVIDER_SEND_FAILED");
    expect(parsed.level).toBe("error");
    expect(parsed.tenantId).toBe("t-1");
    expect(parsed.callLogId).toBe("log-1");
    for (const key of DENYLISTED_KEYS) expect(parsed[key]).toBe(REDACTED);
    expect(parsed.values).toEqual({ v1: REDACTED, v2: REDACTED, akia: REDACTED, asia: REDACTED, bearer: REDACTED, basic: REDACTED });
    expect(parsed.error.message).toBe(`upstream 401 for ${REDACTED} using ${REDACTED}`);
    for (const leak of ["leak-me", "eyJ", "AKIA", "ASIA", "dXNlcjpw", "v1:q83", "v2:k1"]) expect(line).not.toContain(leak);
  });

  it("keeps the existing shape for ordinary lines", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logEvent("info", "TELEPHONY_DISPOSITION_PUSHED", { tenantId: "t-1", callLogId: "log-1", attempts: 2 });
    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(Object.keys(parsed)).toEqual(["ts", "level", "msg", "tenantId", "callLogId", "attempts"]);
    expect(parsed).toMatchObject({ level: "info", msg: "TELEPHONY_DISPOSITION_PUSHED", tenantId: "t-1", callLogId: "log-1", attempts: 2 });
  });

  it("does not throw on a cyclic field (it used to, through JSON.stringify)", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => logEvent("warn", "CYCLE", { cyclic })).not.toThrow();
    expect(JSON.parse(spy.mock.calls[0][0] as string).cyclic).toEqual({ a: 1, self: CIRCULAR });
  });
});

describe("Sentry beforeSend / beforeBreadcrumb", () => {
  const options = sentryOptions("https://public@example.invalid/1", "web");

  function simulatedEvent() {
    return {
      event_id: "abc",
      level: "error",
      message: `request failed with ${BEARER}`,
      exception: { values: [{ type: "Error", value: `decrypt ${V2} failed`, stacktrace: { frames: [{ filename: "a.ts", lineno: 1 }] } }] },
      tags: { component: "web", requestId: "r-1", token: "t" },
      extra: Object.fromEntries([...DENYLISTED_KEYS.map((key) => [key, "leak-me"]), ["v1", V1], ["v2", V2], ["akia", AKIA], ["asia", ASIA], ["bearer", BEARER], ["basic", BASIC], ["status", 502]]),
      contexts: { provider: { name: "plivo", status: 401, apiKey: "k", detail: `key ${ASIA}` } },
      request: {
        url: "https://crm.example/api/x",
        method: "POST",
        headers: { "user-agent": "UA", authorization: BEARER, cookie: "sid=1", "x-plivo-signature-v3": "sig" },
        data: { password: "p" },
        cookies: { sid: "1" },
        query_string: "token=1",
      },
      user: { id: "u-1", email: "e@example.invalid" },
      breadcrumbs: [
        { category: "console", message: "dropped" },
        { category: "http", message: `GET with ${BEARER}`, data: { url: "/x", status_code: 200, headers: { authorization: "x" } } },
      ],
      sdkProcessingMetadata: { keep: { secret: "metadata is not sent and not walked" } },
    };
  }

  it("redacts extra, contexts, tags, message, exception values, request and breadcrumbs", () => {
    const event = options.beforeSend(simulatedEvent());
    const sent = { ...event };
    delete sent.sdkProcessingMetadata;
    const json = JSON.stringify(sent);
    for (const leak of ["leak-me", "eyJ", "AKIA", "ASIA", "dXNlcjpw", "v1:q83", "v2:k1", "sid=1", "e@example"]) expect(json).not.toContain(leak);

    for (const key of DENYLISTED_KEYS) expect(event.extra[key]).toBe(REDACTED);
    expect(event.extra).toMatchObject({ v1: REDACTED, v2: REDACTED, akia: REDACTED, asia: REDACTED, bearer: REDACTED, basic: REDACTED, status: 502 });
    expect(event.contexts.provider).toEqual({ name: "plivo", status: 401, apiKey: REDACTED, detail: `key ${REDACTED}` });
    expect(event.tags).toEqual({ component: "web", requestId: "r-1", token: REDACTED });
    expect(event.message).toBe(`request failed with ${REDACTED}`);
    expect(event.exception.values[0].value).toBe(`decrypt ${REDACTED} failed`);
    expect(event.request.headers).toEqual({ "user-agent": "UA" }); // existing scrub still applies first
    expect(event.request.data).toBeUndefined();
    expect(event.user).toEqual({ id: "u-1" });
    expect(event.breadcrumbs).toEqual([{ category: "http", message: `GET with ${REDACTED}`, data: { url: "/x", status_code: 200, headers: { authorization: REDACTED } } }]);
    // SDK-internal metadata is passed through by reference, not rewritten.
    expect(event.sdkProcessingMetadata).toEqual({ keep: { secret: "metadata is not sent and not walked" } });
  });

  it("redactSentryEvent on its own covers request headers and data that the scrub would not see", () => {
    const event = redactSentryEvent({ request: { headers: { Authorization: "x", "X-Api-Key": "k", accept: "*/*" }, data: { body: `t=${AKIA}` } } });
    expect(event).toEqual({ request: { headers: { Authorization: REDACTED, "X-Api-Key": REDACTED, accept: "*/*" }, data: { body: `t=${REDACTED}` } } });
  });

  it("beforeBreadcrumb drops console crumbs and redacts the rest", () => {
    expect(options.beforeBreadcrumb({ category: "console", message: "x" })).toBeNull();
    expect(options.beforeBreadcrumb({ category: "fetch", message: `${BASIC}`, data: { cookie: "c", method: "GET" } })).toEqual({
      category: "fetch", message: REDACTED, data: { cookie: REDACTED, method: "GET" },
    });
    expect(redactBreadcrumb({ category: "x", data: { token: "t" } })).toEqual({ category: "x", data: { token: REDACTED } });
  });
});
