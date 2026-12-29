import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { redactBreadcrumb, redactPersonalData, redactSentryEvent, redactText } from "@/lib/log-redaction";
import { sentryOptions } from "@/lib/server/error-reporting";

// OPS-8 (phase B task B3-3): an error's own text can carry a student's email or phone number. It is
// masked before anything goes to Sentry, for the web server, the worker and the browser alike.
// Token-shaped values are built at run time so the repository never holds one.
const HEX = "3f9a0c1e2b7d4e6f".repeat(2);
const BASE64 = `${"Ab3dE5gH".repeat(5)}==`;
const LEAD_ID = "7c1d2e3f-1234-4a5b-8c9d-123456789012";

describe("redactPersonalData", () => {
  it("masks emails, phone numbers and tokens inside a database error", () => {
    expect(redactPersonalData(`duplicate key value violates unique constraint "Lead_email_key": (email)=(asha.k@example.com) phone +91 98765 43210 token ${HEX}`))
      .toBe('duplicate key value violates unique constraint "Lead_email_key": (email)=([email]) phone [phone] token [token]');
  });

  it.each([
    ["send to a@b.co failed", "send to [email] failed"],
    ["SMTP 550 rcpt <a@b.co>", "SMTP 550 rcpt <[email]>"],
    ["asha.k+test@mail.example.com, ravi@example.com", "[email], [email]"],
    ["/x?to=asha%40example.com", "/x?to=[email]"],
    ["919876543210@s.whatsapp.net", "[email]"],
    ["call 9876543210 failed", "call [phone] failed"],
    ["call 098765-43210 failed", "call [phone] failed"],
    ["call (+91) 98765-43210 failed", "call ([phone] failed"],
    ["phone=%2B919876543210", "phone=[phone]"],
    ["wa_919876543210", "wa_[phone]"],
    [`key ${BASE64} refused`, "key [token] refused"],
    ["GET https://crm.example/api/leads?search=Asha%20Rao failed", "GET https://crm.example/api/leads?[query] failed"],
  ])("%s", (input, expected) => {
    expect(redactPersonalData(input)).toBe(expected);
  });

  it("keeps ids, dates, codes and names of things readable", () => {
    for (const text of [
      `lead ${LEAD_ID} request req_12345 status 503`,
      "status 503 2026-12-29 14:22:05 attempt 3",
      "failed at 2026-12-29T08:52:05.123Z after 30000 ms",
      "connect ECONNREFUSED 127.0.0.1:5432",
      'violates unique constraint "InternalTicketFollower_tenantId_ticketId_userId_key"',
      "WHATSAPP_PHONE_NUMBER_ALREADY_CONNECTED_TO_ANOTHER_WORKSPACE",
      "at /app/node_modules/next/dist/server/base-server.js:1234:56",
      "GET /dashboard/leads/[id]",
      "Slow query (1520 ms): select l.id from \"Lead\" l where l.\"tenantId\" = $1 limit $2",
      "",
    ]) expect(redactPersonalData(text)).toBe(text);
  });

  it("stays fast on hostile text", () => {
    const started = Date.now();
    for (const text of ["a".repeat(100_000), "1 ".repeat(50_000), "a.".repeat(50_000), "1-".repeat(50_000) + "x", "@".repeat(100_000), "A1b2".repeat(25_000), "https://".repeat(12_000)]) redactPersonalData(text);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("isn't used for the server's own logs, which stay on the server", () => {
    expect(redactText("send to a@b.co failed")).toBe("send to a@b.co failed");
  });
});

describe("Sentry events", () => {
  const event = () => ({
    event_id: HEX,
    release: "sha-1234567",
    message: "send to a@b.co failed",
    logentry: { message: "send to %s failed", params: ["a@b.co"] },
    transaction: "GET /dashboard/leads/[id]",
    exception: { values: [{ type: "Error", value: "SMTP 550 rcpt <a@b.co>", stacktrace: { frames: [{ filename: `/app/chunks/${HEX}.js`, lineno: 12, function: "send" }] } }] },
    extra: { note: "phone 9876543210", nested: [{ to: "a@b.co" }], count: 3 },
    contexts: { trace: { trace_id: HEX, span_id: "abc" }, provider: { detail: "rejected 9876543210", status: 400 }, nextjs: { request_path: "/dashboard/leads?search=Asha", router_kind: "App Router" } },
    tags: { tenantId: LEAD_ID, requestId: "req_12345", route: "a@b.co could not be saved" },
    request: { url: "https://crm.example/dashboard/leads?search=Asha", headers: { "user-agent": "UA" } },
    user: { id: LEAD_ID },
    breadcrumbs: [
      { category: "fetch", data: { url: "/api/leads?search=Asha", method: "GET", status_code: 200, "http.query": "search=Asha" } },
      { category: "navigation", data: { from: "/dashboard/leads?q=Asha", to: `/dashboard/leads/${LEAD_ID}#notes` } },
      { category: "ui.click", message: "button[title=\"Call 9876543210\"]" },
    ],
    debug_meta: { images: [{ debug_id: HEX }] },
    sdkProcessingMetadata: { keep: true },
  });

  const check = (out: any) => {
    const json = JSON.stringify(out);
    for (const leak of ["a@b.co", "9876543210", "Asha"]) expect(json).not.toContain(leak);
    expect(out.message).toBe("send to [email] failed");
    expect(out.exception.values[0]).toEqual({ type: "Error", value: "SMTP 550 rcpt <[email]>", stacktrace: { frames: [{ filename: `/app/chunks/${HEX}.js`, lineno: 12, function: "send" }] } });
    expect(out.extra).toEqual({ note: "phone [phone]", nested: [{ to: "[email]" }], count: 3 });
    expect(out.contexts).toEqual({ trace: { trace_id: HEX, span_id: "abc" }, provider: { detail: "rejected [phone]", status: 400 }, nextjs: { request_path: "/dashboard/leads", router_kind: "App Router" } });
    expect(out.tags).toEqual({ tenantId: LEAD_ID, requestId: "req_12345", route: "[email] could not be saved" });
    expect(out.request.url).toBe("https://crm.example/dashboard/leads");
    expect(out.breadcrumbs[0].data).toEqual({ url: "/api/leads", method: "GET", status_code: 200 });
    expect(out.breadcrumbs[1].data).toEqual({ from: "/dashboard/leads", to: `/dashboard/leads/${LEAD_ID}` });
    // What Sentry needs to group and find an error is untouched.
    expect(out).toMatchObject({ event_id: HEX, release: "sha-1234567", transaction: "GET /dashboard/leads/[id]", user: { id: LEAD_ID }, debug_meta: { images: [{ debug_id: HEX }] }, sdkProcessingMetadata: { keep: true } });
  };

  it("are masked for the web server and the worker", () => {
    for (const component of ["web", "worker"] as const) check(sentryOptions("https://public@example.invalid/1", component).beforeSend(event()));
  });

  it("are masked in the shared function the browser uses too", () => {
    const input = event();
    check(redactSentryEvent(input));
    expect(input.message).toBe("send to a@b.co failed"); // the original error isn't changed
    const browser = readFileSync(path.resolve(__dirname, "../src/lib/client-error-reporting.ts"), "utf8");
    expect(browser).toMatch(/return redactSentryEvent\(event\)/);
    expect(browser).toMatch(/redactBreadcrumb\(crumb\)/);
  });

  it("masks a breadcrumb as it is recorded", () => {
    expect(redactBreadcrumb({ category: "fetch", message: "to a@b.co", data: { url: "/api/leads?search=Asha", method: "GET" } }))
      .toEqual({ category: "fetch", message: "to [email]", data: { url: "/api/leads", method: "GET" } });
  });

  it("survives odd shapes", () => {
    for (const odd of [{}, { exception: {} }, { exception: { values: [null] } }, { breadcrumbs: "x" }, { request: { url: 5 } }, { tags: null }, { message: undefined }]) {
      expect(() => redactSentryEvent(odd)).not.toThrow();
    }
    expect(redactSentryEvent(null)).toBeNull();
    vi.restoreAllMocks();
  });
});
