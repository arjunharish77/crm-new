import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Links in rows and long lists load nothing until the pointer rests on them or the keyboard reaches them
// (January 2027 audit, FE-05): a list of fifty leads used to ask for fifty pages.
const link = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock("next/link", async () => {
  const react = await import("react");
  return { default: ({ prefetch, ...rest }: Record<string, unknown>) => { link.props.push({ prefetch, ...rest }); return react.createElement("a", rest); } };
});

import { HoverLink } from "@/components/common/hover-link";

const files = (readdirSync("src", { recursive: true }) as string[]).filter((file) => file.endsWith(".tsx")).map((file) => join("src", file));

// The main menu: a dozen links that people really open, ready beforehand.
const READY_BEFOREHAND = ["src/components/layout/NavigationDrawer.tsx"];

describe("HoverLink", () => {
  it("is a plain link with everything it was given, and loads nothing by itself", () => {
    const html = renderToStaticMarkup(createElement(HoverLink, { href: "/dashboard/leads/1", className: "row", title: "Asha", "aria-label": "Open Asha", target: "_blank" }, "Asha"));
    expect(html).toBe('<a href="/dashboard/leads/1" class="row" title="Asha" aria-label="Open Asha" target="_blank">Asha</a>');
    expect(link.props.at(-1)?.prefetch).toBe(false);
  });
});

describe("rows and long lists", () => {
  it("use HoverLink, not next/link", () => {
    const wrong = files.filter((file) => {
      if (READY_BEFOREHAND.includes(file)) return false;
      const source = readFileSync(file, "utf8");
      if (!/from ["']next\/link["']/.test(source)) return false;
      return /(^|\/)columns\.tsx$/.test(file) || /\bColumnDef\b|<DataTable\b|components\/ui\/table["']/.test(source)
        || /=> ?\(?\s*(<(li|tr|TableRow)\b[^>]*>\s*)?<Link\b/.test(source);
    });
    expect(wrong).toEqual([]);
  });

  it("the settings home, the settings menu and the platform menu too", () => {
    for (const file of ["src/app/dashboard/settings/page.tsx", "src/app/dashboard/settings/components/sidebar-nav.tsx", "src/app/platform-admin/layout.tsx", "src/app/help/page.tsx"]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("<HoverLink");
      expect(source, file).not.toContain("next/link");
    }
  });
});
