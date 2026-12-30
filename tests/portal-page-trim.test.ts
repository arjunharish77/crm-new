import { describe, expect, it } from "vitest";
import { makeNode } from "@/lib/portals/blocks";
import { translatableTexts } from "@/lib/portals/problems";
import { starterDocument } from "@/lib/portals/starters";
import { trimDocument } from "@/lib/server/portals/page";

// What of a portal goes to the browser with one page of it.

describe("a page for somebody who isn't signed in", () => {
  const document = starterDocument({ packKey: "education", name: "Example portal" });
  const secret = document.pages.find((page) => page.kind === "SIGNED_IN")!, home = document.pages.find((page) => page.path === "")!;
  secret.title = "Only for people inside";
  secret.sections = [{ ...makeNode("section"), children: [makeNode({ type: "part", props: { partId: "inside-part" } }), makeNode({ type: "heading", props: { text: "Inside heading" } })] }];
  home.sections.push({ ...makeNode("section"), children: [makeNode({ type: "part", props: { partId: "open-part" } })] });
  document.parts.push(
    { id: "inside-part", name: "Inside", node: makeNode({ type: "text", props: { html: "<p>Inside words</p>" } }) },
    { id: "open-part", name: "Open", node: { ...makeNode("box"), children: [makeNode({ type: "part", props: { partId: "nested-part" } })] } },
    { id: "nested-part", name: "Nested", node: makeNode({ type: "text", props: { html: "<p>Nested words</p>" } }) });
  document.languages.others = ["hi"];
  document.translations = { hi: Object.fromEntries(translatableTexts(document).map((entry) => [entry.key, `hi ${entry.text}`])) };
  const outside = trimDocument(document, home.id, "hi", false), inside = trimDocument(document, home.id, "hi", true);

  it("has nothing of the pages behind the sign-in: not their names, blocks, shared parts or translations", () => {
    expect(JSON.stringify(outside)).not.toMatch(/Only for people inside|Inside heading|Inside words/);
    expect(outside.pages.find((page) => page.id === secret.id)).toMatchObject({ path: secret.path, title: "", sections: [] });
    const questions = document.forms.filter((form) => form.purpose === "SUBMISSION").flatMap((form) => form.steps.flatMap((step) => step.fields.map((field) => `field:${field.id}.label`)));
    expect(questions.length).toBeGreaterThan(3);
    expect(questions.filter((key) => key in outside.translations.hi)).toEqual([]);
  });
  it("keeps what the page itself shows, translated, with parts inside parts", () => {
    expect(outside.parts.map((part) => part.id)).toEqual(expect.arrayContaining(["open-part", "nested-part"]));
    for (const key of ["site.title", `page:${home.id}.title`, "ui.menu"]) expect(outside.translations.hi[key], key).toMatch(/^hi /);
    expect(JSON.stringify(outside.translations.hi)).toContain("Nested words");
  });
  it("sends the words of all pages to somebody who signed in", () => {
    expect(inside.pages.find((page) => page.id === secret.id)!.title).toBe("Only for people inside");
    expect(Object.keys(inside.translations.hi).length).toBeGreaterThan(Object.keys(outside.translations.hi).length);
  });
});
