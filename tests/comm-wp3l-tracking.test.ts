import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";
import { DERIVED_KEY_PURPOSES, isRegisteredSecretPurpose } from "@/lib/server/secret-locations";
import {
  TRACKING_TOKEN_PURPOSE, buildClickTrackingHook, decodeClickToken, decodeOpenToken, mintClickToken, mintOpenToken, trackingMode,
} from "@/lib/server/comm-tracking-token";
import { catalogueEntriesFromTemplate, destinationMatchesCatalogue, redirectBaseOf, sanitizedUrl } from "@/lib/communication-analytics/link-catalogue";
import { addOpenPixel, applyClickTracking } from "@/lib/communication-html/click-tracking";
import { applyLinkPolicy } from "@/lib/communication-html/link-policy";
import { trackMessageHtml } from "@/lib/communication-html/message-tracking";
import { prepareEmailForDelivery } from "@/lib/communication-html/template-pipeline";
import { renderBlockDocument } from "@/lib/communication-html/render";
import { parseBlockDocument, type BlockDocument } from "@/lib/communication-templates/block-document";
import type { TemplateVariable } from "@/lib/communication-templates/variables";

// Communications P3 WP-3L: tracking tokens (tamper, no clear ids), the link catalogue and its URL rules
// (no open redirect), and the send-time rewrite through WP-3C's delivery pipeline (never for
// transactional mail, unsubscribe/preference links, mailto/tel or author no-track links).

const k1 = randomBytes(32), k2 = randomBytes(32);
const ring = explicitSecretKeyring({ current: "k202612", keys: { k202612: k1 } });
const rotated = explicitSecretKeyring({ current: "k202701", keys: { k202612: k1, k202701: k2 } });
const other = explicitSecretKeyring({ current: "k202612", keys: { k202612: k2 } });
const now = new Date("2026-12-14T10:00:00Z");
const click = { tenantId: "tenant-a-1234", messageId: "6f1f7b9e-1111-4c2a-9d1e-1234567890ab", linkKey: "link-2", destination: "https://shop.example.com/sale?utm_source=news&who=asha%40example.com", now };

function flip(token: string, at: number) {
  const chars = token.split("");
  chars[at] = chars[at] === "A" ? "B" : "A";
  return chars.join("");
}

describe("tracking tokens", () => {
  it("are a registered derived key, not a stored-secret purpose", () => {
    expect(DERIVED_KEY_PURPOSES).toContain(TRACKING_TOKEN_PURPOSE);
    expect(isRegisteredSecretPurpose(TRACKING_TOKEN_PURPOSE)).toBe(false);
  });

  it("round-trip and carry no tenant id, message id, link, destination or address in clear", () => {
    const token = mintClickToken(click, ring);
    expect(token).toMatch(/^c1\.k202612\.[A-Za-z0-9_-]+$/);
    const raw = Buffer.from(token.split(".")[2], "base64url").toString("latin1");
    for (const secret of [click.tenantId, click.messageId, "link-2", "shop.example.com", "asha", "example.com", Buffer.from(click.tenantId).toString("base64url")]) {
      expect(token).not.toContain(secret);
      expect(raw).not.toContain(secret);
    }
    expect(decodeClickToken(token, { keyring: ring, now })).toMatchObject({ status: "valid", payload: { tenantId: click.tenantId, messageId: click.messageId, linkKey: "link-2", destination: click.destination } });
    expect(mintClickToken(click, ring)).not.toBe(token); // random IV
  });

  it("refuse any tampering: each changed character, key id swap, kind swap, truncation, another key, junk", () => {
    const token = mintClickToken(click, ring);
    const body = token.indexOf(".", 3) + 1;
    for (let i = body; i < token.length; i += 7) expect(decodeClickToken(flip(token, i), { keyring: ring, now }).status).toBe("invalid");
    expect(decodeClickToken(token.replace("k202612", "k202701"), { keyring: rotated, now })).toMatchObject({ status: "invalid", reason: "AUTH" });
    expect(decodeOpenToken(token.replace(/^c1/, "o1"), { keyring: ring, now }).status).toBe("invalid");
    expect(decodeClickToken(token.slice(0, -4), { keyring: ring, now }).status).toBe("invalid");
    expect(decodeClickToken(token, { keyring: other, now })).toMatchObject({ status: "invalid", reason: "AUTH" });
    expect(decodeClickToken(token.replace("k202612", "zz9999"), { keyring: ring, now })).toMatchObject({ status: "invalid", reason: "KEY_UNKNOWN" });
    for (const junk of [null, undefined, 42, "", "c1..", "c1.k202612.<script>", `c1.k202612.${"A".repeat(5000)}`]) expect(decodeClickToken(junk, { keyring: ring, now }).status).toBe("invalid");
    // An open token can't be used as a click token.
    const open = mintOpenToken({ tenantId: click.tenantId, messageId: click.messageId, now }, ring);
    expect(decodeClickToken(open.replace(/^o1/, "c1"), { keyring: ring, now }).status).toBe("invalid");
    expect(decodeOpenToken(open, { keyring: ring, now })).toMatchObject({ status: "valid", payload: { tenantId: click.tenantId, messageId: click.messageId } });
  });

  it("keep working after a key rotation while the old key stays in the keyring; refuse tokens from the future", () => {
    const token = mintClickToken(click, ring);
    expect(decodeClickToken(token, { keyring: rotated, now }).status).toBe("valid");
    const future = mintClickToken({ ...click, now: new Date(now.getTime() + 3_600_000) }, ring);
    expect(decodeClickToken(future, { keyring: ring, now }).status).toBe("invalid");
  });

  it("refuse destinations that aren't plain absolute http(s) URLs", () => {
    for (const destination of ["javascript:alert(1)", "//evil.example/x", "https://user:pw@evil.example/", "data:text/html,x", "ftp://x.example/", `https://x.example/${"a".repeat(2100)}`]) {
      expect(() => mintClickToken({ ...click, destination }, ring)).toThrow(/TRACKING_TOKEN_INPUT_INVALID/);
    }
    expect(() => mintClickToken({ ...click, linkKey: "../x" }, ring)).toThrow();
  });

  it("the switch: off by default (no hook), clicks only, or clicks and opens", () => {
    const before = process.env.COMM_CLICK_TRACKING;
    try {
      delete process.env.COMM_CLICK_TRACKING;
      expect(trackingMode()).toBe("off");
      expect(buildClickTrackingHook({ tenantId: "t1", messageId: "m1", baseUrl: "https://crm.example" , keyring: ring })).toBeNull();
      process.env.COMM_CLICK_TRACKING = "clicks";
      const hook = buildClickTrackingHook({ tenantId: "t1", messageId: "m1", baseUrl: "https://crm.example/", keyring: ring, now });
      expect(hook?.openPixelUrl?.()).toBeNull();
      const url = hook!.clickUrl({ id: "link-1", kind: "web", label: "", href: "", finalHref: "", track: true, decision: "TRACKED", utmAdded: [] }, "https://x.example/a");
      expect(url).toMatch(/^https:\/\/crm\.example\/t\/c\/c1\.k202612\./);
      process.env.COMM_CLICK_TRACKING = "on";
      expect(buildClickTrackingHook({ tenantId: "t1", messageId: "m1", baseUrl: "https://crm.example", keyring: ring })?.openPixelUrl?.()).toMatch(/^https:\/\/crm\.example\/t\/o\/o1\./);
      expect(() => buildClickTrackingHook({ tenantId: "t1", messageId: "m1", baseUrl: "javascript:x", keyring: ring })).toThrow(/TRACKING_BASE_URL_INVALID/);
    } finally {
      if (before === undefined) delete process.env.COMM_CLICK_TRACKING; else process.env.COMM_CLICK_TRACKING = before;
    }
  });
});

describe("link catalogue and redirect rule (no open redirect)", () => {
  const html = [
    '<a href="https://shop.example.com/sale?c={{code}}">Sale</a>',
    '<a ses:no-track href="https://shop.example.com/private">Private</a>',
    '<a href="mailto:hi@example.com">Mail</a>',
    '<a href="https://{{host}}/x">Bad host</a>',
    '<a href="{{system.unsubscribe_url}}">Unsubscribe</a>',
    '<a href="{{system.preference_url}}">Preferences</a>',
  ].join("");

  it("catalogues every link with the send path's decisions; only plain web links are redirect targets", () => {
    const entries = catalogueEntriesFromTemplate(html, { purpose: "MARKETING", utm: { utm_source: "news" } });
    expect(entries.map((e) => [e.linkKey, e.decision, e.tracked])).toEqual([
      ["link-1", "TRACKED", true], ["link-2", "AUTHOR_NO_TRACK", false], ["link-3", "NON_WEB_SCHEME", false],
      ["link-4", "NOT_TRACKABLE", false], ["link-5", "SYSTEM_LINK", false], ["link-6", "SYSTEM_LINK", false],
    ]);
    expect(entries[0]).toMatchObject({ label: "Sale", sanitizedUrl: "https://shop.example.com/sale?c&utm_source", redirectBase: "https://shop.example.com/sale" });
    expect(entries.every((e) => !e.sanitizedUrl.includes("{{") && !e.sanitizedUrl.includes("news"))).toBe(true);
    expect(catalogueEntriesFromTemplate(html, { purpose: "TRANSACTIONAL" }).every((e) => !e.tracked && e.decision === "NOT_MARKETING")).toBe(true);
    expect(catalogueEntriesFromTemplate(html, { purpose: "MARKETING", tracking: false }).every((e) => !e.tracked)).toBe(true);
  });

  it("sanitized URLs drop query values, fragments, credentials and token text", () => {
    expect(sanitizedUrl("https://a.example/p?email=asha%40x.com&b=2#frag")).toBe("https://a.example/p?b&email");
    expect(sanitizedUrl("https://a.example/{{secret}}/p")).toBe("(personalised link)");
    expect(sanitizedUrl("mailto:asha@x.com")).toBe("mailto:");
    expect(sanitizedUrl("javascript:alert(1)")).toBe("(not a web link)");
    expect(redirectBaseOf("https://user:pw@a.example/x")).toBeNull();
  });

  it("the redirect target must match scheme, host, port and path exactly", () => {
    const entry = { redirectBase: "https://shop.example.com/sale", tracked: true, kind: "web" };
    expect(destinationMatchesCatalogue("https://shop.example.com/sale?c=1&utm_source=news", entry)).toBe(true);
    for (const bad of [
      "https://evil.example/sale", "http://shop.example.com/sale", "https://shop.example.com:8443/sale", "https://shop.example.com/sale/../admin",
      "https://shop.example.com/sale2", "https://shop.example.com.evil.example/sale", "https://shop.example.com@evil.example/sale",
      "//shop.example.com/sale", "javascript:alert(1)//https://shop.example.com/sale", "https://shop.example.com/Sale", `https://shop.example.com/sale?${"x".repeat(2100)}`,
    ]) expect(destinationMatchesCatalogue(bad, entry)).toBe(false);
    expect(destinationMatchesCatalogue("https://shop.example.com/sale", { ...entry, tracked: false })).toBe(false);
    expect(destinationMatchesCatalogue("https://shop.example.com/sale", { ...entry, kind: "unsubscribe" })).toBe(false);
  });
});

function doc(blocks: unknown[]): BlockDocument {
  const parsed = parseBlockDocument({ schemaVersion: 1, type: "email", blocks });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

describe("send-time rewrite through the delivery pipeline", () => {
  const variables: TemplateVariable[] = [{ key: "code", source: "lead", fieldId: "cf_code", required: false, default: "none" }];
  const stored = renderBlockDocument(doc([
    { type: "button", id: "b", label: "Shop", href: "https://shop.example.com/sale?c={{code}}" },
    { type: "button", id: "n", label: "Docs", href: "https://docs.example.com/x", noTrack: true },
    { type: "footer", id: "f" },
  ]));
  const system = { "system.unsubscribe_url": "https://crm.example/u/tok", "system.preference_url": "https://crm.example/preferences/tok", "system.postal_address": "1 Road" };
  const hookCalls: Array<{ link: string; destination: string }> = [];
  const hook = {
    clickUrl: (link: { id: string }, destination: string) => { hookCalls.push({ link: link.id, destination }); return `https://crm.example/t/c/TOKEN-${link.id}`; },
    openPixelUrl: () => "https://crm.example/t/o/OPEN",
  };
  const base = { templateHtml: stored.html, textBody: stored.text, subject: "Hi", variables, values: { code: { state: "value" as const, value: "A B" } }, mode: "send" as const, system };

  it("marketing: tracked links go to the redirect with the exact personalised destination; the rest are untouched; pixel added", () => {
    hookCalls.length = 0;
    const sent = prepareEmailForDelivery({ ...base, purpose: "MARKETING", utm: { utm_source: "news" }, clickTracking: hook });
    expect(hookCalls).toEqual([{ link: "link-1", destination: "https://shop.example.com/sale?c=A%20B&utm_source=news" }]);
    expect(sent.html).toContain('<a ses:no-track href="https://crm.example/t/c/TOKEN-link-1"');
    expect(sent.html).toContain('href="https://docs.example.com/x"');
    expect(sent.html).toContain('href="https://crm.example/u/tok"');
    expect(sent.html).toContain('href="https://crm.example/preferences/tok"');
    expect(sent.html).not.toContain("t/c/TOKEN-link-2");
    expect(sent.html).toContain('<img src="https://crm.example/t/o/OPEN" width="1" height="1" alt=""');
    expect(sent.linkPlan).toMatchObject({ clickRewrite: "REDIRECT", rewrittenLinkCount: 1, openPixel: true });
    const without = prepareEmailForDelivery({ ...base, purpose: "MARKETING", utm: { utm_source: "news" } });
    expect(without.linkPlan.clickRewrite).toBe("PLAN_ONLY");
    expect(without.htmlHash).not.toBe(sent.htmlHash);
  });

  it("never for transactional, business, auth or system mail, nor when the campaign turned tracking off", () => {
    for (const purpose of ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "AUTHENTICATION", "SYSTEM", null]) {
      hookCalls.length = 0;
      const sent = prepareEmailForDelivery({ ...base, purpose, clickTracking: hook });
      expect(hookCalls).toEqual([]);
      expect(sent.html).not.toContain("/t/c/");
      expect(sent.html).not.toContain("/t/o/");
      expect(sent.linkPlan.clickRewrite).toBe("PLAN_ONLY");
    }
    hookCalls.length = 0;
    const off = prepareEmailForDelivery({ ...base, purpose: "MARKETING", tracking: false, clickTracking: hook });
    expect(hookCalls).toEqual([]);
    expect(off.html).not.toContain("/t/");
    const clicksOnly = prepareEmailForDelivery({ ...base, purpose: "MARKETING", tracking: { clicks: true, opens: false }, clickTracking: hook });
    expect(clicksOnly.html).toContain("/t/c/");
    expect(clicksOnly.html).not.toContain("/t/o/");
  });

  it("the preview never rewrites; a plan that doesn't match the HTML changes nothing", () => {
    const { html, plan } = applyLinkPolicy('<a href="https://a.example/x">A</a>', { purpose: "MARKETING" });
    expect(applyClickTracking(`${html}<a href="https://b.example/y">B</a>`, plan, hook)).toMatchObject({ rewritten: 0, pixel: false });
    expect(applyClickTracking(html, plan, null)).toMatchObject({ html, rewritten: 0 });
    expect(applyClickTracking(html, plan, { clickUrl: () => null })).toMatchObject({ html, rewritten: 0 });
  });
});

describe("tracking every workspace email to leads (22 Dec 2026: opens and clicks)", () => {
  const url = "https://crm.example.test/t/o/o1.k0.abc";
  const hook = {
    clickUrl: (link: { id: string }, destination: string) => `https://crm.example.test/t/c/c1.k0.${link.id}.${encodeURIComponent(destination)}`,
    openPixelUrl: () => url,
  };
  const html = '<html><body><p>Hi <a href="https://example.org/fees?x=1">fees</a>, <a href="mailto:a@b.example">mail</a>, <a href="{{system.unsubscribe_url}}">unsubscribe</a>, <a ses:no-track href="https://example.org/private">private</a></p></body></html>';

  it("the pixel helper goes just before </body>, or at the end; nothing without a web URL", () => {
    expect(addOpenPixel("<html><body><p>Hi</p></body></html>", url).html).toMatch(/<p>Hi<\/p><img src="https:\/\/crm\.example\.test\/t\/o\/o1\.k0\.abc" width="1" height="1" alt="" style="[^"]+" \/><\/body><\/html>$/);
    expect(addOpenPixel("<p>Hi</p>", url).html).toMatch(/^<p>Hi<\/p><img /);
    expect(addOpenPixel("<p>Hi</p>", null)).toEqual({ html: "<p>Hi</p>", pixel: false });
    expect(addOpenPixel("<p>Hi</p>", "javascript:alert(1)")).toEqual({ html: "<p>Hi</p>", pixel: false });
  });

  it("business, transactional and marketing mail: web links redirected and catalogued; mailto, unsubscribe and author no-track left alone; pixel", () => {
    for (const purpose of ["BUSINESS_COMMUNICATION", "TRANSACTIONAL", "MARKETING"]) {
      const tracked = trackMessageHtml(html, { purpose, hook, tracking: { clicks: true, opens: true } });
      expect(tracked.rewritten).toBe(1);
      expect(tracked.pixel).toBe(true);
      expect(tracked.html).toContain("https://crm.example.test/t/c/c1.k0.link-1.");
      expect(tracked.html).not.toContain('href="https://example.org/fees?x=1"');
      expect(tracked.html).toContain('href="mailto:a@b.example"');
      expect(tracked.html).toContain('href="{{system.unsubscribe_url}}"');
      expect(tracked.html).toContain('href="https://example.org/private"');
      expect(tracked.html).not.toContain("utm_");
      const tracked1 = tracked.catalogue.filter((entry) => entry.tracked);
      expect(tracked1).toEqual([expect.objectContaining({ linkKey: "link-1", redirectBase: "https://example.org/fees", sanitizedUrl: expect.not.stringContaining("x=1") })]);
      expect(tracked.catalogue.map((entry) => entry.decision)).toEqual(["TRACKED", "NON_WEB_SCHEME", "SYSTEM_LINK", "AUTHOR_NO_TRACK"]);
    }
  });

  it("clicks only (COMM_CLICK_TRACKING=clicks): no pixel; nothing at all without a hook or with both off", () => {
    const clicksOnly = trackMessageHtml(html, { purpose: "BUSINESS_COMMUNICATION", hook, tracking: { clicks: true, opens: false } });
    expect([clicksOnly.rewritten, clicksOnly.pixel]).toEqual([1, false]);
    expect(trackMessageHtml(html, { purpose: "BUSINESS_COMMUNICATION", hook: null, tracking: { clicks: true, opens: true } })).toEqual({ html, catalogue: [], rewritten: 0, pixel: false });
    expect(trackMessageHtml(html, { purpose: "BUSINESS_COMMUNICATION", hook, tracking: { clicks: false, opens: false } })).toEqual({ html, catalogue: [], rewritten: 0, pixel: false });
  });

  it("a link the redirect couldn't accept is never rewritten (no dead link)", () => {
    const long = `<a href="https://example.org/${"x".repeat(2100)}">long</a>`;
    const tracked = trackMessageHtml(long, { purpose: "BUSINESS_COMMUNICATION", hook, tracking: { clicks: true, opens: false } });
    expect(tracked.rewritten).toBe(0);
    expect(tracked.catalogue).toEqual([]);
  });

  it("without trackAllPurposes, non-marketing mail is still never tracked by the policy", () => {
    expect(applyLinkPolicy(html, { purpose: "BUSINESS_COMMUNICATION" }).plan.links.every((link) => link.decision === "NOT_MARKETING")).toBe(true);
    expect(applyLinkPolicy(html, { purpose: "BUSINESS_COMMUNICATION", trackAllPurposes: true }).plan.links[0].decision).toBe("TRACKED");
  });

  it("the send path tracks every non-campaign workspace email (not one entry point); the redirect checks the email's own catalogue; reports use the flags", () => {
    const intent = readFileSync("src/lib/server/comm-send-intent.ts", "utf8");
    expect(intent).toContain("if (input.campaign) campaignTracking = marketing && content.pipeline ? hook : null;\n        else messageHook = hook;");
    expect(intent).toContain("if (messageHook && rendered.html) {");
    expect(intent).not.toMatch(/entryPoint === "INDIVIDUAL" && actor\.kind === "USER" && rendered\.html/);
    const tracking = readFileSync("src/lib/server/comm-tracking.ts", "utf8");
    expect(tracking).toContain('if (row.category !== "MARKETING" && !row.openTracking && !row.clickTracking) return null;');
    expect(tracking).toContain('scope.scopeKind === "MESSAGE" ? await readCatalogue(tx, tenantId, scope)');
    const rollups = readFileSync("src/lib/server/comm-analytics-rollups.ts", "utf8");
    expect(rollups).toContain(`or coalesce((o.payload->>'clickTracking')::boolean, false)`);
    expect(rollups).toContain(`or coalesce((o.payload->>'openTracking')::boolean, false)`);
    expect(readFileSync("migrations/0208_comm_link_catalogue_message_scope.sql", "utf8")).toContain(`check ("scopeKind" in ('CAMPAIGN_VARIANT', 'TEMPLATE', 'MESSAGE'))`);
  });
});

describe("automatic opens and clicks on the timeline (22 Dec 2026)", () => {
  // Owner, 22 Dec 2026: the record's message history shows only Queued, Delivered, Opened, Link clicked and
  // the negative outcomes, without bracketed words; every other row (and automatic opens/clicks) is hidden.
  it("message history shows only what matters, in plain words", async () => {
    const { listMessageEvents } = await import("@/lib/server/comm-timeline");
    let n = 0;
    const row = (eventType: string, extra: Record<string, unknown> = {}) => ({ id: `e${++n}`, outboxId: "o1", source: "PROVIDER", eventType, bounceType: null, detailCode: null, occurredAt: `2026-12-22T12:23:${String(n).padStart(2, "0")}Z`, isSimulator: false, automated: null, ...extra });
    const rows = [
      row("QUEUED", { source: "LIFECYCLE" }), row("SEND"), row("SENT", { source: "LIFECYCLE" }), row("DELIVERY_DELAY"), row("DELIVERY"),
      row("OPEN", { automated: true }), row("CLICK", { automated: true }), row("OPEN", { automated: false }), row("CLICK"), row("OPEN"),
      row("BOUNCE", { bounceType: "PERMANENT" }), row("BOUNCE", { bounceType: "TRANSIENT" }), row("COMPLAINT"), row("REJECT"), row("RENDERING_FAILURE"),
      row("FAILED", { source: "LIFECYCLE" }), row("SUPPRESSED", { source: "LIFECYCLE" }), row("CANCELLED", { source: "LIFECYCLE" }),
      row("EXPIRED", { source: "LIFECYCLE" }), row("UNKNOWN_ACCEPTANCE", { source: "LIFECYCLE" }),
    ];
    const events = (await listMessageEvents(async () => rows as any, "t1", ["o1"])).get("o1")!;
    expect(events.map((event) => event.label)).toEqual([
      "Queued", "Delivered", "Opened", "Link clicked", "Opened", "Bounced", "Bounced", "Marked as spam", "Rejected", "Couldn't be sent",
      "Failed", "Not sent: address suppressed", "Cancelled before sending", "Expired before sending", "Delivery status unknown",
    ]);
    for (const event of events) expect(event.label).not.toMatch(/[()]/);
  });

  it("the 50-row cap counts only the rows that are shown", async () => {
    const { listMessageEvents } = await import("@/lib/server/comm-timeline");
    const noise = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, outboxId: "o1", source: "PROVIDER", eventType: "SEND", bounceType: null, detailCode: null, occurredAt: "2026-12-22T12:00:00Z", isSimulator: false }));
    const delivered = { id: "d1", outboxId: "o1", source: "PROVIDER", eventType: "DELIVERY", bounceType: null, detailCode: null, occurredAt: "2026-12-22T12:01:00Z", isSimulator: false };
    const events = (await listMessageEvents(async () => [...noise, delivered] as any, "t1", ["o1"])).get("o1")!;
    expect(events.map((event) => event.label)).toEqual(["Delivered"]);
  });

  // 22 Dec 2026: Latest activity stayed "Delivered" after a real open and click, because the tracking
  // endpoint wrote the history row but never refreshed the email's activity.
  it("an open or click refreshes the email's activity, after the click's final automatic verdict", () => {
    const tracking = readFileSync("src/lib/server/comm-tracking.ts", "utf8");
    expect(tracking).toContain("await refreshMessageActivity(tx, tenantId, messageId);");
    expect(tracking.match(/await refreshMessageActivity\(tx, tenantId, messageId\);/g)).toHaveLength(2);
    const click = tracking.slice(tracking.indexOf("export async function recordClick"), tracking.indexOf("export async function recordOpen"));
    expect(click.indexOf("refreshMessageActivity")).toBeGreaterThan(click.indexOf("LINK_BURST"));
    expect(tracking).toContain('savepoint comm_tracking_activity');
  });

  it("click automations find the link's label in a per-email catalogue too", () => {
    expect(readFileSync("src/lib/server/automation-engagement.ts", "utf8")).toContain(`or (c."scopeKind" = 'MESSAGE' and c."scopeId" = o.id))`);
  });
});
