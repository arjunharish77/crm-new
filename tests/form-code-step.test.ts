import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiFetch: api.fetch }));
import { codeNeededBy, FormCodeStep } from "@/components/forms/form-code-step";
import { browserUuid } from "@/lib/browser-id";

// The browser's half of ATK-03 and ATK-05 (audit of January 2027).
const refused = (body: object) => Object.assign(new Error("Needs a code"), { status: 428, body });
const EMAIL = { way: "EMAIL" as const, to: "asha@example.com" }, SMS = { way: "SMS" as const, to: "+919800000101" };
afterEach(() => { vi.unstubAllGlobals(); api.fetch.mockReset(); });

describe("the code step of a public form", () => {
  it("asks for the code at once when there is one way, and sends the same answers", async () => {
    api.fetch.mockResolvedValue({ challenge: "half" });
    expect(await codeNeededBy(refused({ code: "CODE_NEEDED", ways: [EMAIL] }), "form-1", { "q-email": "asha@example.com" })).toMatchObject({ sent: EMAIL, challenge: "half", payload: { "q-email": "asha@example.com" } });
    expect(api.fetch.mock.calls[0][0]).toBe("/public/forms/form-1/code"); expect(JSON.parse(api.fetch.mock.calls[0][1].body)).toEqual({ way: "EMAIL", answers: { "q-email": "asha@example.com" } });
  });
  it("lets the visitor choose between several, and leaves every other refusal to the form", async () => {
    expect(await codeNeededBy(refused({ code: "CODE_NEEDED", ways: [EMAIL, SMS] }), "form-1", {})).toMatchObject({ sent: null });
    expect(await codeNeededBy(refused({ code: "FORM_VALIDATION" }), "form-1", {})).toBeNull(); expect(await codeNeededBy(new Error("offline"), "form-1", {})).toBeNull();
    expect(api.fetch).not.toHaveBeenCalled();
  });
  it("is one labelled field that a phone fills in by itself, with a new code after a while and a way back", () => {
    const draw = (sent: typeof EMAIL | null) => renderToStaticMarkup(createElement(FormCodeStep, { slug: "form-1", theme: "default", need: { payload: {}, ways: [EMAIL, SMS], sent, challenge: "half" }, onNeed: () => undefined, onSend: async () => undefined, onBack: () => undefined }));
    const html = draw(EMAIL);
    expect(html).toMatch(/autoComplete="one-time-code"/i); expect(html).toContain('inputMode="numeric"'); expect(html).toMatch(/<label[^>]*for="form-code"/);
    expect(html).toContain("Send a new code in 30 seconds"); expect(html).toContain("Use another address"); expect(html).toContain("asha@example.com");
    expect(draw(null)).toContain("By SMS to +919800000101");
  });
});

describe("the id of a visit", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  it("is a UUID in every browser", () => {
    expect(browserUuid()).toMatch(UUID);
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) }); expect(browserUuid()).toMatch(UUID);
    vi.stubGlobal("crypto", undefined); expect(browserUuid()).toMatch(UUID);
  });
});
