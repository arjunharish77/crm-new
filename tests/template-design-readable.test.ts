import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Review 24 Dec 2026: in dark mode the empty design view said "Start from a design, or drag a block
// here" in near-white on the email's white sheet (the app's text colour on the email's own
// background), and the block list's descriptions were 11 px.
const read = (path: string) => readFileSync(path, "utf8");

describe("the design view of the email builder", () => {
  const canvas = read("src/components/communications/templates/builder/design-canvas.tsx");

  it("writes its empty state in the email's text colour, not the app's", () => {
    const start = canvas.indexOf("Start from a design, or drag a block here");
    const emptyState = canvas.slice(canvas.lastIndexOf("<div", canvas.lastIndexOf("<div", start) - 1) - 400, start + 200);
    expect(emptyState).toContain('<div className="space-y-3 px-6 py-4 font-sans">');
    expect(emptyState).not.toContain("text-foreground");
    expect(emptyState).not.toContain("text-muted-foreground");
    // The sheet sets the colour everything on it inherits.
    expect(canvas).toContain("color: doc.settings.textColor");
  });

  it("has no text under 12 px, nor has the block list beside it", () => {
    const blocks = read("src/components/communications/templates/builder/block-canvas.tsx");
    for (const source of [canvas, blocks]) expect(source).not.toMatch(/text-\[(9|10|11)px\]/);
    expect(blocks).toContain('<span className="block truncate text-xs text-muted-foreground">{entry.description}</span>');
  });
});
