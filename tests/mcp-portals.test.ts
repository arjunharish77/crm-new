import { describe, expect, it } from "vitest";
import { PORTAL_ICON_NAMES } from "@/components/portal-site/icon-names";
import { BLOCKS, BLOCK_TYPES, type PortalNode } from "@/lib/portals/blocks";
import { documentSchema, PAGE_KINDS, parseDocument, type PortalDocument } from "@/lib/portals/document";
import { findNode } from "@/lib/portals/edit";
import { FIELD_TYPES } from "@/lib/portals/forms";
import { cleanPortalHtml } from "@/lib/portals/html";
import { ADVICE, EDITS, HTML_BLOCK_TAGS, KIT_PARTS, kitPart, TEXT_BLOCK_TAGS, type EditDefinition, type KitPart } from "@/lib/portals/kit";
import { PORTAL_PACKS } from "@/lib/portals/packs";
import { portalProblems } from "@/lib/portals/problems";
import { starterDocument } from "@/lib/portals/starters";
import { hideForCaller } from "@/lib/server/mcp/hide";
import { readIds, showIds } from "@/lib/server/mcp/portals";
import { applyPortalEdits, droppedFromHtml, issueWords, nearest, outlineOf } from "@/lib/server/mcp/portals-edits";
import { MAX_ANSWER_CHARACTERS } from "@/lib/server/mcp/run-tool";
import { portalsModule } from "@/mcp/modules/portals";
import { MCP_PROMPTS, MCP_TOOLS } from "@/mcp/registry";
import { ToolError } from "@/mcp/types";

// The portal tools of the MCP server, without a database: the kit says what the format says, and a wrong change is
// refused in words that say what would be right. scripts/mcp-portals-smoke.ts builds a whole portal through them.

const caller = { kind: "PERSON", showContacts: false, tenantId: "t", user: { id: "u", tenantId: "t", permissionTemplates: [] } } as never;
const context = { packKey: "education", leadFields: new Set(["city"]), documentIds: new Set<string>() };
const start = () => starterDocument({ packKey: "education", name: "Example College" });
const run = (document: PortalDocument, ...edits: Array<Record<string, unknown>>) => applyPortalEdits(document, edits, context);
const refusal = (document: PortalDocument, ...edits: Array<Record<string, unknown>>): string => { try { run(document, ...edits); } catch (error) { expect(error).toBeInstanceOf(ToolError); return (error as Error).message; } throw new Error("it wasn't refused"); };
const hero = { id: "hero", type: "section", props: { anchor: "top" }, children: [{ id: "hero-title", type: "heading", props: { text: "Apply online", level: "1" } }, { id: "hero-text", type: "text", props: { html: "<p>Step by step.</p>" } }, { id: "hero-go", type: "button", props: { text: "Start", link: { to: "start" } } }] };
const withAbout = () => run(start(), { do: "add_page", page: { id: "about", title: "About us", sections: [hero] } }).document;
const node = (document: PortalDocument, id: string): PortalNode => findNode(document, id)!.node;

describe("the building kit", () => {
  const parts = Object.keys(KIT_PARTS) as KitPart[];
  it("has every block, question type, page kind and change", () => {
    const blocks = (["layout", "content", "crm", "signed_in", "site"] as const).flatMap((part) => (kitPart(part, "education").blocks as Array<{ type: string }>).map((block) => block.type));
    expect(blocks.sort()).toEqual([...BLOCK_TYPES].sort());
    for (const block of BLOCKS) { const entry = (["layout", "content", "crm", "signed_in", "site"] as const).flatMap((part) => kitPart(part, "education").blocks as Array<{ type: string; settings: string[] }>).find((known) => known.type === block.type)!; expect(entry.settings.map((line) => line.split(/[ :]/)[0]).sort()).toEqual(Object.keys(block.props.shape).sort()); }
    expect((kitPart("forms", "education").questionTypes as Array<{ type: string }>).map((entry) => entry.type)).toEqual(Object.keys(FIELD_TYPES));
    expect(kitPart("overview", "education").pageKinds).toEqual(PAGE_KINDS);
    expect((kitPart("edits", "education").edits as Array<{ do: string }>).map((entry) => entry.do)).toEqual(Object.keys(EDITS));
    expect((kitPart("links", "education").links as string[])).toHaveLength(10);
    expect(JSON.stringify(parts.map((part) => kitPart(part, "education")))).not.toMatch(/"anything"|: anything|undefined/);
  });
  it("leaves out what a kind of portal doesn't have", () => {
    expect(JSON.stringify(kitPart("crm", "request"))).not.toContain("programmeList");
    for (const pack of PORTAL_PACKS) for (const target of pack.mapTargets) expect(JSON.stringify(kitPart("forms", pack.key))).toContain(target.key);
  });
  it("comes through the last hiding step word for word, in answers that fit", () => {
    for (const part of parts) for (const kind of ["education", "request"]) {
      const answer = { part, kind, ...kitPart(part, kind) };
      expect(hideForCaller(caller, answer)).toEqual(answer);
      expect(JSON.stringify(answer).length).toBeLessThan(20_000);
    }
    expect(hideForCaller(caller, PORTAL_ICON_NAMES)).toEqual(PORTAL_ICON_NAMES);
  });
  it("names only tags that are kept", () => {
    for (const tag of TEXT_BLOCK_TAGS) expect(droppedFromHtml(`<${tag}>x</${tag}>`, "text")).toEqual([]);
    for (const tag of HTML_BLOCK_TAGS) if (!["tr", "td", "th", "tbody", "thead", "li", "dt", "dd"].includes(tag)) expect(cleanPortalHtml(tag === "img" ? `<img src="asset:abcdefgh" alt="x">` : `<${tag}>x</${tag}>`, "html")).toContain(`<${tag}`);
  });
  it("gives examples that work", () => {
    // Every example block is a block the format takes.
    for (const part of ["layout", "content", "crm", "signed_in", "site"] as const) for (const block of kitPart(part, "education").blocks as Array<{ type: string; example: Record<string, unknown>; onlyInside?: string[] }>) {
      if (block.type === "part") continue;
      const inside = block.onlyInside ? { type: block.onlyInside[0], props: {}, children: [block.example] } : block.example;
      // A tab without a title inside an example is made with its own start; here only the shape counts.
      expect(() => run(withAbout(), block.type === "section" ? { do: "add_blocks", pageId: "about", blocks: [inside] } : { do: "add_blocks", insideId: "hero", blocks: [inside] }), block.type).not.toThrow();
    }
    const form = kitPart("forms", "education").example as Record<string, unknown>;
    expect(run(start(), { do: "add_form", form }).document.forms.at(-1)!.steps[0].fields).toHaveLength(3);
  });
  it("has an example for every change, with the inputs it takes", () => {
    for (const [name, edit] of Object.entries(EDITS as Record<string, EditDefinition>)) { expect(edit.example, name).toBeTruthy(); expect(edit.input.safeParse(edit.example).success, name).toBe(true); }
    expect(ADVICE.length).toBeGreaterThan(10);
  });
});

describe("changes to a draft", () => {
  it("adds a page with blocks, ids and starting styles", () => {
    const document = withAbout(), page = document.pages.find((entry) => entry.id === "about")!;
    expect(page.path).toBe("about-us");
    expect(node(document, "hero").style?.base?.padding).toEqual({ top: 64, bottom: 64 });
    expect(parseDocument(document).ok).toBe(true);
    const more = run(document, { do: "add_blocks", insideId: "hero", at: 1, blocks: [{ type: "stats", props: { items: [{ value: "120", label: "seats" }] } }, { type: "accordion", children: [{ type: "panel", props: { title: "Fees?" }, children: [{ type: "text", props: { html: "<p>See the list.</p>" } }] }] }] }).document;
    expect(node(more, "hero").children!.map((child) => child.type)).toEqual(["heading", "stats", "accordion", "text", "button"]);
    expect((node(more, "hero").children![1].props.items as Array<{ id: string }>)[0].id).toMatch(/^n/);
    expect(outlineOf(page.sections)).toEqual(["hero section", "  hero-title heading \"Apply online\"", "  hero-text text \"Step by step.\"", "  hero-go button \"Start\""]);
  });
  it("names the block, the setting and what it takes", () => {
    const document = withAbout();
    expect(refusal(document, { do: "add_blocks", pageId: "about", blocks: [{ type: "hero", props: {} }] })).toMatch(/there is no block type "hero"\. .*The types: section, columns/);
    expect(refusal(document, { do: "add_blocks", insideId: "hero", blocks: [{ type: "headline" }] })).toContain("Did you mean \"heading\"?");
    expect(refusal(document, { do: "change_block", blockId: "hero-title", props: { level: "9" } })).toBe("Nothing was changed. Change 1 (change_block): heading \"hero-title\": setting \"level\" isn't right. It takes: \"1\" or \"2\" or \"3\" or \"4\" or \"5\" or \"6\".");
    expect(refusal(document, { do: "change_block", blockId: "hero-title", props: { colour: "red" } })).toContain("there is no setting \"colour\". It takes: text, level, looksLike.");
    expect(refusal(document, { do: "change_block", blockId: "hero-title", props: { fontSize: 30 } })).toContain("The look goes into style");
    expect(refusal(document, { do: "change_block", blockId: "hero", style: { base: { background: "blue" } } })).toMatch(/section "hero": style: value "base\.background" isn't right\. It takes: a colour of the theme/);
    expect(refusal(document, { do: "change_block", blockId: "hero", style: { base: { backgroundColor: "#fff" } } })).toContain("Use background.");
    expect(refusal(document, { do: "change_block", blockId: "hero-go", props: { link: { to: "page" } } })).toContain("\"link.pageId\" is missing");
    expect(refusal(document, { do: "add_blocks", insideId: "hero", blocks: [{ type: "heading", text: "x" }] })).toContain("Settings go into props.");
    expect(refusal(document, { do: "change_block", blockId: "nothing", props: {} })).toContain("There is no block \"nothing\"");
    expect(refusal(document, { do: "paint_it" })).toContain("there is no such change");
    expect(refusal(document, { do: "move_block", blockId: "hero" })).toContain("Say where with one of");
    expect(refusal(document, { do: "site", analytics: { ga: "G-ABCDEF" } })).toContain("set by a person, in the CRM");
  });
  it("refuses a block in the wrong place", () => {
    const document = withAbout();
    expect(refusal(document, { do: "add_blocks", insideId: "hero", blocks: [{ type: "section" }] })).toContain("a section can't go inside another block");
    expect(refusal(document, { do: "add_blocks", pageId: "about", blocks: [{ type: "panel", props: { title: "x" } }] })).toContain("only goes inside tabs, accordion, slider");
    expect(refusal(document, { do: "add_blocks", insideId: "hero", blocks: [{ type: "tabs", children: [{ type: "text", props: { html: "" } }] }] })).toContain("Put it inside a \"panel\"");
    expect(refusal(document, { do: "add_blocks", insideId: "hero-title", blocks: [{ type: "text", props: { html: "" } }] })).toContain("Nothing can go inside \"Heading\"");
    expect(refusal(document, { do: "move_block", blockId: "hero", insideId: "hero" })).toContain("inside itself");
  });
  it("does all of it or nothing", () => {
    const document = withAbout(), before = JSON.stringify(document);
    expect(refusal(document, { do: "change_block", blockId: "hero-title", props: { text: "New" } }, { do: "remove_block", blockId: "gone" }, { do: "remove_page", pageId: "about" })).toMatch(/Change 2 \(remove_block\).*weren't looked at yet/);
    expect(JSON.stringify(document)).toBe(before);
  });
  it("changes only what it is given, and null takes it away", () => {
    let { document } = run(withAbout(), { do: "change_block", blockId: "hero", style: { base: { background: "surface" }, phone: { padding: { top: 10 } } } });
    expect(node(document, "hero").style).toMatchObject({ base: { padding: { top: 64, bottom: 64 }, background: "surface" }, phone: { padding: { top: 10 } } });
    ({ document } = run(document, { do: "change_block", blockId: "hero", props: { anchor: null }, style: { base: { background: null } } }));
    expect(node(document, "hero").props).toEqual({});
    expect(node(document, "hero").style!.base).not.toHaveProperty("background");
  });
  it("keeps blocks that are named with keep, and ids stay", () => {
    const document = withAbout(), old = node(document, "hero-text");
    const next = run(document, { do: "replace_block", blockId: "hero", block: { type: "section", children: [{ type: "columns", children: [{ keep: "hero-text" }, { type: "box" }] }] } }).document;
    expect(node(next, "hero-text")).toBe(old);
    expect(findNode(next, "hero-title")).toBeNull();
    expect(refusal(document, { do: "replace_block", blockId: "hero", block: { type: "section", children: [{ keep: "hero-text" }, { keep: "hero-text" }] } })).toContain("kept twice");
  });
  it("leaves a hidden number or address as it was", () => {
    const { document } = run(withAbout(), { do: "add_blocks", insideId: "hero", blocks: [{ id: "call", type: "button", props: { text: "Call", link: { to: "phone", phone: "+91 80000 00000" } } }] }, { do: "menus", footer: [{ id: "mail", label: "Write to us", link: { to: "email", email: "hello@example.com" } }] });
    const seen = hideForCaller(caller, node(document, "call"));
    expect((seen.props.link as { phone: unknown }).phone).toBeNull();
    const next = run(document, { do: "change_block", blockId: "call", props: { text: "Call us", link: { to: "phone", phone: null } } }, { do: "menus", footer: [{ id: "mail", label: "Email", link: { to: "email", email: null } }] }).document;
    expect(node(next, "call").props).toMatchObject({ text: "Call us", link: { to: "phone", phone: "+91 80000 00000" } });
    expect(next.menus.footer[0].link).toEqual({ to: "email", email: "hello@example.com" });
    expect(refusal(document, { do: "add_blocks", insideId: "hero", blocks: [{ type: "button", props: { text: "x", link: { to: "phone", phone: null } } }] })).toContain("link.phone");
  });
  it("moves, copies and shares blocks", () => {
    let { document } = run(withAbout(), { do: "move_block", blockId: "hero-title", insideId: "hero", at: 2 });
    expect(node(document, "hero").children!.map((child) => child.id)).toEqual(["hero-text", "hero-go", "hero-title"]);
    ({ document } = run(document, { do: "copy_block", blockId: "hero-go" }, { do: "share_block", blockId: "hero", name: "Top band" }));
    expect(document.parts.at(-1)!.name).toBe("Top band");
    expect(document.pages.find((page) => page.id === "about")!.sections[0].type).toBe("part");
    expect(refusal(document, { do: "remove_block", blockId: "hero" })).toContain("Use remove_part");
  });
  it("says what was taken out of HTML and CSS", () => {
    const { notes } = run(withAbout(), { do: "add_blocks", insideId: "hero", blocks: [{ id: "own", type: "html", props: { html: "<div onclick=\"x()\">Hi</div><script>x()</script>" } }, { type: "icon", props: { name: "gradution-cap" } }] }, { do: "css", css: ".pn-hero{color:red;background:url(https://example.com/a.png)} @import 'x';" });
    expect(notes.join("\n")).toMatch(/taken out of the HTML: .*<script>/);
    expect(notes.join("\n")).toContain("onclick");
    expect(notes.join("\n")).toContain("Perhaps \"graduation-cap\"");
    expect(notes.join("\n")).toMatch(/CSS: Left out "background"/);
    expect(droppedFromHtml("<p>Plain <b>text</b></p>", "text")).toEqual([]);
  });
  it("builds and changes forms, and checks where answers go", () => {
    const form = { id: "callback", name: "Call me back", purpose: "ENQUIRY", steps: [{ id: "you", title: "You", fields: [{ key: "email", type: "email", label: "Email", mapTo: "lead.email" }, { key: "town", type: "select", label: "Town", options: ["Pune", "Nagpur"], mapTo: "lead.custom.city" }] }] };
    const { document } = run(start(), { do: "add_form", form }, { do: "add_question", formId: "callback", stepId: "you", at: 0, question: { key: "name", type: "text", label: "Name", mapTo: "lead.name" } }, { do: "change_question", formId: "callback", key: "email", set: { required: true } });
    expect(document.forms.at(-1)!.steps[0].fields.map((field) => [field.key, field.required])).toEqual([["name", false], ["email", true], ["town", false]]);
    expect(refusal(start(), { do: "add_form", form: { ...form, steps: [{ title: "You", fields: [{ key: "a", type: "dropdown", label: "A" }] }] } })).toContain("there is no question type \"dropdown\"");
    expect(refusal(start(), { do: "add_form", form: { ...form, steps: [{ title: "You", fields: [{ key: "a", type: "text", label: "A", mapTo: "lead.custom.budget" }] }] } })).toContain("can't go to \"lead.custom.budget\"");
    expect(refusal(start(), { do: "add_form", form: { ...form, steps: [{ title: "You", fields: [{ key: "a", type: "text", label: "A", mapTo: "lead.email" }] }] } })).toContain("only a question of type email");
    expect(refusal(document, { do: "add_question", formId: "callback", stepId: "you", question: { key: "email", type: "email", label: "Again" } })).toContain("use the key \"email\"");
    expect(refusal(document, { do: "remove_step", formId: "callback", stepId: "you" })).toContain("at least one step");
    expect(run(document, { do: "remove_question", formId: "callback", key: "town" }).document.forms.at(-1)!.steps[0].fields).toHaveLength(2);
  });
  it("translates known texts only, and says which became old", () => {
    const base = run(withAbout(), { do: "languages", others: ["hi"] }).document;
    expect(refusal(base, { do: "translations", language: "hi", texts: [{ key: "hero-titel.text", text: "x" }] })).toContain("There is no text with the key \"hero-titel.text\"");
    expect(refusal(base, { do: "translations", language: "ta", texts: [{ key: "hero-title.text", text: "x" }] })).toContain("isn't one of the portal's other languages");
    const done = run(base, { do: "translations", language: "hi", texts: [{ key: "hero-title.text", text: "ऑनलाइन आवेदन करें" }] }).document;
    expect(run(done, { do: "change_block", blockId: "hero-title", props: { text: "Apply now" } }).notes.join()).toContain("still the old one: hero-title.text");
    expect(run(done, { do: "languages", others: [] }).document.translations).toEqual({});
  });
  it("sets the theme in parts and from a ready look", () => {
    const { document } = run(start(), { do: "theme", look: "campus", set: { colors: { primary: "#7a1f3d" }, buttons: { radius: 24 } } });
    expect(document.theme.colors.primary).toBe("#7a1f3d");
    expect(document.theme.headingFont).toBe("serif");
    expect(document.theme.buttons).toMatchObject({ radius: 24, size: "medium" });
    expect(refusal(start(), { do: "theme", set: { headingFont: "Comic Sans", colors: { main: "#fff" } } })).toMatch(/2 things are wrong[\s\S]*Choose a font/);
  });
  it("puts what the whole document's check finds in words", () => {
    const document = run(withAbout(), { do: "add_page", page: { title: "Again", path: "/again/", sections: [{ ...hero }] } }).document;
    const checked = parseDocument(document);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.issues.map((issue) => issueWords(document, issue)).join("\n")).toMatch(/page "Again": Two blocks have the same id "hero"/);
  });
  it("can't be sent into a hole", () => {
    let deep: Record<string, unknown> = { type: "box" };
    for (let at = 0; at < 3000; at += 1) deep = { type: "box", children: [deep] };
    expect(refusal(withAbout(), { do: "add_blocks", insideId: "hero", blocks: [deep] })).toContain("nested more than");
    expect(refusal(withAbout(), { do: "change_block", blockId: "hero-title", props: JSON.parse("{\"__proto__\": {\"x\": 1}, \"constructor\": 1}") })).toContain("there is no setting");
    expect(({} as { x?: number }).x).toBeUndefined();
  });
  it("finds the broken link after the page went", () => {
    const { document } = run(withAbout(), { do: "add_blocks", insideId: "hero", blocks: [{ id: "gone", type: "button", props: { text: "Fees", link: { to: "page", pageId: "fees" } } }] });
    expect(portalProblems(documentSchema.parse(document)).filter((problem) => problem.nodeId === "gone").map((problem) => problem.code)).toEqual(["BROKEN_LINK"]);
  });
});

describe("ids and answers", () => {
  it("shows an id that looks like a number with letters, and reads it back", () => {
    const { document } = run(withAbout(), { do: "add_blocks", insideId: "hero", blocks: [{ id: "n7135346749", type: "heading", props: { text: "Odd id" } }] });
    const shown = showIds(document, { lines: outlineOf(document.pages.find((page) => page.id === "about")!.sections) });
    expect(hideForCaller(caller, shown)).toEqual(shown);
    expect(JSON.stringify(shown)).not.toContain("7135346749");
    expect(readIds(document, { blockId: "id_nhbdfdeghej" })).toEqual({ blockId: "n7135346749" });
  });
  it("finds the nearest name", () => { expect(nearest("Heading", BLOCK_TYPES)).toBe("heading"); expect(nearest("zzzzzz", BLOCK_TYPES)).toBeNull(); });
  it("fits a starter portal and its largest page in an answer", () => { expect(JSON.stringify(start()).length).toBeLessThan(MAX_ANSWER_CHARACTERS); });
});

describe("the tools", () => {
  it("are for people only, with the module and the part of the role", () => {
    const names = portalsModule.tools.map((tool) => tool.name);
    expect(MCP_TOOLS.filter((tool) => tool.name.includes("portal")).map((tool) => tool.name).sort()).toEqual([...names].sort());
    for (const tool of portalsModule.tools) {
      expect(tool.callers).toEqual(["PERSON"]);
      expect(tool.workspaceModules).toEqual(["PORTALS"]);
      expect(tool.permission).toMatchObject({ module: "portals", need: tool.level === "read" ? "read" : tool.name === "change_portal_texts" ? "full" : "write" });
      expect(["read", "everyday"]).toContain(tool.level);
    }
  });
  it("have no way to live, addresses, payments, testers or what people sent in", () => {
    expect(portalsModule.tools.map((tool) => tool.name).join(" ")).not.toMatch(/live|domain|address|pay|fee|refund|tester|delete|block|submission|account|person|gateway/);
  });
  it("have a prompt that names tools that exist", () => {
    const prompt = MCP_PROMPTS.find((entry) => entry.name === "build_a_portal")!, text = prompt.text({ about: "MBA admissions" });
    const names = new Set(MCP_TOOLS.map((tool) => tool.name));
    for (const name of prompt.tools) expect(names.has(name)).toBe(true);
    for (const name of text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) expect(names.has(name), name).toBe(true);
    for (const part of ["overview", "advice", "edits", "theme", "style", "layout", "content", "crm", "site", "forms", "links", "choices"]) expect(part in KIT_PARTS && text.includes(part)).toBe(true);
  });
});
