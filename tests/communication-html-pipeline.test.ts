import { describe, expect, it } from "vitest";
import { applyTemplateVariablesToHtml, findHtmlTokenProblems } from "@/lib/communication-html/html-variables";
import { checkEmail, contrastRatio } from "@/lib/communication-html/checks";
import { buildPreviewDocument, previewCsp } from "@/lib/communication-html/preview";
import { htmlToText } from "@/lib/communication-html/html-text";
import { HtmlScanError, scanHtml } from "@/lib/communication-html/html-scan";
import { buildTemplatePreview, prepareEmailForDelivery, prepareTemplateContentForStorage, templateHtmlForDelivery } from "@/lib/communication-html/template-pipeline";
import { renderBlockDocument } from "@/lib/communication-html/render";
import { parseBlockDocument, type BlockDocument } from "@/lib/communication-templates/block-document";
import { TemplateVariableError, type TemplateVariable } from "@/lib/communication-templates/variables";
import type { NormalizedTemplateContent } from "@/lib/communication-templates/content";

// P3 WP-3C: variables filled into HTML by context, the accessibility and size checks, the
// sandboxed preview document, and the save / preview / send pipeline.

const variables: TemplateVariable[] = [
  { key: "first_name", source: "lead", fieldId: "lead_name", required: false, default: "there" },
  { key: "salary", source: "lead", fieldId: "cf_salary", required: false },
  { key: "code", source: "lead", fieldId: "cf_code", required: true },
];

function doc(blocks: unknown[], settings?: Record<string, unknown>): BlockDocument {
  const parsed = parseBlockDocument({ schemaVersion: 1, type: "email", ...(settings ? { settings } : {}), blocks });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

describe("variables in HTML", () => {
  const html = '<p>Hi {{first_name}} &amp; co</p><img src="https://cdn.example/a.png" alt="For {{first_name}}"><a href="https://example.com/x?n={{first_name}}&amp;c={{code}}" title="{{first_name}}">x</a><a ses:no-track href="{{system.unsubscribe_url}}">U</a><p>{{system.postal_address}}</p>';
  const xss = `<script>alert("x")</script>&'`;

  it("escapes each value for where it lands", () => {
    const result = applyTemplateVariablesToHtml(html, {
      variables,
      values: { first_name: { state: "value", value: xss }, code: { state: "value", value: "A B/C" } },
      mode: "send",
      system: { "system.unsubscribe_url": "https://app.example/u/abc?t=1&s=2", "system.postal_address": "1 Road & Co <Pune>" },
    });
    expect(result.output).toContain("<p>Hi &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39; &amp; co</p>");
    expect(result.output).toContain('alt="For &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;\'"');
    expect(result.output).toContain(`href="https://example.com/x?n=${encodeURIComponent(xss).replace(/&/g, "&amp;")}&amp;c=A%20B%2FC"`);
    expect(result.output).toContain('href="https://app.example/u/abc?t=1&amp;s=2"');
    expect(result.output).toContain("<p>1 Road &amp; Co &lt;Pune&gt;</p>");
    expect(result.output).not.toContain("<script");
    expect(() => scanHtml(result.output)).not.toThrow();
  });

  it("masks hidden fields in preview, uses defaults when sending, fails closed when it must", () => {
    const preview = applyTemplateVariablesToHtml(html, { variables, values: { first_name: { state: "hidden" } }, mode: "preview" });
    expect(preview.output).toContain("Hi ••• &amp; co");
    expect(preview.output).toContain("https://unsubscribe.example.invalid/preview");
    expect(preview.masked).toEqual(["first_name"]);
    expect(preview.missing).toEqual(["code"]);
    const send = applyTemplateVariablesToHtml(html, { variables, values: { first_name: { state: "hidden" }, code: { state: "value", value: "1" } }, mode: "send", system: { "system.unsubscribe_url": "https://a.example/u", "system.postal_address": "x" } });
    expect(send.output).toContain("Hi there");
    expect(() => applyTemplateVariablesToHtml(html, { variables, values: { code: { state: "value", value: "1" } }, mode: "send", system: { "system.postal_address": "x" } })).toThrow(TemplateVariableError);
    expect(() => applyTemplateVariablesToHtml(html, { variables, values: { code: { state: "value", value: "1" } }, mode: "send", system: { "system.unsubscribe_url": "javascript:alert(1)", "system.postal_address": "x" } })).toThrow(/TEMPLATE_SYSTEM_PLACEHOLDER_MISSING/);
    expect(() => applyTemplateVariablesToHtml(html, { variables, values: {}, mode: "send", system: { "system.unsubscribe_url": "https://a.example/u", "system.postal_address": "x" } })).toThrow(/TEMPLATE_VARIABLE_MISSING/);
  });

  it("refuses tokens anywhere they can't be escaped safely", () => {
    for (const bad of [
      '<img src="https://cdn.example/{{first_name}}.png" alt="">',
      '<p style="color:{{first_name}}">x</p>',
      '<a href="https://{{first_name}}.example/">x</a>',
      '<a name="{{first_name}}">x</a>',
      "<!-- {{first_name}} --><p>x</p>",
      "<style>p{color:{{first_name}}}</style>",
    ]) {
      expect(findHtmlTokenProblems(bad).length, bad).toBeGreaterThan(0);
      expect(() => applyTemplateVariablesToHtml(bad, { variables, values: {}, mode: "preview" }), bad).toThrow(TemplateVariableError);
    }
    expect(findHtmlTokenProblems(html)).toEqual([]);
  });

  it("the scanner refuses malformed markup instead of guessing", () => {
    expect(() => scanHtml('<a href="x>')).toThrow(HtmlScanError);
    expect(() => scanHtml("<p")).toThrow(HtmlScanError);
    expect(() => scanHtml("<!-- open")).toThrow(HtmlScanError);
  });
});

describe("accessibility and size checks", () => {
  it("requires alt text, warns on heading order, link text and lang", () => {
    const html = '<!DOCTYPE html><html><body><h2>a</h2><h4>b</h4><img src="https://x.example/a.png"><img src="https://x.example/b.png" alt=""><a href="https://x.example/"></a><a href="https://x.example/"><img src="https://x.example/c.png" alt="Logo"></a></body></html>';
    const { issues, stats } = checkEmail(html);
    expect(issues.map((issue) => [issue.code, issue.severity])).toEqual([
      ["HEADING_ORDER", "warning"],
      ["HEADING_ORDER", "warning"],
      ["IMAGE_ALT_MISSING", "error"],
      ["LINK_TEXT_MISSING", "warning"],
      ["LANG_MISSING", "warning"],
    ]);
    expect(stats).toMatchObject({ linkCount: 2, imageCount: 3, headingCount: 2 });
  });

  it("warns above 100 KB (Gmail clipping) and above 50 links", () => {
    const big = `<html lang="en"><body><p>${"x".repeat(100 * 1024)}</p>${'<a href="https://x.example/">l</a>'.repeat(51)}</body></html>`;
    const codes = checkEmail(big).issues.map((issue) => issue.code);
    expect(codes).toContain("HTML_SIZE_LARGE");
    expect(codes).toContain("LINK_COUNT_HIGH");
    const small = checkEmail('<html lang="en"><body><p>x</p></body></html>');
    expect(small.issues).toEqual([]);
    expect(small.stats.htmlBytes).toBeLessThan(100);
  });

  it("warns on weak contrast in the design", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
    expect(contrastRatio("#ffffff", "#ffffff")).toBe(1);
    const design = doc([{ type: "button", id: "b", label: "Pale", href: "https://x.example/", backgroundColor: "#ffff00", textColor: "#ffffff" }], { textColor: "#aaaaaa", linkColor: "#1a73e8" });
    const { checks } = renderBlockDocument(design);
    expect(checks.issues.filter((issue) => issue.code === "CONTRAST_LOW").map((issue) => issue.location)).toEqual(["settings.textColor", "blocks.0"]);
  });
});

describe("sandboxed preview document", () => {
  const html = renderBlockDocument(doc([
    { type: "image", id: "i", src: "https://cdn.example/a.png", alt: "Hero", href: "https://example.com/" },
    { type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Read", marks: [{ type: "link", attrs: { href: "https://example.com/r" } }] }] }] } },
    { type: "footer", id: "f" },
  ])).html;

  it("blocks everything, makes links inert and holds back remote images by default", () => {
    const preview = buildPreviewDocument(html);
    expect(preview).toContain(`<meta http-equiv="Content-Security-Policy" content="${previewCsp(false)}">`);
    expect(previewCsp(false)).toContain("default-src 'none'");
    expect(previewCsp(false)).toContain("img-src 'none'");
    expect(previewCsp(false)).toContain("script-src 'none'");
    expect(previewCsp(false)).toContain("form-action 'none'");
    expect(preview).not.toMatch(/\shref=/);
    expect(preview).toContain('title="https://example.com/r"');
    expect(preview).not.toContain('src="https://cdn.example/a.png"');
    expect(preview).toContain('data-preview-blocked="true"');
    expect(preview).toContain('alt="Hero"');
  });

  it("loads https images only when asked", () => {
    const preview = buildPreviewDocument(html, { loadImages: true });
    expect(preview).toContain("img-src https:");
    expect(preview).toContain('src="https://cdn.example/a.png"');
  });
});

describe("html to text", () => {
  it("keeps structure, link targets and tokens", () => {
    expect(htmlToText('<h1>Title</h1><p>Hi {{first_name}},<br />see <a href="https://x.example/?a={{code}}">this</a>.</p><ul><li>one</li><li>two</li></ul><p><a href="{{system.unsubscribe_url}}">Unsubscribe</a></p><img src="https://x" alt="Logo"><table><tr><td>a</td><td>b</td></tr></table>'))
      .toBe("Title\n\nHi {{first_name}},\nsee this (https://x.example/?a={{code}}).\n\n- one\n- two\n\nUnsubscribe ({{system.unsubscribe_url}})\n\n[Logo]\na b");
  });
});

describe("save / preview / send pipeline", () => {
  const base = (over: Partial<NormalizedTemplateContent>): NormalizedTemplateContent => ({
    editorType: "blocks", purpose: "MARKETING", subject: "Hi {{first_name}}", designJson: null, designSchemaVersion: 1, textBody: "", htmlBody: null,
    variables, description: null, snippets: [], warnings: [], ...over,
  });

  it("blocks: renders and stores HTML, text and the sanitizer version; sanitizes custom-HTML blocks", () => {
    const design = doc([
      { type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "first_name" } }] }] } },
      { type: "custom_html", id: "c", html: '<p onclick="x()">Raw<script>x</script></p>', sanitize: "required" },
      { type: "footer", id: "f" },
    ]);
    const result = prepareTemplateContentForStorage(base({ designJson: design }));
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.content.htmlBody).toContain("<!DOCTYPE html>");
    expect(result.content.htmlBody).toContain("Hi {{first_name}}");
    expect(result.content.textBody).toContain("Hi {{first_name}}");
    expect(result.content.sanitizerVersion).toMatch(/^email-html-1\+sanitize-html@2\.18\.2$/);
    expect(result.content.htmlHash).toMatch(/^[0-9a-f]{64}$/);
    expect((result.content.designJson as BlockDocument).blocks[1]).toMatchObject({ type: "custom_html", html: "<p>Raw</p>" });
    expect(result.content.warnings.map((warning) => warning.code)).toContain("CUSTOM_HTML_SANITIZED");
  });

  it("blocks: an image without alt inside custom HTML refuses the save; empty custom HTML too", () => {
    const noAlt = prepareTemplateContentForStorage(base({ designJson: doc([{ type: "custom_html", id: "c", html: '<img src="https://x.example/a.png">', sanitize: "required" }, { type: "footer", id: "f" }]) }));
    expect(noAlt.ok).toBe(false);
    if (!noAlt.ok) expect(noAlt.issues.map((issue) => issue.code)).toContain("IMAGE_ALT_MISSING");
    const empty = prepareTemplateContentForStorage(base({ designJson: doc([{ type: "custom_html", id: "c", html: "<script>x</script>", sanitize: "required" }, { type: "footer", id: "f" }]) }));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.issues.map((issue) => issue.code)).toContain("CUSTOM_HTML_EMPTY_AFTER_SANITIZE");
  });

  it("custom HTML: stores the sanitized fragment; marketing placeholders must survive sanitizing", () => {
    const ok = prepareTemplateContentForStorage(base({ editorType: "custom_html", designJson: null, designSchemaVersion: null, textBody: "Hi", htmlBody: '<p>Hi</p><iframe></iframe><a href="{{system.unsubscribe_url}}">U</a> {{system.postal_address}}' }));
    if (!ok.ok) throw new Error(JSON.stringify(ok.issues));
    expect(ok.content.htmlBody).toBe('<p>Hi</p><a href="{{system.unsubscribe_url}}">U</a> {{system.postal_address}}');
    expect(ok.content.textBody).toBe("Hi");
    expect(ok.content.warnings.map((warning) => warning.code)).toContain("HTML_SANITIZED");
    const hidden = prepareTemplateContentForStorage(base({ editorType: "custom_html", designJson: null, textBody: "Hi", htmlBody: '<p>Hi</p><script>"{{system.unsubscribe_url}}"</script> {{system.postal_address}}' }));
    expect(hidden.ok).toBe(false);
    if (!hidden.ok) expect(hidden.issues).toContainEqual(expect.objectContaining({ code: "COMPLIANCE_PLACEHOLDER_REQUIRED", key: "system.unsubscribe_url" }));
    expect(templateHtmlForDelivery({ editorType: "custom_html", htmlBody: '<p onclick="x()">Hi</p>' })).toContain("<p>Hi</p>");
  });

  it("plain text needs no HTML; rich text renders with the footer for marketing", () => {
    const plain = prepareTemplateContentForStorage(base({ editorType: "plain", designJson: null, textBody: "Hello" }));
    expect(plain.ok && plain.content.sanitizerVersion).toBeNull();
    const rich = prepareTemplateContentForStorage(base({ editorType: "rich_text", designJson: { schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }] } } }));
    if (!rich.ok) throw new Error("rich");
    expect(rich.content.htmlBody).toContain("{{system.unsubscribe_url}}");
    expect(templateHtmlForDelivery({ editorType: "plain", htmlBody: null })).toBeNull();
    expect(templateHtmlForDelivery({ editorType: "blocks", htmlBody: null })).toBeNull();
  });

  it("send: link policy, then variables; subject and text filled with their own escaping", () => {
    const stored = renderBlockDocument(doc([
      { type: "button", id: "b", label: "Hi {{first_name}}", href: "https://example.com/go?c={{code}}" },
      { type: "footer", id: "f" },
    ]));
    const sent = prepareEmailForDelivery({
      templateHtml: stored.html, textBody: stored.text, subject: "Hello {{first_name}}", purpose: "MARKETING", utm: { utm_source: "news" },
      variables, values: { first_name: { state: "value", value: "Asha\nBcc: evil@example.com" }, code: { state: "value", value: "Z 1" } }, mode: "send",
      system: { "system.unsubscribe_url": "https://app.example/u/1", "system.preference_url": "https://app.example/p/1", "system.postal_address": "1 Road" },
    });
    expect(sent.subject).toBe("Hello Asha Bcc: evil@example.com"); // the value is folded to one line (header context)
    expect(sent.html).toContain('href="https://example.com/go?c=Z%201&amp;utm_source=news"');
    expect(sent.html).toContain('<a ses:no-track href="https://app.example/u/1"');
    expect(sent.html).toContain("Hi Asha Bcc: evil@example.com</a>");
    expect(sent.text).toContain("Unsubscribe: https://app.example/u/1");
    expect(sent.linkPlan.trackedLinkCount).toBe(1);
    expect(sent.htmlHash).toMatch(/^[0-9a-f]{64}$/);
    const transactional = prepareEmailForDelivery({ templateHtml: stored.html, textBody: stored.text, subject: null, purpose: "TRANSACTIONAL", utm: { utm_source: "news" }, variables, values: { code: { state: "value", value: "1" } }, mode: "send", system: { "system.unsubscribe_url": "https://a.example/u", "system.preference_url": "https://a.example/p", "system.postal_address": "x" } });
    expect(transactional.html).not.toContain("utm_source");
    expect(transactional.linkPlan.trackedLinkCount).toBe(0);
  });

  it("preview: sandboxed document, link plan and checks", () => {
    const design = doc([{ type: "button", id: "b", label: "Go", href: "https://example.com/go" }, { type: "footer", id: "f" }]);
    const preview = buildTemplatePreview({ templateHtml: renderBlockDocument(design).html, purpose: "MARKETING", variables, values: { first_name: { state: "hidden" } }, doc: design });
    expect(preview.html).toContain("Content-Security-Policy");
    expect(preview.html).not.toMatch(/\shref=/);
    expect(preview.linkPlan.links.map((link) => link.decision)).toEqual(["TRACKED", "SYSTEM_LINK", "SYSTEM_LINK"]);
    expect(preview.checks.issues).toEqual([]);
  });
});
