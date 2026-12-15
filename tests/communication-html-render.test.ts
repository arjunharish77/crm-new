import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { blockDocumentToText, parseBlockDocument, parseRichTextDocument, type BlockDocument } from "@/lib/communication-templates/block-document";
import { RENDERER_VERSION, blockDocumentText, renderBlockDocument, renderCustomHtmlDocument, renderRichTextDocument } from "@/lib/communication-html/render";
import { SANITIZER_VERSION, sanitizeEmailHtml } from "@/lib/communication-html/sanitizer";
import { findHtmlTokenProblems } from "@/lib/communication-html/html-variables";
import { scanHtml } from "@/lib/communication-html/html-scan";

// P3 WP-3C: the server renderer. Snapshot per block type and for a full document, determinism
// (same document -> same bytes and hash), escaping of every author string, tokens kept in place for
// the send-time variable pass, the compliance footer slot, and the plain-text part.

function doc(blocks: unknown[], settings?: Record<string, unknown>): BlockDocument {
  const parsed = parseBlockDocument({ schemaVersion: 1, type: "email", ...(settings ? { settings } : {}), blocks });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

/** The rows between the container table tags: one block's HTML. */
function rows(html: string) {
  const start = html.indexOf('class="comm-container"');
  const open = html.indexOf(">", start) + 1;
  return html.slice(open, html.indexOf("\n</table>\n</td></tr>", open)).trim();
}

const para = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const footer = { type: "footer", id: "f" };

const BLOCKS: Record<string, unknown> = {
  heading: { type: "heading", id: "h", level: 2, content: [{ type: "text", text: "Big " }, { type: "text", text: "news", marks: [{ type: "italic" }] }], align: "center" },
  text: {
    type: "text",
    id: "t",
    content: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "variable", attrs: { key: "first_name" } }, { type: "hardBreak" }, { type: "text", text: "bold", marks: [{ type: "bold" }, { type: "underline" }] }] },
        { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Sub" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }, { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "two", marks: [{ type: "strike" }] }] }] }] },
        { type: "orderedList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Visit ", marks: [{ type: "link", attrs: { href: "https://example.com/a?u={{first_name}}" } }] }, { type: "text", text: "us", marks: [{ type: "link", attrs: { href: "https://example.com/a?u={{first_name}}" } }, { type: "bold" }] }] }] }] },
        { type: "paragraph" },
      ],
    },
  },
  image: { type: "image", id: "i", src: "https://cdn.example/hero.png", alt: "Hero for {{first_name}}", width: 300, href: "https://example.com/", noTrack: true, align: "right" },
  decorativeImage: { type: "image", id: "i2", src: "https://cdn.example/line.png", alt: "", decorative: true },
  button: { type: "button", id: "b", label: "Buy now", href: "https://example.com/buy", backgroundColor: "#0b8043", textColor: "#ffffff", fullWidth: true, align: "left" },
  divider: { type: "divider", id: "d", color: "#cccccc", thickness: 2, paddingY: 8 },
  spacer: { type: "spacer", id: "s", height: 32 },
  social: { type: "social", id: "so", links: [{ network: "linkedin", url: "https://linkedin.com/company/x" }, { network: "x", url: "https://x.com/x" }] },
  custom_html: { type: "custom_html", id: "c", html: `<p style="color:#333333">Custom <b>HTML</b><script>alert(1)</script></p>`, sanitize: "required" },
  columns: {
    type: "columns",
    id: "cols",
    columns: [
      { widthPercent: 40, blocks: [{ type: "image", id: "ci", src: "https://cdn.example/a.png", alt: "A" }] },
      { widthPercent: 60, blocks: [{ type: "text", id: "ct", content: para("Right column") }] },
    ],
  },
  footer: { type: "footer", id: "f", content: [{ type: "text", text: "Sent by " }, { type: "variable", attrs: { key: "tenant" } }, { type: "text", text: " to {{system.postal_address}}" }], showPreferences: true, align: "center" },
};

describe("renderer snapshots", () => {
  it.each(Object.keys(BLOCKS))("block: %s", (name) => {
    const block = BLOCKS[name] as { type: string };
    const rendered = renderBlockDocument(doc(block.type === "footer" ? [block] : [block]));
    expect(rows(rendered.html)).toMatchSnapshot();
  });

  it("full document (every block type, custom settings)", () => {
    const all = Object.entries(BLOCKS).filter(([name]) => name !== "footer").map(([, block]) => block);
    const rendered = renderBlockDocument(doc([...all, BLOCKS.footer], { fontFamily: "georgia", backgroundColor: "#eeeeee", contentBackgroundColor: "#fafafa", textColor: "#111111", linkColor: "#0b57d0", preheader: "Read {{this}} first", lang: "en-IN" }));
    expect(rendered.html).toMatchSnapshot();
    expect(rendered.text).toMatchSnapshot();
    expect(rendered.htmlHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rendered.rendererVersion).toBe(RENDERER_VERSION);
    expect(rendered.sanitizerVersion).toBe(SANITIZER_VERSION);
  });

  it("rich-text template, with the compliance footer for marketing only", () => {
    const parsed = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: para("Hi there") });
    if (!parsed.ok) throw new Error("bad");
    const marketing = renderRichTextDocument(parsed.value, { purpose: "MARKETING" });
    const transactional = renderRichTextDocument(parsed.value, { purpose: "TRANSACTIONAL", lang: "hi" });
    expect(marketing.html).toMatchSnapshot();
    expect(marketing.html).toContain('href="{{system.unsubscribe_url}}"');
    expect(marketing.text).toBe("Hi there\n\nUnsubscribe: {{system.unsubscribe_url}}\nEmail preferences: {{system.preference_url}}\n{{system.postal_address}}\n");
    expect(transactional.html).not.toContain("system.unsubscribe_url");
    expect(transactional.html).toContain('<html lang="hi"');
    expect(transactional.text).toBe("Hi there\n");
  });

  it("custom-HTML template: sanitized again at render, in the shell without the container", () => {
    const rendered = renderCustomHtmlDocument(`<div onclick="x()"><p>Hello {{first_name}}</p><a href="{{system.unsubscribe_url}}">Unsub</a><iframe src="https://x"></iframe></div>`, { text: "Hello {{first_name}}" });
    expect(rendered.html).toMatchSnapshot();
    expect(rendered.html).not.toContain("onclick");
    expect(rendered.html).not.toContain("iframe");
    expect(rendered.html).not.toContain('class="comm-container"');
    expect(rendered.text).toBe("Hello {{first_name}}");
    expect(rendered.sanitized).toEqual([{ location: "html", removedTags: ["iframe"] }]);
    expect(renderCustomHtmlDocument("<p>A <b>b</b></p>", {}).text).toBe("A b\n");
  });
});

describe("renderer guarantees", () => {
  const full = () => doc([...Object.entries(BLOCKS).filter(([name]) => name !== "footer").map(([, block]) => block), BLOCKS.footer]);

  it("is deterministic: same document, same bytes and hash", () => {
    const a = renderBlockDocument(full());
    const b = renderBlockDocument(JSON.parse(JSON.stringify(full())));
    expect(a.html).toBe(b.html);
    expect(a.htmlHash).toBe(b.htmlHash);
    expect(a.text).toBe(b.text);
  });

  it("is email-safe: tables with role=presentation, inline styles, 600 px, no script or external CSS", () => {
    const { html } = renderBlockDocument(full());
    expect(html).toMatch(/^<!DOCTYPE html>\n<html lang="en" dir="ltr">/);
    expect(html).toContain('width="600"');
    expect(html).toContain("max-width:600px");
    expect(html).toContain('<meta name="color-scheme" content="light only">');
    expect(html).not.toMatch(/<script|<link|@import|<iframe|<form|javascript:/i);
    expect(html.match(/<style>/g)?.length).toBe(1);
    for (const table of html.match(/<table[^>]*>/g) ?? []) expect(table).toContain('role="presentation"');
    // Every element that carries text has inline style (no class-based styling except the media-query hooks).
    for (const tag of html.match(/<(p|h[1-3]|li|ul|ol|td|a)\s[^>]*>/g) ?? []) expect(tag).toContain("style=");
    expect(() => scanHtml(html)).not.toThrow();
  });

  it("leaves tokens only where the variable pass can fill them", () => {
    const { html } = renderBlockDocument(full());
    expect(findHtmlTokenProblems(html)).toEqual([]);
    expect(html).toContain("Hello {{first_name}}");
    expect(html).toContain('alt="Hero for {{first_name}}"');
    expect(html).toContain('href="https://example.com/a?u={{first_name}}"');
    expect(html).toContain('<a ses:no-track href="{{system.unsubscribe_url}}"');
    expect(html).toContain('<a ses:no-track href="{{system.preference_url}}"');
    expect(html).toContain("{{system.postal_address}}");
  });

  it("merges a link split across marks into one anchor and marks noTrack links", () => {
    const { html } = renderBlockDocument(full());
    expect(html.match(/href="https:\/\/example\.com\/a\?u=\{\{first_name\}\}"/g)?.length).toBe(1);
    expect(html).toContain('<a ses:no-track href="https://example.com/"');
    expect(html).not.toContain('<a ses:no-track href="https://example.com/buy"');
  });

  it("escapes every author string; labels and preheader can never carry a token", () => {
    const evil = `<img src=x onerror=alert(1)>"'&`;
    const rendered = renderBlockDocument(doc([
      { type: "heading", id: "h", level: 1, content: [{ type: "text", text: evil }] },
      { type: "button", id: "b", label: evil.slice(0, 80), href: "https://example.com/" },
      { type: "image", id: "i", src: "https://cdn.example/a.png", alt: evil },
      { type: "footer", id: "f", unsubscribeLabel: "Stop {{system.unsubscribe_url}}", preferencesLabel: "Prefs }}" },
    ], { preheader: "Hi {{x}}" }));
    expect(rendered.html).not.toContain("<img src=x");
    expect(rendered.html).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    expect(rendered.html).toContain('alt="&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;"');
    expect(rendered.html).toContain("Stop {system.unsubscribe_url}");
    expect(rendered.html).toContain("Hi {x}");
    expect(findHtmlTokenProblems(rendered.html)).toEqual([]);
  });

  it("custom-HTML blocks are sanitized and reported", () => {
    const rendered = renderBlockDocument(doc([BLOCKS.custom_html]));
    expect(rendered.html).toContain("Custom <b>HTML</b>");
    expect(rendered.html).not.toContain("script");
    expect(rendered.sanitized).toEqual([{ location: "blocks.0:c", removedTags: ["script"] }]);
    expect(rendered.text).toContain("Custom HTML");
  });

  it("rich-text output goes through the sanitizer without losing anything", () => {
    const { html } = renderBlockDocument(doc([BLOCKS.text]));
    const fragment = html.slice(html.indexOf('<div style="text-align:left;">') + 30, html.lastIndexOf("</div></td></tr>"));
    const again = sanitizeEmailHtml(fragment);
    expect(again.removedTags).toEqual([]);
    expect(again.html).toBe(fragment);
  });

  it("columns stack on mobile and split the width", () => {
    const { html } = renderBlockDocument(doc([BLOCKS.columns]));
    expect(html).toContain('class="comm-stack" width="40%"');
    expect(html).toContain('class="comm-stack" width="60%"');
    const noStack = renderBlockDocument(doc([{ ...(BLOCKS.columns as object), stackOnMobile: false }])).html;
    expect(noStack).not.toContain('class="comm-stack"');
    const three = renderBlockDocument(doc([{ type: "columns", id: "c3", columns: [{ blocks: [] }, { blocks: [] }, { blocks: [] }] }])).html;
    expect(three).toContain('width="33%"');
    expect(three).toContain('width="34%"');
  });
});

describe("plain-text part", () => {
  it("matches WP-3B's text for the seeded starters (and keeps tokens)", () => {
    const sql = readFileSync(join(__dirname, "../migrations/0187_communication_template_catalogue.sql"), "utf8");
    const seeds = [...sql.matchAll(/\$json\$(\{"schemaVersion"[\s\S]*?\})\$json\$::jsonb,\s*1,\s*E'((?:[^']|'')*)'/g)];
    expect(seeds.length).toBe(2);
    for (const [, json, stored] of seeds) {
      const parsed = parseBlockDocument(JSON.parse(json));
      if (!parsed.ok) throw new Error("seed");
      const text = blockDocumentText(parsed.value);
      expect(text).toBe(blockDocumentToText(parsed.value));
      expect(text).toBe(stored.replace(/''/g, "'").replace(/\\n/g, "\n"));
      const rendered = renderBlockDocument(parsed.value);
      expect(rendered.checks.issues).toEqual([]);
      expect(rendered.html).toMatchSnapshot();
    }
  });

  it("writes link targets for text links and the text of custom HTML", () => {
    const text = blockDocumentText(doc([BLOCKS.text, BLOCKS.custom_html, BLOCKS.decorativeImage, BLOCKS.social]));
    expect(text).toContain("Visit us (https://example.com/a?u={{first_name}})");
    expect(text).toContain("Hello {{first_name}}\nbold");
    expect(text).toContain("- one\n- two");
    expect(text).toContain("1. Visit us");
    expect(text).toContain("Custom HTML");
    expect(text).not.toContain("line.png");
    expect(text).toContain("linkedin: https://linkedin.com/company/x");
  });
});
