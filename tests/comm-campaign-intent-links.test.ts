import { describe, expect, it } from "vitest";
import { createSendIntent, renderSendIntentContent, SendIntentError, type SendIntentTemplateSource } from "@/lib/server/comm-send-intent";
import { prepareTemplateContentForStorage } from "@/lib/communication-html/template-pipeline";
import { validateTemplateContent } from "@/lib/communication-templates/content";
import { STANDARD_TEMPLATE_FIELDS } from "@/lib/communication-templates/fields";
import { chunkIntentRequest } from "@/lib/server/communication-campaign-execution";
import type { VersionFacts } from "@/lib/server/communication-campaign-run-control";

// Communications P3 WP-3F (coordinator follow-up to P2 WP-J): campaign chunks pass the campaign version's
// tracking choice (Q7: on by default for marketing, the author may turn it off) and its UTM settings through
// the send intent's optional `campaign` field to WP-3C's prepareEmailForDelivery. The field is accepted for
// the CAMPAIGN entry point only. Natively: scripts/comm-campaign-execution-e2e.ts (snapshots of real chunks).

function blockSource(): SendIntentTemplateSource {
  const validated = validateTemplateContent({ editorType: "blocks", purpose: "MARKETING", subject: "Courses",
    variables: [],
    designJson: { schemaVersion: 1, type: "email", blocks: [
      { type: "button", id: "b1", label: "See courses", href: "https://example.org/courses" },
      { type: "footer", id: "f1" }] } } as never, { channel: "EMAIL", catalogue: STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
  if (!validated.ok) throw new Error("template invalid");
  const stored = prepareTemplateContentForStorage(validated.content);
  if (!stored.ok) throw new Error("template not stored");
  return { templateId: "t1", subject: stored.content.subject ?? "Courses", text: stored.content.textBody ?? "", html: stored.content.htmlBody, variables: [], pipeline: true };
}
const links = { oneClickUrl: "https://crm.example.test/api/public/comm/unsubscribe/pt1.x", preferencePageUrl: "https://crm.example.test/preferences/pt1.x", headers: {} } as never;
const button = (html: string | null) => (html ?? "").match(/<a[^>]*href="https:\/\/example\.org\/courses[^"]*"[^>]*>/)?.[0] ?? "";

describe("campaign tracking and UTM reach WP-3C's link policy", () => {
  it("default (no campaign settings): marketing links are trackable, no UTM", () => {
    const out = renderSendIntentContent(blockSource(), {}, links, true, "MARKETING", "Acme Ltd, Pune");
    expect(button(out.html)).not.toMatch(/ses:no-track/);
    expect(button(out.html)).not.toMatch(/utm_/);
  });

  it("tracking OFF: the button link is marked ses:no-track", () => {
    const out = renderSendIntentContent(blockSource(), {}, links, true, "MARKETING", "Acme Ltd, Pune", { tracking: false });
    expect(button(out.html)).toMatch(/ses:no-track/);
  });

  it("UTM present: appended to web links (not to the unsubscribe or preference links), tracking left on", () => {
    const out = renderSendIntentContent(blockSource(), {}, links, true, "MARKETING", "Acme Ltd, Pune", { tracking: true, utm: { utm_source: "crm", utm_campaign: "spring" } });
    expect(button(out.html)).toMatch(/utm_source=crm/);
    expect(button(out.html)).toMatch(/utm_campaign=spring/);
    expect(button(out.html)).not.toMatch(/ses:no-track/);
    expect(out.html ?? "").not.toMatch(/unsubscribe\/pt1\.x[^"]*utm_/);
  });

  it("the campaign field is refused outside the CAMPAIGN entry point (before any database work)", async () => {
    const body = { category: "MARKETING", purposeKey: "promo", subject: "Hi", text: "Hello", recipients: [{ to: "a@example.org" }], campaign: { runId: "r1", variantKey: "A", trackingMode: "OFF" } };
    const code = await createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: "t1" }, body).then(() => "OK", (e: unknown) => (e instanceof SendIntentError ? e.code : String(e)));
    expect(code).toBe("INVALID_REQUEST");
    const bad = await createSendIntent("CAMPAIGN", { kind: "WORKFLOW", tenantId: "t1" }, { ...body, campaign: { runId: "r1", variantKey: "F" } }).then(() => "OK", (e: unknown) => (e instanceof SendIntentError ? e.code : String(e)));
    expect(bad).toBe("INVALID_REQUEST");
  });

  it("WP-3F builds the chunk request from the frozen version: tracking, UTM, run and variant; deterministic for retries", () => {
    const facts = { versionId: "v1", content: {}, senderIdentityId: "s1", templateId: "t1", subject: "Courses", body: "", trackingMode: "OFF", utm: { utm_campaign: "spring" },
      maxRecipients: null, budgetCredits: null, quietHours: null, missedRunPolicy: null, recurring: false, variants: [], abTest: null } as VersionFacts;
    const recipients = [{ entityType: "LEAD" as const, entityId: "l1", normalizedAddress: "a@example.org" }];
    const one = chunkIntentRequest({ runId: "r1", facts, purposeKey: "promo", idempotencyKey: "cr:r1:1", recipients });
    expect(one).toEqual({
      category: "MARKETING", purposeKey: "promo", senderId: "s1", templateId: "t1",
      recipients: [{ to: "a@example.org", record: { entityType: "LEAD", entityId: "l1" } }],
      idempotencyKey: "cr:r1:1", campaign: { runId: "r1", variantKey: "A", trackingMode: "OFF", utm: { utm_campaign: "spring" } },
    });
    expect(chunkIntentRequest({ runId: "r1", facts, purposeKey: "promo", idempotencyKey: "cr:r1:1", recipients })).toEqual(one);
    // Owner decision (14 Dec 2026): no purpose consent required; without a frozen purpose none is sent.
    expect(chunkIntentRequest({ runId: "r1", facts: { ...facts, templateId: null, body: "Hello" }, purposeKey: null, idempotencyKey: "cr:r1:1", recipients })).toMatchObject({ subject: "Courses", text: "Hello" });
    expect("purposeKey" in chunkIntentRequest({ runId: "r1", facts, purposeKey: null, idempotencyKey: "cr:r1:1", recipients })).toBe(false);
  });
});
