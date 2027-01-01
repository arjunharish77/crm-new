import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Leaving a support session (audit Jan 2027, AUTH-03; owner decision of 1 Jan 2027: it asks for the
// admin's two-factor code). The server has three answers: a code is needed (or the one sent was wrong),
// back on the admin's own session, or signed out. The banner's window acts on each.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ isImpersonating: false }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));

import { afterExit, exitRequest } from "@/components/layout/impersonation-banner";

describe("after asking to leave a support session", () => {
  it("opens the window for the code when the server asks for one", () => {
    expect(afterExit({ codeNeeded: true })).toEqual({ step: "code" });
  });

  it("keeps the window open with the server's words beside the box after a wrong code", () => {
    expect(afterExit({ codeNeeded: true, message: "That code isn't right. Check it and try again." })).toEqual({ step: "code", error: "That code isn't right. Check it and try again." });
  });

  it("goes back to Super Admin when the server put the admin back on their own session", () => {
    expect(afterExit({ user: { id: "admin-1", isPlatformAdmin: true } })).toEqual({ step: "back", to: "/platform-admin/tenants" });
  });

  it("goes to the sign-in page with a plain reason when the admin's own session had ended, or after too many wrong codes", () => {
    for (const message of ["Your own session ended while you were visiting. Sign in again.", "Too many wrong codes. The visit has ended. Sign in again."]) {
      expect(afterExit({ signedOut: true, message })).toEqual({ step: "signIn", to: "/login", notice: message });
    }
  });

  it("goes to the sign-in page without a notice when the admin chose to end the visit", () => {
    expect(afterExit({ signedOut: true })).toEqual({ step: "signIn", to: "/login" });
  });

  it("never treats an answer as the admin's return unless it is exactly that", () => {
    for (const answer of [null, undefined, {}, { user: { id: "admin-1" }, signedOut: true }, { user: { id: "admin-1" }, codeNeeded: true }]) {
      expect(afterExit(answer).step).not.toBe("back");
    }
    expect(afterExit({ user: { id: "admin-1" }, codeNeeded: true })).toEqual({ step: "code" });
    expect(afterExit(null)).toEqual({ step: "signIn", to: "/login" });
  });
});

describe("what the window sends", () => {
  it("asks first without a code, sends the typed code without its spaces, and the way out without any code", () => {
    expect(exitRequest({ kind: "ask" })).toEqual({});
    expect(exitRequest({ kind: "code", code: " 123 456 " })).toEqual({ code: "123456" });
    expect(exitRequest({ kind: "code", code: "abcd-2345" })).toEqual({ code: "abcd-2345" });
    expect(exitRequest({ kind: "end" })).toEqual({ endVisit: true });
  });
});

describe("the window itself", () => {
  const source = readFileSync("src/components/layout/impersonation-banner.tsx", "utf8");

  it("is the shared window with one labelled box for a one-time code and the two buttons", () => {
    expect(source).toContain("<StandardDialog");
    expect(source).toContain("<FormField");
    expect(source).toMatch(/autoComplete="one-time-code"/);
    expect(source).toMatch(/inputMode=\{backupCode \? "text" : "numeric"\}/);
    expect(source).toContain("autoFocus");
    expect(source).toContain("Back to Super Admin");
    expect(source).toContain("End visit and sign in again");
    // Enter in the box sends the code: the box is in a form, and the main button submits that form.
    expect(source).toMatch(/<form id=\{FORM_ID\} onSubmit=/);
    expect(source).toMatch(/type="submit" form=\{FORM_ID\}/);
  });

  it("keeps nothing of the code or the session in the browser's storage", () => {
    expect(source).not.toMatch(/localStorage|sessionStorage\.|document\.cookie/);
  });
});
