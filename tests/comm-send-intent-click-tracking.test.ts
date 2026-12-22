import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderSendIntentContent, type SendIntentTemplateSource } from "@/lib/server/comm-send-intent";
import { buildClickTrackingHook } from "@/lib/server/comm-tracking-token";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";
import { prepareTemplateContentForStorage } from "@/lib/communication-html/template-pipeline";
import { validateTemplateContent } from "@/lib/communication-templates/content";
import { STANDARD_TEMPLATE_FIELDS } from "@/lib/communication-templates/fields";

// P3 WP-3L wiring in the send intent (done during WP-3J at the coordinator's request; WP-3L-REPORT §10):
// the message id is chosen before rendering and a click-tracking hook bound to it is passed to WP-3C's
// prepareEmailForDelivery for campaign MARKETING pipeline templates. Since 22 Dec 2026 (owner: opens and
// clicks on every workspace email to leads) every other workspace email is tracked after rendering
// (message-tracking.ts, tests/comm-wp3l-tracking.test.ts). Inert unless COMM_CLICK_TRACKING is `clicks`
// or `on`; the render step alone never rewrites transactional mail; unsubscribe / preference links never.

const ring = explicitSecretKeyring({ current: "k202612", keys: { k202612: Buffer.alloc(32, 5) } });
const links = { oneClickUrl: "https://crm.example.test/api/public/comm/unsubscribe/pt1.x", preferencePageUrl: "https://crm.example.test/preferences/pt1.x", headers: {} } as never;
const original = process.env.COMM_CLICK_TRACKING;
afterEach(() => {
  if (original === undefined) delete process.env.COMM_CLICK_TRACKING;
  else process.env.COMM_CLICK_TRACKING = original;
});

function source(purpose: "MARKETING" | "TRANSACTIONAL"): SendIntentTemplateSource {
  const blocks: unknown[] = [{ type: "button", id: "b1", label: "See courses", href: "https://example.org/courses" }];
  if (purpose === "MARKETING") blocks.push({ type: "footer", id: "f1" });
  const validated = validateTemplateContent({ editorType: "blocks", purpose, subject: "Courses", variables: [], designJson: { schemaVersion: 1, type: "email", blocks } } as never,
    { channel: "EMAIL", catalogue: STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
  if (!validated.ok) throw new Error(`template invalid: ${JSON.stringify(validated)}`);
  const stored = prepareTemplateContentForStorage(validated.content);
  if (!stored.ok) throw new Error("template not stored");
  return { templateId: "t1", subject: stored.content.subject ?? "Courses", text: stored.content.textBody ?? "", html: stored.content.htmlBody, variables: [], pipeline: true };
}
const hook = () => buildClickTrackingHook({ tenantId: "t1", messageId: "m-0001", baseUrl: "https://crm.example.test", keyring: ring });
const anchors = (html: string | null) => [...(html ?? "").matchAll(/<a\b[^>]*>/g)].map(match => match[0]);

describe("send intent click tracking (WP-3L hook, wired in comm-send-intent.ts)", () => {
  it("switch off (default): no hook, so no link is rewritten", () => {
    delete process.env.COMM_CLICK_TRACKING;
    expect(hook()).toBeNull();
    const out = renderSendIntentContent(source("MARKETING"), {}, links, true, "MARKETING", "Acme Ltd, Pune", null, hook());
    expect(out.html ?? "").not.toMatch(/\/t\/c\//);
    expect(anchors(out.html).some(a => a.includes("https://example.org/courses"))).toBe(true);
  });

  it("switch `clicks`: a marketing template's web link goes through the redirect; unsubscribe and preference links never do", () => {
    process.env.COMM_CLICK_TRACKING = "clicks";
    const out = renderSendIntentContent(source("MARKETING"), {}, links, true, "MARKETING", "Acme Ltd, Pune", null, hook());
    const all = anchors(out.html);
    expect(all.some(a => a.includes("https://crm.example.test/t/c/"))).toBe(true);
    expect(all.some(a => a.includes('href="https://example.org/courses'))).toBe(false);
    expect(all.some(a => a.includes("/unsubscribe/pt1.x"))).toBe(true);
    expect(all.some(a => a.includes("/preferences/pt1.x"))).toBe(true);
    expect(out.html ?? "").not.toMatch(/\/t\/o\//); // the open pixel only with `on`
  });

  it("switch on, but the author turned tracking off: nothing rewritten", () => {
    process.env.COMM_CLICK_TRACKING = "on";
    const out = renderSendIntentContent(source("MARKETING"), {}, links, true, "MARKETING", "Acme Ltd, Pune", { tracking: false }, hook());
    expect(out.html ?? "").not.toMatch(/\/t\/[co]\//);
  });

  it("transactional mail is never tracked, even if a hook were passed", () => {
    process.env.COMM_CLICK_TRACKING = "on";
    const out = renderSendIntentContent(source("TRANSACTIONAL"), {}, null, false, "TRANSACTIONAL", null, null, hook());
    expect(out.html ?? "").not.toMatch(/\/t\/[co]\//);
    expect(anchors(out.html).some(a => a.includes("https://example.org/courses"))).toBe(true);
  });

  it("createSendIntent binds the hook to the message id chosen before rendering: campaigns through their pipeline, every other workspace email tracked after rendering (22 Dec 2026)", () => {
    const code = readFileSync(join(__dirname, "../src/lib/server/comm-send-intent.ts"), "utf8");
    expect(code).toMatch(/const messageRef = randomUUID\(\);[\s\S]{0,1200}const hook = buildClickTrackingHook\(\{ tenantId, messageId: messageRef, baseUrl: deps\.baseUrl\(\) \}\);\s+if \(input\.campaign\) campaignTracking = marketing && content\.pipeline \? hook : null;\s+else messageHook = hook;/);
    expect(code.match(/const messageRef = randomUUID\(\)/g)).toHaveLength(1);
    expect(code.indexOf("const messageRef = randomUUID()")).toBeLessThan(code.indexOf("const rendered = render("));
  });
});
