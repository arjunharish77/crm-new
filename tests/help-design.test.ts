import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HelpBody } from "@/components/help/help-body";
import { helpArticles, helpMenu, helpPanelPage, sectionArticles } from "@/lib/help/content";
import { HELP_POPULAR, HELP_ROLES } from "@/lib/help/home";
import { helpPartTitles, helpParts, isPictureKey } from "@/lib/help/parts";
import { parseArticle } from "@/lib/help/parse";
import { HELP_SECTIONS } from "@/lib/help/sections";

const blocksOf = (body: string) => parseArticle(`---\ntitle: T\nsummary: S\nfor: Everyone\norder: 1\n---\n${body}`, "sales", "t").blocks;
const draw = (blocks: Parameters<typeof HelpBody>[0]["blocks"]) => renderToStaticMarkup(createElement(HelpBody, { blocks }));
const withShot = (body: string, marks?: number) => {
  const blocks = blocksOf(body);
  for (const block of blocks) if (block.kind === "image") block.shot = { src: "/help/x.webp", width: 800, height: 600, marks };
  return blocks;
};
const all = helpArticles();

describe("the help centre's first page and menu", () => {
  it("names only pages that exist", () => {
    const known = new Set(all.map((page) => page.path));
    const named = [...HELP_POPULAR.map((item) => item.to), ...HELP_ROLES.flatMap((role) => [role.guide, ...role.pages]), "start/whats-new"];
    expect(named.filter((path) => !known.has(path))).toEqual([]);
  });

  it("lists every page once, also in the topics with groups", () => {
    for (const { slug } of HELP_SECTIONS) {
      const listed = helpMenu().find((section) => section.slug === slug)?.groups.flatMap((group) => group.articles.map((page) => page.slug)) ?? [];
      expect([...listed].sort(), slug).toEqual(sectionArticles(slug).map((page) => page.slug).sort());
    }
  });
});

describe("the parts of a help page", () => {
  it("gives what comes before the first heading a title when it is more than words", () => {
    expect(helpPartTitles(blocksOf("Hello.\n\n1. One.\n2. Two.\n\n## After\n\nText."))).toEqual([{ id: "how-to-do-it", text: "How to do it" }, { id: "after", text: "After" }]);
    expect(helpPartTitles(blocksOf("Hello.\n\n## After\n\nText."))).toEqual([{ id: "after", text: "After" }]);
    expect(helpPartTitles(blocksOf("- One\n\n## Overview\n\nText.")).map((part) => part.id)).toEqual(["overview-2", "overview"]);
  });

  it("folds each common question with its answer", () => {
    const parts = helpParts(blocksOf("## Common questions\n\n### Why?\n\nBecause.\n\n- a\n\n### How?\n\nSo."));
    expect(parts[0]!.questions.map((question) => [question.heading.text, question.answer.length])).toEqual([["Why?", 2], ["How?", 1]]);
    expect(draw(blocksOf("## Common questions\n\n### Why?\n\nBecause.")).match(/<details/g)).toHaveLength(1);
  });

  it("takes a list for the key to a picture only when the picture has as many numbers", () => {
    const body = "![Screen](x)\n\nText.\n\n1. The menu.\n2. The search.";
    for (const [marks, key] of [[2, true], [3, false], [undefined, false]] as const) {
      const blocks = withShot(body, marks);
      expect(isPictureKey(blocks, blocks[2]!), String(marks)).toBe(key);
    }
    expect(draw(withShot(body, 2))).not.toContain("2 steps");
    expect(draw(withShot(body))).toContain("2 steps");
  });

  it("numbers pictures when there are several, and says what each one shows", () => {
    expect(draw(withShot("![One](x)"))).not.toContain("Picture 1");
    const two = draw(withShot("![One](x)\n\n![Two](y)"));
    expect(two).toContain("Picture 1");
    expect(two).toContain("Picture 2");
  });

  it("draws every page, with each address on it only once", () => {
    const twice: string[] = [];
    for (const page of all) {
      const ids = [...draw(helpPanelPage(page).blocks).matchAll(/ id="([^"]+)"/g)].map((match) => match[1]!);
      for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id)) twice.push(`${page.path}#${id}`);
      for (const part of helpPartTitles(page.blocks)) if (!ids.includes(part.id)) twice.push(`${page.path}: no ${part.id}`);
    }
    expect([...new Set(twice)]).toEqual([]);
  });
});
