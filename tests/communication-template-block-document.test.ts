import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BLOCK_SCHEMA_VERSION,
  blockDocumentSegments,
  blockDocumentToText,
  parseBlockDocument,
  parseRichTextDocument,
  richTextDocumentToText,
  type BlockDocument,
} from "@/lib/communication-templates/block-document";

// P3 WP-3B: the block document schema WP-3C renders (validation only here).

const footer = { type: "footer", id: "f1" };
function doc(blocks: unknown[], extra: Record<string, unknown> = {}) {
  return { schemaVersion: BLOCK_SCHEMA_VERSION, type: "email", blocks, ...extra };
}
const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const textBlock = (id: string, text = "Hello") => ({ type: "text", id, content: { type: "doc", content: [para(text)] } });
function messages(value: unknown) {
  const result = parseBlockDocument(value);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
}

describe("block document", () => {
  it("accepts every block type and fills safe defaults", () => {
    const result = parseBlockDocument(
      doc([
        { type: "heading", id: "h", level: 2, content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "first_name" } }] },
        textBlock("t"),
        { type: "image", id: "i", src: "https://cdn.example.com/a.png", alt: "Campus" },
        { type: "button", id: "b", label: "Apply", href: "https://example.com/apply?ref={{first_name}}" },
        { type: "columns", id: "c", columns: [{ blocks: [textBlock("c1")] }, { blocks: [{ type: "image", id: "c2", src: "https://cdn.example.com/b.png", alt: "", decorative: true }] }] },
        { type: "divider", id: "d" },
        { type: "spacer", id: "s", height: 24 },
        { type: "social", id: "so", links: [{ network: "linkedin", url: "https://linkedin.com/company/x" }] },
        { type: "custom_html", id: "x", html: "<b>raw</b>", sanitize: "required" },
        footer,
      ]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.settings).toMatchObject({ width: 600, fontFamily: "arial", lang: "en" });
    const button = result.value.blocks[3] as Extract<BlockDocument["blocks"][number], { type: "button" }>;
    expect(button).toMatchObject({ backgroundColor: "#1a73e8", align: "center", fullWidth: false });
    const foot = result.value.blocks.at(-1) as Extract<BlockDocument["blocks"][number], { type: "footer" }>;
    expect(foot).toMatchObject({ showAddress: true, showPreferences: true, unsubscribeLabel: "Unsubscribe" });
  });

  it("refuses unknown blocks, unknown properties and a wrong schema version", () => {
    expect(messages(doc([{ type: "video", id: "v", src: "https://x.test/v.mp4" }])).length).toBeGreaterThan(0);
    expect(messages(doc([{ ...textBlock("t"), style: "position:fixed" }])).length).toBeGreaterThan(0);
    expect(messages({ ...doc([textBlock("t")]), schemaVersion: 2 }).length).toBeGreaterThan(0);
    expect(messages({ ...doc([textBlock("t")]), html: "<p>x</p>" }).length).toBeGreaterThan(0);
    expect(messages(doc([])).length).toBeGreaterThan(0);
  });

  it("footer: at most once, last; showAddress can't be turned off", () => {
    expect(messages(doc([footer, textBlock("t")]))).toContain("FOOTER_MUST_BE_LAST");
    expect(messages(doc([textBlock("t"), footer, { ...footer, id: "f2" }]))).toContain("FOOTER_AT_MOST_ONCE");
    expect(messages(doc([{ ...footer, showAddress: false }])).length).toBeGreaterThan(0);
    expect(messages(doc([{ type: "columns", id: "c", columns: [{ blocks: [footer] }, { blocks: [] }] }])).length).toBeGreaterThan(0);
  });

  it("images: https only, alt text required unless decorative (P3-Q6)", () => {
    expect(messages(doc([{ type: "image", id: "i", src: "http://x.test/a.png", alt: "a" }]))).toContain("IMAGE_URL_HTTPS_ONLY");
    expect(messages(doc([{ type: "image", id: "i", src: "data:image/png;base64,AA", alt: "a" }]))).toContain("IMAGE_URL_HTTPS_ONLY");
    expect(messages(doc([{ type: "image", id: "i", src: "https://x.test/a.png", alt: " " }]))).toContain("IMAGE_ALT_REQUIRED");
  });

  it("links: no javascript:/data: URLs, no variables in scheme/host/path, colours validated", () => {
    expect(messages(doc([{ type: "button", id: "b", label: "x", href: "javascript:alert(1)" }]))).toContain("TEMPLATE_URL_SCHEME");
    expect(messages(doc([{ type: "button", id: "b", label: "x", href: "https://{{first_name}}.evil.test" }]))).toContain("TEMPLATE_VARIABLE_URL_POSITION");
    expect(messages(doc([{ type: "button", id: "b", label: "x", href: "https://x.test", backgroundColor: "red;background:url(x)" }])).length).toBeGreaterThan(0);
    const rich = { type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:x" } }] }] }] } };
    expect(messages(doc([rich]))).toContain("TEMPLATE_URL_SCHEME");
    expect(messages(doc([{ type: "social", id: "s", links: [{ network: "x", url: "http://x.com/a" }] }]))).toContain("SOCIAL_URL_HTTPS_ONLY");
  });

  it("refuses duplicate block ids (also inside columns), bad column widths, control characters and oversize documents", () => {
    expect(messages(doc([textBlock("a"), textBlock("a")]))).toContain("BLOCK_ID_DUPLICATE");
    expect(messages(doc([textBlock("a"), { type: "columns", id: "c", columns: [{ blocks: [textBlock("a")] }, { blocks: [] }] }]))).toContain("BLOCK_ID_DUPLICATE");
    expect(messages(doc([{ type: "columns", id: "c", columns: [{ widthPercent: 60, blocks: [] }, { widthPercent: 30, blocks: [] }] }]))).toContain("COLUMN_WIDTHS_MUST_TOTAL_100");
    expect(messages(doc([{ type: "button", id: "b", label: "a\nb", href: "https://x.test" }])).length).toBeGreaterThan(0);
    expect(messages(doc([textBlock("t", "x".repeat(5001))])).length).toBeGreaterThan(0);
    const huge = doc(Array.from({ length: 100 }, (_, i) => ({ type: "custom_html", id: `x${i}`, html: "y".repeat(20_000), sanitize: "required" })));
    expect(messages(huge)).toContain("DESIGN_TOO_LARGE");
    expect(messages(doc([{ type: "custom_html", id: "x", html: "<b>", sanitize: "optional" }])).length).toBeGreaterThan(0);
  });

  it("rich text: allowed nodes and marks only, each mark once", () => {
    const ok = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "T" }] }, para("p"), { type: "bulletList", content: [{ type: "listItem", content: [para("one")] }] }] } });
    expect(ok.ok).toBe(true);
    const twice = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "bold" }, { type: "bold" }] }] }] } });
    expect(twice.ok).toBe(false);
    const script = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "codeBlock", content: [] }] } });
    expect(script.ok).toBe(false);
    const color = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "textStyle", attrs: { color: "red" } }] }] }] } });
    expect(color.ok).toBe(false);
  });

  it("segments and text form: tokens kept, placeholders only from the footer", () => {
    const parsed = parseBlockDocument(doc([textBlock("t", "Hi"), { type: "button", id: "b", label: "Go", href: "https://x.test/?a={{first_name}}" }, footer]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const segments = blockDocumentSegments(parsed.value);
    expect(segments.filter((s) => s.allowSystem).map((s) => s.location)).toEqual(["blocks.2.content"]);
    expect(segments.find((s) => s.kind === "link")?.value).toBe("https://x.test/?a={{first_name}}");
    expect(blockDocumentToText(parsed.value)).toBe("Hi\n\nGo: https://x.test/?a={{first_name}}\n\nUnsubscribe: {{system.unsubscribe_url}}\nEmail preferences: {{system.preference_url}}\n{{system.postal_address}}\n");
    const rich = parseRichTextDocument({ schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [para("a"), { type: "orderedList", content: [{ type: "listItem", content: [para("x")] }, { type: "listItem", content: [para("y")] }] }] } });
    expect(rich.ok && richTextDocumentToText(rich.value)).toBe("a\n\n1. x\n2. y\n");
  });

  it("the starter templates seeded by migration 0187 are valid documents whose text part matches", () => {
    const sql = readFileSync(join(__dirname, "../migrations/0187_communication_template_catalogue.sql"), "utf8");
    const seeds = [...sql.matchAll(/\$json\$(\{[\s\S]*?\})\$json\$::jsonb,\s*1,\s*E'((?:[^']|'')*)'/g)];
    expect(seeds.length).toBe(2);
    for (const [, json, text] of seeds) {
      const parsed = parseBlockDocument(JSON.parse(json));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(blockDocumentToText(parsed.value)).toBe(text.replace(/\\n/g, "\n"));
    }
  });
});
