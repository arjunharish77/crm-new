import { describe, expect, it } from "vitest";
import { appendUtm, applyLinkPolicy, classifyLink, normalizeUtm } from "@/lib/communication-html/link-policy";
import { renderBlockDocument } from "@/lib/communication-html/render";
import { parseBlockDocument } from "@/lib/communication-templates/block-document";

// P3 WP-3C: the link policy (P3_PLAN §6.7 link rules; Q7 tracking on by default for marketing;
// P3-F9 utmDefaults finally applied). Matrix: purpose x link kind x author no-track x campaign
// tracking setting x UTM.

const HTML = [
  '<p><a href="https://example.com/offer?x=1&amp;y=2" style="color:#1a73e8;">Offer</a></p>',
  '<p><a ses:no-track href="https://example.com/private">Private</a></p>',
  '<p><a href="mailto:sales@example.com">Mail us</a> <a href="tel:+911234567890">Call</a></p>',
  '<p><a ses:no-track href="{{system.unsubscribe_url}}">Unsubscribe</a> <a href="{{system.preference_url}}">Preferences</a></p>',
  '<p><a href="https://lists.example.com/unsubscribe?id=1">Old unsubscribe</a> <a href="https://example.com/email-preferences">Old prefs</a></p>',
  '<p><a href="https://example.com/?utm_source=keep">Has UTM</a><a href="https://example.com/#top"><img src="https://cdn.example/a.png" alt="Logo"></a></p>',
].join("\n");

const UTM = { utm_source: "newsletter", utm_medium: "email", utm_campaign: "Dec sale & more", utm_term: "", junk: "x", utm_content: "a\nb" };

function decisions(purpose: string | null, options: Parameters<typeof applyLinkPolicy>[1]["tracking"] = undefined, utm: Record<string, unknown> | null = null) {
  return applyLinkPolicy(HTML, { purpose, tracking: options, utm });
}

describe("link policy: marketing (Q7 default on)", () => {
  const { html, plan } = decisions("MARKETING", undefined, UTM);

  it("tracks ordinary web links and reports the plan", () => {
    expect(plan.marketing).toBe(true);
    expect(plan.clickTracking).toBe(true);
    expect(plan.openTracking).toBe(true);
    expect(plan.clickRewrite).toBe("PLAN_ONLY");
    expect(plan.linkCount).toBe(10);
    expect(plan.links.map((link) => [link.label, link.kind, link.decision])).toEqual([
      ["Offer", "web", "TRACKED"],
      ["Private", "web", "AUTHOR_NO_TRACK"],
      ["Mail us", "mailto", "NON_WEB_SCHEME"],
      ["Call", "tel", "NON_WEB_SCHEME"],
      ["Unsubscribe", "unsubscribe", "SYSTEM_LINK"],
      ["Preferences", "preference", "SYSTEM_LINK"],
      ["Old unsubscribe", "unsubscribe", "SYSTEM_LINK"],
      ["Old prefs", "preference", "SYSTEM_LINK"],
      ["Has UTM", "web", "TRACKED"],
      ["Logo", "web", "TRACKED"],
    ]);
    expect(plan.trackedLinkCount).toBe(3);
  });

  it("never lets unsubscribe, preference, mailto, tel or author-marked links be tracked", () => {
    expect(html).toContain('<a ses:no-track href="{{system.unsubscribe_url}}">');
    expect(html).toContain('<a ses:no-track href="{{system.preference_url}}">');
    expect(html).toContain('<a ses:no-track href="mailto:sales@example.com">');
    expect(html).toContain('<a ses:no-track href="tel:+911234567890">');
    expect(html).toContain('<a ses:no-track href="https://lists.example.com/unsubscribe?id=1">');
    expect(html).toContain('<a ses:no-track href="https://example.com/private">');
    expect(html.match(/ses:no-track/g)?.length).toBe(7);
  });

  it("appends UTM (finding P3-F9) to tracked-eligible web links only, keeping existing values", () => {
    expect(plan.utm).toEqual({ utm_source: "newsletter", utm_medium: "email", utm_campaign: "Dec sale & more" });
    expect(html).toContain('href="https://example.com/offer?x=1&amp;y=2&amp;utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=Dec%20sale%20%26%20more"');
    expect(html).toContain('href="https://example.com/?utm_source=keep&amp;utm_medium=email&amp;utm_campaign=Dec%20sale%20%26%20more"');
    expect(html).toContain('href="https://example.com/?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=Dec%20sale%20%26%20more#top"');
    expect(html).toContain('href="https://example.com/private"');
    expect(html).toContain('href="{{system.unsubscribe_url}}"');
    expect(html).toContain('href="https://lists.example.com/unsubscribe?id=1"');
    expect(html).toContain('href="mailto:sales@example.com"');
    const offer = plan.links[0];
    expect(offer.utmAdded).toEqual(["utm_source", "utm_medium", "utm_campaign"]);
    expect(offer.href).toBe("https://example.com/offer?x=1&y=2");
    expect(plan.links[8].utmAdded).toEqual(["utm_medium", "utm_campaign"]);
    for (const link of plan.links.filter((item) => item.kind !== "web" || item.decision === "AUTHOR_NO_TRACK")) expect(link.utmAdded).toEqual([]);
  });

  it("the author can turn tracking off per campaign; system links stay untracked, UTM still applies", () => {
    for (const setting of [false, { clicks: false, opens: false }] as const) {
      const off = decisions("MARKETING", setting, UTM);
      expect(off.plan.clickTracking).toBe(false);
      expect(off.plan.openTracking).toBe(false);
      expect(off.plan.trackedLinkCount).toBe(0);
      expect(off.html.match(/<a /g)?.length).toBe(off.html.match(/<a ses:no-track /g)?.length);
      expect(off.plan.links[0].decision).toBe("TRACKING_OFF");
      expect(off.plan.links[0].utmAdded.length).toBe(3);
    }
    const opensOnly = decisions("MARKETING", { clicks: false, opens: true });
    expect(opensOnly.plan.openTracking).toBe(true);
    expect(opensOnly.plan.trackedLinkCount).toBe(0);
  });
});

describe("link policy: never on transactional, business, auth or system mail", () => {
  it.each(["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "AUTHENTICATION", "SYSTEM", null, "SOMETHING_NEW"])("%s: nothing tracked, no UTM, every link marked", (purpose) => {
    const { html, plan } = decisions(purpose, true, UTM);
    expect(plan.marketing).toBe(false);
    expect(plan.clickTracking).toBe(false);
    expect(plan.openTracking).toBe(false);
    expect(plan.trackedLinkCount).toBe(0);
    expect(plan.utm).toEqual({});
    expect(html).not.toContain("utm_medium");
    expect(html.match(/<a /g)?.length).toBe(10);
    expect(html.match(/<a ses:no-track /g)?.length).toBe(10);
    expect(plan.links.every((link) => link.decision === "NOT_MARKETING" && link.utmAdded.length === 0)).toBe(true);
  });
});

describe("link policy helpers", () => {
  it("classifies links", () => {
    expect(classifyLink("{{system.unsubscribe_url}}")).toBe("unsubscribe");
    expect(classifyLink("{{ system.preference_url }}")).toBe("preference");
    expect(classifyLink("https://x.example/opt-out")).toBe("unsubscribe");
    expect(classifyLink("https://x.example/preferences")).toBe("preference");
    expect(classifyLink("https://x.example/preferences-of-cats")).toBe("web");
    expect(classifyLink("MAILTO:a@b.c")).toBe("mailto");
    expect(classifyLink("tel:1")).toBe("tel");
    expect(classifyLink("ftp://x")).toBe("other");
  });

  it("normalizes UTM: five keys, short single-line values, no tokens", () => {
    expect(normalizeUtm({ utm_source: " a ", utm_medium: "x".repeat(201), utm_campaign: "{{x}}", utm_term: 5, utm_content: "ok", other: "no" })).toEqual({ utm_source: "a", utm_content: "ok" });
    expect(normalizeUtm(null)).toEqual({});
  });

  it("appends UTM without touching the scheme, host, path or tokens", () => {
    expect(appendUtm("https://x.example/a?b={{lead}}", { utm_source: "s" })).toEqual({ href: "https://x.example/a?b={{lead}}&utm_source=s", added: ["utm_source"] });
    expect(appendUtm("https://x.example/a?", { utm_source: "s" }).href).toBe("https://x.example/a?utm_source=s");
    expect(appendUtm("https://x.example/a?UTM_SOURCE=z", { utm_source: "s" }).added).toEqual([]);
    expect(appendUtm("https://x.example/", {}).added).toEqual([]);
  });

  it("is deterministic and leaves untouched tags byte-for-byte", () => {
    const a = applyLinkPolicy(HTML, { purpose: "MARKETING", utm: UTM });
    const b = applyLinkPolicy(HTML, { purpose: "MARKETING", utm: UTM });
    expect(a.html).toBe(b.html);
    const plain = applyLinkPolicy('<p style="x">t</p><a href="https://e.example/">e</a>', { purpose: "MARKETING" });
    expect(plain.html).toBe('<p style="x">t</p><a href="https://e.example/">e</a>');
  });

  it("works on a rendered block template (footer links stay untracked)", () => {
    const parsed = parseBlockDocument({ schemaVersion: 1, type: "email", blocks: [
      { type: "button", id: "b", label: "Go", href: "https://example.com/go" },
      { type: "button", id: "b2", label: "Quiet", href: "https://example.com/quiet", noTrack: true },
      { type: "footer", id: "f" },
    ] });
    if (!parsed.ok) throw new Error("doc");
    const { plan } = applyLinkPolicy(renderBlockDocument(parsed.value).html, { purpose: "MARKETING", utm: { utm_source: "s" } });
    expect(plan.links.map((link) => [link.label, link.decision, link.utmAdded.length])).toEqual([
      ["Go", "TRACKED", 1],
      ["Quiet", "AUTHOR_NO_TRACK", 0],
      ["Unsubscribe", "SYSTEM_LINK", 0],
      ["Email preferences", "SYSTEM_LINK", 0],
    ]);
  });
});
