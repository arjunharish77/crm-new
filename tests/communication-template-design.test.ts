import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DndContext } from "@dnd-kit/core";
import { describe, expect, it, vi } from "vitest";
import { parseBlockDocument, type Block } from "@/lib/communication-templates/block-document";
import { emptyDocument, insertBlockBefore, joinFooter, moveBlockToEnd, newBlock, splitFooter } from "@/components/communications/templates/builder/block-model";
import { DesignCanvas } from "@/components/communications/templates/builder/design-canvas";
import { STARTER_DESIGNS } from "@/components/communications/templates/builder/starter-designs";

// The email builder's design view (owner, 23 Dec 2026): ready-made designs, dropping a block where
// it should go, and the email drawn from its blocks so a block can be clicked.
const ids = () => { let n = 0; return () => `t${++n}`; };
const types = (blocks: readonly Block[]) => blocks.map((block) => block.type).join(",");

describe("ready-made designs", () => {
  it("every design is ordinary, valid blocks once its buttons have a link", () => {
    expect(STARTER_DESIGNS.length).toBeGreaterThanOrEqual(5);
    expect(new Set(STARTER_DESIGNS.map((design) => design.id)).size).toBe(STARTER_DESIGNS.length);
    for (const design of STARTER_DESIGNS) {
      const next = ids();
      const empty = emptyDocument("MARKETING", next);
      const blocks = design.blocks("lead_name", next).map((block) => (block.type === "button" ? { ...block, href: "https://example.edu/apply" } : block));
      const parsed = parseBlockDocument(joinFooter(empty, blocks, splitFooter(empty).footer));
      expect(parsed.ok ? [] : parsed.issues, design.name).toEqual([]);
      expect(blocks.length, design.name).toBeGreaterThanOrEqual(3);
    }
  });
  it("greets the lead by name when the builder has that field, and plainly when it doesn't", () => {
    const first = (nameKey: string | null) => JSON.stringify(STARTER_DESIGNS[0].blocks(nameKey, ids()));
    expect(first("lead_name")).toContain('{"type":"variable","attrs":{"key":"lead_name"}}');
    expect(first(null)).not.toContain('"variable"');
    expect(first(null)).toContain("Hi,");
  });
});

describe("dropping a block onto the design", () => {
  const doc = () => { const empty = emptyDocument("MARKETING", ids()); return joinFooter(empty, [newBlock("heading", () => "h"), newBlock("text", () => "t")], splitFooter(empty).footer); };
  it("goes above the block it is dropped on, or last above the footer", () => {
    expect(types(insertBlockBefore(doc(), newBlock("button", () => "b"), "t").blocks)).toBe("heading,button,text,footer");
    expect(types(insertBlockBefore(doc(), newBlock("button", () => "b"), "h").blocks)).toBe("button,heading,text,footer");
    expect(types(insertBlockBefore(doc(), newBlock("button", () => "b"), null).blocks)).toBe("heading,text,button,footer");
    expect(types(insertBlockBefore(doc(), newBlock("button", () => "b"), "gone").blocks)).toBe("heading,text,button,footer");
  });
  it("a block dragged past the last one moves to the end", () => {
    expect(types(moveBlockToEnd(doc(), "h").blocks)).toBe("text,heading,footer");
    expect(moveBlockToEnd(doc(), "missing")).toEqual(doc());
  });
});

describe("the design view", () => {
  const render = (blocks: Block[], selectedId: string | null = null) => {
    const empty = emptyDocument("MARKETING", ids());
    const doc = joinFooter(empty, blocks, splitFooter(empty).footer);
    return renderToStaticMarkup(createElement(DndContext, null, createElement(DesignCanvas, { doc, selectedId, onSelect: vi.fn(), variableLabel: (key: string) => (key === "lead_name" ? "Lead name" : key), onStarter: vi.fn() })));
  };
  it("draws each block as something to click, with fields by their names", () => {
    const html = render(STARTER_DESIGNS[0].blocks("lead_name", ids()), "t1");
    expect(html).toContain("Thanks for your enquiry");
    expect(html).toContain("Lead name");
    // On screen a field shows by its name; only the spoken summary keeps the {{key}} form.
    expect(html.replace(/aria-label="[^"]*"/g, "")).not.toContain("{{");
    expect(html).toContain("Book a counselling call");
    expect(html).toMatch(/data-design-block="t1"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*data-design-block="t1"/);
    expect(html).toContain("Press Enter to edit it.");
    expect(html).toContain("Unsubscribe");
  });
  it("shows pictures and custom HTML as placeholders, never the HTML itself", () => {
    const html = render([{ ...newBlock("image", () => "i"), src: "https://example.edu/a.png", alt: "Campus" } as Block, { ...newBlock("custom_html", () => "c"), html: "<script>alert(1)</script><b>raw</b>" } as Block]);
    expect(html).toContain("Campus");
    expect(html).toContain("Pictures show in Preview.");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("alert(1)");
    expect(html).not.toContain("<b>raw</b>");
  });
  it("offers the ready-made designs while the email is empty", () => {
    const html = render([]);
    expect(html).toContain("Start from a design, or drag a block here");
    for (const design of STARTER_DESIGNS) expect(html).toContain(design.name);
  });
});
