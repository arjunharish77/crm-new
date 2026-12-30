import { describe, expect, it } from "vitest";
import { BLOCKS, blockDefinition, makeNode } from "@/lib/portals/blocks";
import { cleanPortalCss } from "@/lib/portals/custom-css";
import { documentSchema, matchPage, parseDocument, walkNodes, type PortalDocument } from "@/lib/portals/document";
import { addPage, canPlace, duplicateNode, duplicatePage, findNode, insertNode, moveNode, removeNode, shareNode, unshareNode } from "@/lib/portals/edit";
import { checkAnswers, formProgress, formSchema, visibleSteps } from "@/lib/portals/forms";
import { portalProblems, translatableTexts } from "@/lib/portals/problems";
import { defaultPortalSettings, readPortalSettings } from "@/lib/portals/settings";
import { STARTER_LOOKS, starterDocument } from "@/lib/portals/starters";
import { contrast, nodeCss, themeVariables } from "@/lib/portals/style";

const site = (packKey = "education") => starterDocument({ packKey, name: "Example portal" });
const ids = (document: PortalDocument) => { const out: string[] = []; for (const page of document.pages) walkNodes(page.sections, (node) => out.push(node.id)); for (const part of document.parts) walkNodes([part.node], (node) => out.push(node.id)); return out; };

describe("portal page format", () => {
  it("every block starts valid, and each starter only misses its own privacy notice", () => {
    for (const block of BLOCKS) { const node = makeNode(block.type); expect(block.props.safeParse(block.type === "part" ? { partId: "x" } : node.props).success, block.type).toBe(true); }
    for (const packKey of ["education", "request"]) for (const look of STARTER_LOOKS) {
      const stops = portalProblems(starterDocument({ packKey, name: "Example", look: look.key }));
      expect(stops.filter((entry) => entry.level === "stop").map((entry) => entry.code), `${packKey} ${look.key}`).toEqual(["PRIVACY_NOT_WRITTEN"]);
      expect(stops.filter((entry) => entry.code === "CONTRAST"), look.key).toEqual([]);
    }
  });
  it("refuses unknown settings, reserved and doubled addresses, wrong nesting and parts that hold themselves", () => {
    const bad = (change: (document: any) => void) => { const document: any = structuredClone(site()); change(document); return parseDocument(document); };
    expect(bad((d) => { d.pages[0].sections[0].props.onclick = "x"; }).ok).toBe(false);
    expect(bad((d) => { d.pages[1].path = "api/x"; }).ok).toBe(false);
    expect(bad((d) => { d.pages[1].path = d.pages[2].path; }).ok).toBe(false);
    expect(bad((d) => { d.pages[0].sections.push({ id: "p1", type: "panel", props: { title: "x" } }); }).ok).toBe(false);
    expect(bad((d) => { d.pages[0].sections[0].id = d.pages[1].sections[0].id; }).ok).toBe(false);
    expect(bad((d) => { d.parts[0].node.children.push({ id: "loop", type: "part", props: { partId: d.parts[0].id } }); }).ok).toBe(false);
    expect(bad((d) => { d.pages[0].sections[0].style = { base: { background: "red;}body{display:none" } }; }).ok).toBe(false);
    expect(bad((d) => { d.menus.header[0].link = { to: "url", url: "javascript:alert(1)", newTab: false }; }).ok).toBe(false);
    expect(bad(() => {}).ok).toBe(true);
  });
  it("finds the page of an address, with the id at its end", () => {
    const document = site();
    expect(matchPage(document, "/")?.page.title).toBe("Home");
    expect(matchPage(document, "/programmes/abc-1")).toMatchObject({ page: { title: "Programme" }, param: "abc-1" });
    expect(matchPage(document, "/application/x/y")).toBeNull();
    expect(matchPage(document, "/not-found")).toBeNull();
    expect(matchPage(document, "/nothing")).toBeNull();
  });
});

describe("changing a portal", () => {
  it("moves, copies, shares and removes without touching the original, ids staying unique", () => {
    const start = site(), home = start.pages[0], before = JSON.stringify(start);
    const [first, second] = home.sections;
    const moved = moveNode(start, first.id, { pageId: home.id, index: 2 });
    expect(moved.pages[0].sections.map((node) => node.id).slice(0, 2)).toEqual([second.id, first.id]);
    const copied = duplicateNode({ ...start, languages: { main: "en", others: ["hi"] }, translations: { hi: { [`${second.children![0].id}.text`]: "शीर्षक" } } }, second.id)!;
    expect(new Set(ids(copied.document)).size).toBe(ids(copied.document).length);
    expect(Object.keys(copied.document.translations.hi)).toHaveLength(2);
    const shared = shareNode(start, second.id, "Programmes")!;
    expect(findNode(shared.document, second.id)?.partId).toBe(shared.partId);
    expect(documentSchema.safeParse(shared.document).success).toBe(true);
    const pointer = shared.document.pages[0].sections[1];
    expect(unshareNode(shared.document, pointer.id).pages[0].sections[1].type).toBe("section");
    expect(findNode(removeNode(start, second.id), second.id)).toBeNull();
    const page = duplicatePage(start, home.id)!;
    expect(page.document.pages[1]).toMatchObject({ title: "Home (copy)", path: "home" });
    expect(documentSchema.safeParse(page.document).success).toBe(true);
    expect(addPage(start, { title: "Über uns!" }).document.pages.at(-1)?.path).toBe("u-ber-uns");
    expect(JSON.stringify(start)).toBe(before);
  });
  it("never puts a block inside itself or where it doesn't belong", () => {
    const start = site(), outer = start.pages[0].sections[0], inner = outer.children![0].children![0];
    expect(moveNode(start, outer.id, { parentId: inner.id, index: 0 })).toBe(start);
    expect(canPlace(start, "section", { parentId: inner.id, index: 0 })).toMatch(/section/i);
    expect(canPlace(start, "panel", { pageId: start.pages[0].id, index: 0 })).toMatch(/on its own/);
    expect(canPlace(start, "text", { parentId: inner.id, index: 0 })).toBeNull();
    expect(insertNode(start, makeNode("text"), { parentId: inner.id, index: 99 }).pages[0].sections[0].children![0].children![0].children!.at(-1)!.type).toBe("text");
  });
});

describe("portal forms", () => {
  const form = formSchema.parse({ id: "f", name: "Test", purpose: "SUBMISSION", steps: [{ id: "s1", title: "One", fields: [
    { id: "a", key: "kind", type: "radio", label: "Kind", required: true, options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
    { id: "b", key: "why", type: "text", label: "Why", required: true, showIf: { match: "all", rules: [{ field: "kind", is: "equals", value: "y" }] } },
    { id: "c", key: "born", type: "date", label: "Born", dateRule: "past", minAge: 16 }, { id: "d", key: "cv", type: "file", label: "CV", required: true },
  ] }, { id: "s2", title: "Two", showIf: { match: "any", rules: [{ field: "kind", is: "equals", value: "y" }] }, fields: [{ id: "e", key: "list", type: "repeat", label: "List", minItems: 1, maxItems: 2, fields: [{ id: "g", key: "year", type: "number", label: "Year", required: true, min: 1950 }] }] }] });
  it("asks only for what is on screen and drops answers nobody was asked for", () => {
    expect(visibleSteps(form, { kind: "x" })).toHaveLength(1);
    const checked = checkAnswers(form, { kind: "x", why: "hidden", admin: true, list: [{ year: 1 }] }, { files: { cv: 1 } });
    expect(checked).toEqual({ answers: { kind: "x" }, errors: {}, firstStepWithError: null });
    const missing = checkAnswers(form, { kind: "y", list: [{ year: 1900 }], born: "2020-02-30" }, { today: "2027-01-01" });
    expect(Object.keys(missing.errors).sort()).toEqual(["born", "cv", "list", "why"]);
    expect(checkAnswers(form, { kind: "z" }).errors.kind).toBe("Choose from the list");
    expect(checkAnswers(form, { kind: "x", born: "2015-01-01" }, { today: "2027-01-01", files: { cv: 1 } }).errors.born).toMatch(/16/);
    expect(checkAnswers(form, { __proto__: { kind: "x" } } as any).errors.kind).toBeTruthy();
  });
  it("saves half-filled forms and counts how far somebody is", () => {
    expect(checkAnswers(form, { kind: "y" }, { partial: true }).errors).toEqual({});
    expect(formProgress(form, { kind: "x" }, { cv: 1 })).toBe(100);
    expect(formProgress(form, { kind: "x" })).toBe(50);
  });
  it("refuses doubled keys, empty choices and files in an open form", () => {
    const field = { id: "a", key: "x", type: "text", label: "X" };
    const make = (fields: unknown[], purpose = "SUBMISSION") => formSchema.safeParse({ id: "f", name: "T", purpose, steps: [{ id: "s", title: "S", fields }] }).success;
    expect(make([field])).toBe(true);
    expect(make([field, { ...field, id: "b" }])).toBe(false);
    expect(make([{ ...field, type: "select" }])).toBe(false);
    expect(make([{ ...field, type: "file" }], "ENQUIRY")).toBe(false);
  });
});

describe("look and own CSS", () => {
  it("writes only checked values, and hides per screen size", () => {
    const css = nodeCss(".portal-root", "n1", { base: { hidden: true, padding: { top: 10 }, background: "primary" }, phone: { hidden: false, fontSize: 16 } }, (id) => `/assets/${id}`);
    expect(css).toContain("padding-top:10px");
    expect(css).toContain("background-color:var(--p-primary)");
    expect(css).toContain("(min-width:1024px){.portal-root .pn-n1{display:none !important}}");
    expect(css).not.toContain("(max-width:639px){.portal-root .pn-n1{display:none");
    expect(themeVariables(site().theme)).toContain("--p-on-primary:#ffffff");
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 0);
  });
  it("keeps own CSS inside the portal and loads nothing", () => {
    const clean = (css: string) => cleanPortalCss(css);
    expect(clean("h1, .card:hover { color: red; }").css).toBe(".portal-root h1,.portal-root .card:hover{color:red}");
    expect(clean("body { margin: 0 } :root{--x:1px}").css).toBe(".portal-root{margin:0}.portal-root{--x:1px}");
    for (const evil of ["@import url(https://a.example/x.css);", "a{background:url(https://a.example/)}", "a{background:u\\72l(x)}", "a{position:fixed}", "</style><script>alert(1)</script>", "a{background:image-set('x' 1x)}", "@font-face{src:url(x)}", "body + div{display:none}", "a{color:red", "input[value^=a]{background:url(//x)}"]) {
      const out = clean(evil);
      expect(out.css, evil).not.toMatch(/url|import|script|fixed|image-set|\+ div/i);
      expect(out.problems.length, evil).toBeGreaterThan(0);
    }
    expect(clean("@media (max-width: 600px){ .a{ color: blue } }").css).toBe("@media (max-width: 600px){.portal-root .a{color:blue}}");
    expect(clean("@keyframes pop{from{opacity:0}to{opacity:1}}").css).toBe("@keyframes pop{from{opacity:0}to{opacity:1}}");
  });
});

describe("problems and settings", () => {
  it("finds broken links, missing pictures and personal blocks on open pages", () => {
    const document = structuredClone(site());
    document.pages[0].sections.push(makeNode({ type: "section", children: [{ type: "image" }, { type: "button", props: { text: "Go", link: { to: "page", pageId: "gone" } } }, { type: "payments" }] }));
    const codes = portalProblems(document).filter((entry) => entry.level === "stop").map((entry) => entry.code);
    expect(codes).toEqual(expect.arrayContaining(["NO_PICTURE", "BROKEN_LINK", "SIGNED_IN_BLOCK"]));
    expect(new Set(translatableTexts(document).map((entry) => entry.key)).size).toBe(translatableTexts(document).length);
  });
  it("has the start settings the owner chose", () => {
    const settings = defaultPortalSettings();
    expect(settings).toMatchObject({ signIn: { mode: "EMAIL" }, partners: { mode: "OFF" }, questions: { mode: "CASE" } });
    expect(readPortalSettings({ partners: { mode: "hack" } })).toEqual(settings);
    expect(blockDefinition("payments")?.access).toBe("SIGNED_IN");
  });
});
