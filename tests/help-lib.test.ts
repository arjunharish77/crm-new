import { describe, expect, it } from "vitest";
import { allInline, blockText, parseArticle } from "@/lib/help/parse";
import { helpForScreen, searchHelp, type HelpSearchEntry } from "@/lib/help/search";

const page = (body: string, details = "") => parseArticle(`---\ntitle: Add a lead\nsummary: Put one person in.\nfor: Everyone\norder: 10\n${details}---\n${body}`, "sales", "add-lead");

describe("the format of a help page", () => {
  it("reads steps with a picture under them as one list", () => {
    const { blocks } = page("Hello.\n\n1. Open **Leads**.\n2. Press **Create lead**.\n   ![The window](new-lead)\n3. Save.\n\n> Tip: be quick.");
    expect(blocks.map((block) => block.kind)).toEqual(["paragraph", "list", "callout"]);
    const list = blocks[1]!;
    expect(list.kind === "list" && list.ordered && list.items.length).toBe(3);
    expect(list.kind === "list" && list.items[1]!.map((block) => block.kind)).toEqual(["paragraph", "image"]);
  });

  it("reads tables, links and code", () => {
    const { blocks } = page("| A | B |\n|---|---|\n| `x` | [Leads](sales/leads) |");
    expect(blocks[0]!.kind).toBe("table");
    expect(allInline(blocks).filter((part) => part.kind === "link")).toEqual([{ kind: "link", text: "Leads", to: "sales/leads" }]);
    expect(blockText(blocks)).toContain("Leads");
  });

  it("keeps an example exactly as it is written, and doesn't read it as text", () => {
    const { blocks } = page("Send this:\n```\n{ \"a\": **1** }\n\n# not a heading\n```\nDone.");
    expect(blocks.map((block) => block.kind)).toEqual(["paragraph", "code", "paragraph"]);
    expect(blocks[1]).toEqual({ kind: "code", text: '{ "a": **1** }\n\n# not a heading' });
    expect(() => page("```\nno end")).toThrow("three backticks");
    expect(() => page("```json\n{}\n```")).toThrow("three backticks");
  });

  it("refuses what it doesn't know, so nothing is shown half-drawn", () => {
    expect(() => page("<b>no</b>")).toThrow();
    expect(() => page("# Too big")).toThrow();
    expect(() => page("> just a quote")).toThrow();
    expect(() => page("![bad](Not An Id)")).toThrow();
    expect(() => page("Hello.", "colour: red\n")).toThrow("Unknown detail");
    expect(() => parseArticle("no details", "sales", "x")).toThrow();
  });

  it("gives two equal headings different addresses", () => {
    const ids = page("## Common questions\n\nA.\n\n## Common questions\n\nB.").blocks.flatMap((block) => block.kind === "heading" ? [block.id] : []);
    expect(ids).toEqual(["common-questions", "common-questions-2"]);
  });
});

const entry = (path: string, title: string, more: Partial<HelpSearchEntry> = {}): HelpSearchEntry => ({ path, title, section: "Sales", summary: "", keywords: [], screens: [], headings: [], text: "", ...more });

describe("help search", () => {
  const entries = [
    entry("sales/add-lead", "Add a lead", { keywords: ["new lead", "enquiry"], screens: ["/dashboard/leads"] }),
    entry("sales/lead-page", "The lead page", { screens: ["/dashboard/leads/[id]"] }),
    entry("sales/import-leads", "Import leads from a file", { text: "Use a CSV file from Excel." }),
    entry("start/sign-in", "Sign in to the CRM", { keywords: ["password"] }),
  ];
  const first = (query: string) => searchHelp(entries, query)[0]?.path;

  it("puts the page with the words in its title first", () => expect(first("add lead")).toBe("sales/add-lead"));
  it("finds a page by another word for it", () => expect(first("password")).toBe("start/sign-in"));
  it("finds words in the text", () => expect(first("excel")).toBe("sales/import-leads"));
  it("forgives one wrong letter", () => expect(first("pasword")).toBe("start/sign-in"));
  it("counts one and many as the same word, and a page with every word in its title first", () => {
    const pages = [entry("a", "Chat on WhatsApp", { keywords: ["whatsapp message", "template"] }), entry("b", "Write and set up WhatsApp templates")];
    expect(searchHelp(pages, "whatsap template").map((hit) => hit.path)).toEqual(["b", "a"]);
  });
  it("shows pages with all words but one only when none has them all", () => {
    expect(first("import leads automatically")).toBe("sales/import-leads");
    expect(searchHelp(entries, "import leads").map((hit) => hit.path)).toEqual(["sales/import-leads"]);
    expect(searchHelp(entries, "zzzzqqq xxxyyy")).toEqual([]);
  });
  it("finds nothing for nonsense, and nothing for an empty box", () => {
    expect(searchHelp(entries, "zzzzqqq")).toEqual([]);
    expect(searchHelp(entries, "  ")).toEqual([]);
  });
  it("offers the pages about the screen a person came from, and not those of another screen", () => {
    expect(helpForScreen(entries, "/dashboard/leads").map((item) => item.path)).toEqual(["sales/add-lead"]);
    expect(helpForScreen(entries, "/dashboard/leads/3f0c2f8e-1111-4222-8333-444455556666").map((item) => item.path)).toEqual(["sales/lead-page"]);
  });
});
