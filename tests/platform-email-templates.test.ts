import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLATFORM_FROM, platformSender, renderPlatformTemplate } from "@/lib/server/platform-email-templates";

// Communications P1 WP-10 (p1-4 P1-4.1, P1-4.8): code-defined, versioned platform templates with no
// tracking, closed-by-default links, escaping, and platform-only senders (LEDGER Q4/Q5).
const BASE = "https://app.unnatify.test";
const RESET_LINK = `${BASE}/reset-password?token=${"a".repeat(64)}`;
const INVITE_LINK = `${BASE}/accept-invitation#token=${"b".repeat(64)}`;

beforeEach(() => {
  vi.stubEnv("APP_URL", BASE);
  vi.stubEnv("SYSTEM_EMAIL_REPLY_TO", "");
});
afterEach(() => vi.unstubAllEnvs());

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}

function assertNoTracking(html: string, text: string) {
  // The only image is the static logo; no pixels, no redirect hosts, no utm parameters.
  const images = html.match(/<img\b[^>]*>/g) ?? [];
  expect(images).toHaveLength(1);
  expect(images[0]).toContain(`src="${BASE}/brand/logo-email.png"`);
  for (const body of [html, text]) {
    expect(body).not.toMatch(/utm_|[?&](mc_|_hs|trk|click|open)=/i);
    expect(body).not.toMatch(/\{\{|\}\}/);
  }
  // Every link in the HTML points at the app itself.
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) expect(href.startsWith(`${BASE}/`)).toBe(true);
  for (const [, src] of html.matchAll(/src="([^"]+)"/g)) expect(src.startsWith(`${BASE}/`)).toBe(true);
}

describe("auth.password_reset v1", () => {
  it("contains the link exactly once in each part, with no tracking", () => {
    const rendered = renderPlatformTemplate("auth.password_reset", { name: "Asha Rao", link: RESET_LINK });
    expect(rendered).toMatchObject({ templateId: "auth.password_reset", templateVersion: 1, category: "AUTHENTICATION", purpose: "AUTH_PASSWORD_RESET", subject: "Reset your password" });
    expect(count(rendered.text, RESET_LINK)).toBe(1);
    expect(count(rendered.html, RESET_LINK)).toBe(1);
    expect(rendered.text.startsWith("Hi Asha,")).toBe(true);
    assertNoTracking(rendered.html, rendered.text);
  });

  it("keeps the pre-WP-10 wording (moved verbatim)", () => {
    const rendered = renderPlatformTemplate("auth.password_reset", { name: null, link: RESET_LINK });
    expect(rendered.text).toBe(`Hi,\n\nSomeone asked to reset the password for your account. To choose a new password, open this link within the next hour:\n\n${RESET_LINK}\n\nThe link works once. If you didn't ask for this, you can ignore this email; your password hasn't changed.\n`);
  });

  it("refuses a link on another host, scheme or page (closed by default)", () => {
    for (const link of [
      `https://evil.test/reset-password?token=x`,
      `${BASE}.evil.test/reset-password?token=x`,
      `javascript:alert(1)//${BASE}/reset-password`,
      `${BASE}/accept-invitation#token=x`,
      `${BASE}/reset-password?token=x" onclick="x`,
      `https://user:pass@app.unnatify.test/reset-password?token=x`,
      `${BASE}/r/redirect?to=${BASE}/reset-password`,
    ]) {
      expect(() => renderPlatformTemplate("auth.password_reset", { name: null, link }), link).toThrow("PLATFORM_TEMPLATE_LINK_INVALID");
    }
  });
});

describe("auth.invite v1", () => {
  it("renders text and HTML with the link once, the 3-day validity and no tracking", () => {
    const rendered = renderPlatformTemplate("auth.invite", { name: "Ravi Kumar", link: INVITE_LINK, workspaceName: "Acme College", inviterName: "Priya", expiresInHours: 72 });
    expect(rendered).toMatchObject({ templateId: "auth.invite", templateVersion: 1, category: "AUTHENTICATION", purpose: "AUTH_INVITE" });
    expect(rendered.subject).toBe("You're invited to join Acme College on Unnatify");
    expect(rendered.text).toContain("within the next 3 days");
    expect(count(rendered.text, INVITE_LINK)).toBe(1);
    expect(count(rendered.html, INVITE_LINK)).toBe(1);
    assertNoTracking(rendered.html, rendered.text);
  });

  it("escapes names and workspace names in HTML and strips control characters everywhere", () => {
    const rendered = renderPlatformTemplate("auth.invite", {
      name: "<script>alert(1)</script>",
      link: INVITE_LINK,
      workspaceName: "Evil\r\nBcc: victim@example.test <b>{{x}}</b>",
      inviterName: `"Mallory" <img src=x onerror=alert(1)>`,
      expiresInHours: 72,
    });
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).not.toContain("<b>");
    expect(rendered.html).not.toMatch(/<img src=x/);
    expect(rendered.html).toContain("&lt;script&gt;");
    expect(rendered.subject).not.toMatch(/[\r\n]/);
    // Plain text is not HTML: the name appears as typed (it can't add a line or a header).
    expect(rendered.text.split("\n")[0]).toBe("Hi <script>alert(1)</script>,");
    expect(rendered.subject + rendered.text + rendered.html).not.toMatch(/\{\{|\}\}/);
    assertNoTracking(rendered.html, rendered.text);
  });

  it("refuses a reset-page link and an invalid validity", () => {
    expect(() => renderPlatformTemplate("auth.invite", { name: null, link: RESET_LINK, workspaceName: null, inviterName: null, expiresInHours: 72 })).toThrow("PLATFORM_TEMPLATE_LINK_INVALID");
    expect(() => renderPlatformTemplate("auth.invite", { name: null, link: INVITE_LINK, workspaceName: null, inviterName: null, expiresInHours: 0 })).toThrow("PLATFORM_TEMPLATE_VARIABLE_INVALID");
  });
});

describe("system.mfa_change v1", () => {
  it("keeps the pre-WP-10 plain text and adds an escaped HTML part without tracking", () => {
    const rendered = renderPlatformTemplate("system.mfa_change", { name: "Asha <Rao>", change: "DISABLED" });
    expect(rendered).toMatchObject({ category: "SYSTEM", purpose: "SYSTEM_SECURITY_NOTICE", subject: "Two-factor sign-in was turned off", templateVersion: 1 });
    expect(rendered.text).toBe("Hi Asha,\n\nTwo-factor sign-in was turned off on your account just now. Other devices signed in as you were signed out.\n\nIf this wasn't you, reset your password straight away and ask your workspace administrator to reset your two-factor sign-in.\n");
    expect(rendered.html).not.toMatch(/href=/);
    assertNoTracking(rendered.html, rendered.text);
  });

  it("refuses an unknown change", () => {
    expect(() => renderPlatformTemplate("system.mfa_change", { name: null, change: "SOMETHING" as never })).toThrow("PLATFORM_TEMPLATE_VARIABLE_INVALID");
  });
});

describe("system.sign_in_alert v1", () => {
  it("tells about a lock and about wrong codes in plain words, with no link and no tracking", () => {
    for (const alert of [{ kind: "LOCKED", minutes: 30 }, { kind: "WRONG_CODES" }] as const) {
      const rendered = renderPlatformTemplate("system.sign_in_alert", { name: "Asha <Rao>", alert });
      expect(rendered).toMatchObject({ category: "SYSTEM", purpose: "SYSTEM_SECURITY_NOTICE", templateVersion: 1 });
      expect(rendered.html).not.toMatch(/href=/);
      assertNoTracking(rendered.html, rendered.text);
      expect({ subject: rendered.subject, text: rendered.text }).toMatchSnapshot();
    }
  });
  it("refuses a lock without its minutes and an unknown kind", () => {
    for (const alert of [{ kind: "LOCKED", minutes: 0 }, { kind: "LOCKED" }, { kind: "SOMETHING" }]) expect(() => renderPlatformTemplate("system.sign_in_alert", { name: null, alert: alert as never })).toThrow("PLATFORM_TEMPLATE_VARIABLE_INVALID");
  });
});

describe("version pinning", () => {
  it("pins every v1 output (a wording change must bump the version)", () => {
    const outputs = {
      reset: renderPlatformTemplate("auth.password_reset", { name: "Asha Rao", link: RESET_LINK }),
      invite: renderPlatformTemplate("auth.invite", { name: "Ravi", link: INVITE_LINK, workspaceName: "Acme", inviterName: null, expiresInHours: 72 }),
      mfa: renderPlatformTemplate("system.mfa_change", { name: "Asha", change: "ENABLED" }),
    };
    expect(outputs).toMatchSnapshot();
  });
});

describe("platform senders (LEDGER Q4/Q5)", () => {
  it("uses the approved platform addresses, never a workspace domain", () => {
    expect(platformSender("AUTHENTICATION")).toEqual({ from: "Unnatify <no-reply@auth.unnatify.com>" });
    expect(platformSender("SYSTEM")).toEqual({ from: "Unnatify <notifications@notify.unnatify.com>" });
    for (const from of Object.values(PLATFORM_FROM)) expect(from).toMatch(/@(auth|notify)\.unnatify\.com>$/);
  });

  it("adds Reply-To only for a single configured address", () => {
    vi.stubEnv("SYSTEM_EMAIL_REPLY_TO", "Support@Unnatify.com");
    expect(platformSender("AUTHENTICATION")).toEqual({ from: PLATFORM_FROM.AUTHENTICATION, replyTo: "support@unnatify.com" });
    for (const bad of ["a@b.com, c@d.com", "x@y.com\r\nBcc: z@w.com", "not-an-address", "Name <a@b.com>"]) {
      vi.stubEnv("SYSTEM_EMAIL_REPLY_TO", bad);
      expect(platformSender("SYSTEM"), bad).toEqual({ from: PLATFORM_FROM.SYSTEM });
    }
  });
});
