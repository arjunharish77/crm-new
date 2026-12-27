import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import shots from "@/help/shots.json";
import { allBlocks, blockText, parseArticle, type HelpArticle } from "./parse";
import { HELP_SECTIONS, helpSection, type HelpGroup } from "./sections";
import type { HelpSearchEntry } from "./search";

// The help pages are files in the project (src/help/articles), read while the CRM is built. Every page is
// ready-made: opening one reads no file and no database.
const FOLDER = path.join(process.cwd(), "src", "help", "articles");

/** `marks`: how many numbered red boxes the picture has. */
export type HelpShot = { width: number; height: number; version: string; marks?: number };
export const helpShot = (id: string): HelpShot | null => (shots as Record<string, HelpShot>)[id] ?? null;

// Each picture's address and size go with the page, so a page can also be drawn in the browser (the CRM's help panel).
function withPictures(article: HelpArticle): HelpArticle {
  for (const block of allBlocks(article.blocks)) {
    const shot = block.kind === "image" ? helpShot(block.id) : null;
    if (block.kind === "image" && shot) block.shot = { src: `/help/${block.id}.webp?v=${shot.version}`, width: shot.width, height: shot.height, marks: shot.marks };
  }
  return article;
}

let loaded: HelpArticle[] | null = null;
export function helpArticles(): HelpArticle[] {
  // Read again each time only while somebody works on the pages.
  if (loaded && process.env.NODE_ENV !== "development") return loaded;
  loaded = HELP_SECTIONS.flatMap(({ slug: section }) => {
    let files: string[] = [];
    try { files = readdirSync(path.join(FOLDER, section)); } catch { /* a section without pages yet */ }
    return files.filter((file) => file.endsWith(".md")).map((file) => {
      try { return withPictures(parseArticle(readFileSync(path.join(FOLDER, section, file), "utf8"), section, file.slice(0, -3))); }
      catch (error) { throw new Error(`Help page ${section}/${file}: ${error instanceof Error ? error.message : error}`); }
    }).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  });
  return loaded;
}

export const helpArticle = (section: string, slug: string) => helpArticles().find((article) => article.section === section && article.slug === slug) ?? null;
export const sectionArticles = (section: string) => helpArticles().filter((article) => article.section === section);

/** A section's pages in its groups; a short section is one group without a title. */
export function sectionGroups(section: string): Array<{ title: string | null; articles: HelpArticle[] }> {
  const articles = sectionArticles(section);
  const groups: readonly HelpGroup[] = helpSection(section)?.groups ?? [];
  if (!groups.length) return articles.length ? [{ title: null, articles }] : [];
  return groups.map((group, at) => ({ title: group.title, articles: articles.filter((article) => article.order >= group.from && article.order < (groups[at + 1]?.from ?? Infinity)) })).filter((group) => group.articles.length);
}

export type HelpMenu = Array<{ slug: string; title: string; groups: Array<{ title: string | null; articles: Array<{ slug: string; title: string }> }> }>;
export function helpMenu(): HelpMenu {
  return HELP_SECTIONS.map((section) => ({ slug: section.slug, title: section.title, groups: sectionGroups(section.slug).map((group) => ({ title: group.title, articles: group.articles.map(({ slug, title }) => ({ slug, title })) })) })).filter((section) => section.groups.length);
}

export const relatedArticles = (article: HelpArticle) => article.related.flatMap((address) => helpArticles().find((item) => item.path === address) ?? []);

/** One page for the CRM's help panel, which draws it in the browser. */
export type HelpPanelPage = Pick<HelpArticle, "path" | "title" | "summary" | "module" | "blocks"> & { related: Array<{ path: string; title: string }> };
export function helpPanelPage(article: HelpArticle): HelpPanelPage {
  const { path: address, title, summary, module, blocks } = article;
  return { path: address, title, summary, module, blocks, related: relatedArticles(article).map((item) => ({ path: item.path, title: item.title })) };
}

export function helpSearchIndex(): HelpSearchEntry[] {
  return helpArticles().map((article) => ({
    path: article.path, title: article.title, section: HELP_SECTIONS.find((section) => section.slug === article.section)!.title,
    summary: article.summary, keywords: article.keywords, screens: article.screens,
    headings: allBlocks(article.blocks).flatMap((block) => block.kind === "heading" ? [{ text: block.text, id: block.id }] : []),
    text: blockText(article.blocks),
  }));
}
