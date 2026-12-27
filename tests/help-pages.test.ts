import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import shots from "@/help/shots.json";
import { helpArticles } from "@/lib/help/content";
import { allBlocks, allInline } from "@/lib/help/parse";
import { HELP_SECTIONS } from "@/lib/help/sections";

// Rules for every page of the help centre (docs/crm/modules/help-centre.md). `HELP_ONLY=sales,service` checks
// only some sections while they are being written.
const ROOT = process.cwd();
const only = process.env.HELP_ONLY?.split(",");
const all = helpArticles();
const pages = only ? all.filter((article) => only.includes(article.section)) : all;
const source = (page: { section: string; slug: string }) => readFileSync(path.join(ROOT, "src/help/articles", page.section, `${page.slug}.md`), "utf8");
const picturesOf = (page: (typeof all)[number]) => allBlocks(page.blocks).flatMap((block) => block.kind === "image" ? [block.id] : []);

// Owner, 27 Dec 2026: no product or company name, no real names, no internal words.
const FORBIDDEN = /unnati|smoke|\btenants?\b|super admin|platform admin|\buuid\b|\bAPI route\b|edubridge|shiksha|collegedunia|\bsneha\b|\bananya\b|\bpriya\b|\barjun\b|\brahul\b|\bvikram\b/i;

describe("help pages", () => {
  it.runIf(!only)("has pages in every section", () => {
    for (const section of HELP_SECTIONS) expect(all.filter((article) => article.section === section.slug).length, section.slug).toBeGreaterThan(0);
  });

  it("has no two pages with one title, and short summaries", () => {
    const titles = new Map<string, string>();
    for (const page of all) {
      expect(titles.get(page.title.toLowerCase()), `${page.path}: "${page.title}" is also the title of another page`).toBeUndefined();
      titles.set(page.title.toLowerCase(), page.path);
    }
    for (const page of pages) expect(page.summary.length, page.path).toBeLessThanOrEqual(140);
  });

  it("uses only allowed names, numbers and addresses", () => {
    const problems: string[] = [];
    for (const page of pages) {
      const text = source(page);
      const word = text.match(FORBIDDEN);
      if (word) problems.push(`${page.path}: "${word[0]}"`);
      for (const phone of text.match(/\b[6-9]\d{4}[\s-]?\d{5}\b/g) ?? []) problems.push(`${page.path}: phone ${phone}`);
      for (const email of text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []) if (!/@(?:[\w-]+\.)*example(?:\.com)?$/.test(email)) problems.push(`${page.path}: email ${email}`);
      if (/[A-Za-z0-9_-]{32,}/.test(text.replace(/\]\([^)]*\)/g, "").replace(/^screens:.*$/m, ""))) problems.push(`${page.path}: something that looks like a key`);
    }
    expect(problems).toEqual([]);
  });

  it("links only to pages that exist", () => {
    const known = new Set([...all.map((page) => page.path), ...HELP_SECTIONS.map((section) => section.slug)]);
    const problems: string[] = [];
    for (const page of pages) {
      const links = allInline(page.blocks).flatMap((part) => part.kind === "link" ? [part.to] : []);
      for (const to of [...links, ...page.related]) if (!/^https:\/\//.test(to) && !known.has(to.split("#")[0]!)) problems.push(`${page.path} → ${to}`);
    }
    expect(problems).toEqual([]);
  });

  it("has every picture it names, and no picture nobody uses", () => {
    const index = shots as Record<string, unknown>;
    const missing = pages.flatMap((page) => picturesOf(page).filter((id) => !index[id] || !existsSync(path.join(ROOT, "public/help", `${id}.webp`))).map((id) => `${page.path}: ${id}`));
    expect(missing).toEqual([]);
    if (only) return;
    const used = new Set(all.flatMap(picturesOf));
    expect(Object.keys(index).filter((id) => !used.has(id)), "pictures no page uses").toEqual([]);
    const files = readdirSync(path.join(ROOT, "public/help")).filter((file) => file.endsWith(".webp")).map((file) => file.slice(0, -5));
    expect(files.filter((id) => !index[id]), "files without an entry").toEqual([]);
  });

  it("can retake every picture", () => {
    const load = createRequire(import.meta.url), folder = path.join(ROOT, "scripts/help/shots");
    const described = new Set(readdirSync(folder).filter((file) => file.endsWith(".cjs")).flatMap((file) => (load(path.join(folder, file)) as Array<{ id: string }>).map((shot) => shot.id)));
    expect(Object.keys(shots).filter((id) => !described.has(id))).toEqual([]);
  });

  it("keeps pictures small", () => {
    const heavy = Object.keys(shots).filter((id) => existsSync(path.join(ROOT, "public/help", `${id}.webp`)) && statSync(path.join(ROOT, "public/help", `${id}.webp`)).size > 260_000);
    expect(heavy).toEqual([]);
  });
});
