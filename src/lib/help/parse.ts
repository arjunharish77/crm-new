// Reads one help article. The format is a small, fixed part of Markdown, so a page can't carry HTML or
// scripts, and anything the reader doesn't know is an error at build time, never shown half-drawn.
//
//   ---
//   title: Add a lead
//   summary: Put one new person into the CRM.
//   for: Anyone who can create leads
//   order: 10
//   screens: /dashboard/leads            (the CRM screens this page explains, separated by commas)
//   keywords: new lead, enquiry          (other words people search for)
//   related: sales/import-leads          (separated by commas)
//   module: Applications                 (only when a workspace may not have it)
//   ---
//   ## Heading, ### smaller heading
//   1. A step                            (lines indented under a step belong to it)
//      ![What the picture shows](shot-id)
//   - A bullet
//   > Tip: / Note: / Important:
//   | A | table |
//   ```                                  (an example to copy: a block of code, for developers' pages)
//   **bold** for names on the screen, `code` for something to type, [text](section/slug)

export type HelpInline = { kind: "text" | "bold" | "code"; text: string } | { kind: "link"; text: string; to: string };
export type HelpBlock =
  | { kind: "heading"; level: 2 | 3; text: string; id: string }
  | { kind: "paragraph"; text: HelpInline[] }
  | { kind: "list"; ordered: boolean; items: HelpBlock[][] }
  | { kind: "callout"; tone: "tip" | "note" | "important"; text: HelpInline[] }
  | { kind: "code"; text: string }
  | { kind: "table"; head: HelpInline[][]; rows: HelpInline[][][] }
  | { kind: "image"; id: string; alt: string; shot?: { src: string; width: number; height: number; marks?: number } };

export type HelpArticle = {
  section: string; slug: string; path: string;
  title: string; summary: string; audience: string; order: number;
  screens: string[]; keywords: string[]; related: string[]; module: string | null;
  blocks: HelpBlock[];
};

const KEYS = new Set(["title", "summary", "for", "order", "screens", "keywords", "related", "module"]);
const commaList = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
export const headingId = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "part";

export function parseInline(text: string): HelpInline[] {
  const parts: HelpInline[] = [];
  const pattern = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^()\s]+)\)/g;
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > from) parts.push({ kind: "text", text: text.slice(from, match.index) });
    if (match[1] !== undefined) parts.push({ kind: "bold", text: match[1] });
    else if (match[2] !== undefined) parts.push({ kind: "code", text: match[2] });
    else parts.push({ kind: "link", text: match[3], to: match[4] });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ kind: "text", text: text.slice(from) });
  const left = parts.find((part) => part.kind === "text" && (/\*\*|\]\(|<\/?[a-z]/i.test(part.text)));
  if (left) throw new Error(`Can't read "${left.text.trim().slice(0, 80)}"`);
  return parts;
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => parseInline(cell.trim()));
const ITEM = /^(?:(\d+)\.|-)\s+(.*)$/;

function parseBlocks(lines: string[], ids: Set<string>): HelpBlock[] {
  const blocks: HelpBlock[] = [];
  let at = 0;
  const startsBlock = (line: string) => /^(#{1,6}\s|>|\||!\[|```)/.test(line) || ITEM.test(line);
  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) { at += 1; continue; }
    if (/^\s/.test(line)) throw new Error(`Unexpected indent: "${line.trim().slice(0, 80)}"`);
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      if (heading[1].length !== 2 && heading[1].length !== 3) throw new Error(`Only ## and ### headings: "${line}"`);
      let id = headingId(heading[2]);
      for (let n = 2; ids.has(id); n += 1) id = `${headingId(heading[2])}-${n}`;
      ids.add(id);
      blocks.push({ kind: "heading", level: heading[1].length as 2 | 3, text: heading[2].trim(), id });
      at += 1;
      continue;
    }
    const image = line.match(/^!\[([^\]]+)\]\(([a-z0-9-]+)\)\s*$/);
    if (image) { blocks.push({ kind: "image", alt: image[1], id: image[2] }); at += 1; continue; }
    if (line.startsWith("![")) throw new Error(`Can't read the picture: "${line}"`);
    if (line.startsWith(">")) {
      const text: string[] = [];
      while (at < lines.length && lines[at].startsWith(">")) { text.push(lines[at].replace(/^>\s?/, "")); at += 1; }
      const whole = text.join(" ").trim();
      const tone = whole.match(/^(Tip|Note|Important):\s*/);
      if (!tone) throw new Error(`Start a box with Tip:, Note: or Important: "${whole.slice(0, 80)}"`);
      blocks.push({ kind: "callout", tone: tone[1].toLowerCase() as "tip" | "note" | "important", text: parseInline(whole.slice(tone[0].length)) });
      continue;
    }
    if (line.startsWith("```")) {
      const end = lines.indexOf("```", at + 1);
      if (line !== "```" || end < 0) throw new Error("A block of code starts and ends with a line of three backticks only");
      blocks.push({ kind: "code", text: lines.slice(at + 1, end).join("\n") });
      at = end + 1;
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[] = [];
      while (at < lines.length && lines[at].startsWith("|")) { rows.push(lines[at]); at += 1; }
      if (rows.length < 3 || !/^\|[\s:|-]+\|\s*$/.test(rows[1])) throw new Error(`A table needs a heading row, a line of dashes and at least one row: "${rows[0]}"`);
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      if (body.some((row) => row.length !== head.length)) throw new Error(`Every row of a table needs ${head.length} cells: "${rows[0]}"`);
      blocks.push({ kind: "table", head, rows: body });
      continue;
    }
    const item = line.match(ITEM);
    if (item) {
      const ordered = item[1] !== undefined;
      const items: HelpBlock[][] = [];
      while (at < lines.length) {
        const next = lines[at].match(ITEM);
        if (!next || (next[1] !== undefined) !== ordered) break;
        const inner = [next[2]];
        at += 1;
        while (at < lines.length && (/^\s{2,}\S/.test(lines[at]) || (!lines[at].trim() && /^\s{2,}\S/.test(lines[at + 1] ?? "")))) { inner.push(lines[at].replace(/^\s{1,3}/, "")); at += 1; }
        items.push(parseBlocks(inner, ids));
        let after = at;
        while (after < lines.length && !lines[after].trim()) after += 1;
        const following = lines[after]?.match(ITEM);
        if (following && (following[1] !== undefined) === ordered) at = after;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    const text = [line.trim()];
    at += 1;
    while (at < lines.length && lines[at].trim() && !/^\s/.test(lines[at]) && !startsBlock(lines[at])) { text.push(lines[at].trim()); at += 1; }
    blocks.push({ kind: "paragraph", text: parseInline(text.join(" ")) });
  }
  return blocks;
}

export function parseArticle(source: string, section: string, slug: string): HelpArticle {
  const match = source.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error("The page must start with its details between two --- lines");
  const details: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const pair = line.match(/^([a-z]+):\s*(.*)$/);
    if (!pair || !KEYS.has(pair[1])) throw new Error(`Unknown detail: "${line}"`);
    details[pair[1]] = pair[2].trim();
  }
  for (const key of ["title", "summary", "for", "order"]) if (!details[key]) throw new Error(`"${key}" is missing`);
  if (!Number.isInteger(Number(details.order))) throw new Error('"order" must be a whole number');
  return {
    section, slug, path: `${section}/${slug}`,
    title: details.title, summary: details.summary, audience: details.for, order: Number(details.order),
    screens: commaList(details.screens), keywords: commaList(details.keywords), related: commaList(details.related), module: details.module || null,
    blocks: parseBlocks(match[2].split("\n"), new Set()),
  };
}

export const inlineText = (parts: HelpInline[]) => parts.map((part) => part.text).join("");

/** Every block, the ones inside steps included. */
export function allBlocks(blocks: HelpBlock[]): HelpBlock[] {
  return blocks.flatMap((block) => block.kind === "list" ? [block, ...block.items.flatMap(allBlocks)] : [block]);
}
export function allInline(blocks: HelpBlock[]): HelpInline[] {
  return allBlocks(blocks).flatMap((block) => block.kind === "paragraph" || block.kind === "callout" ? block.text : block.kind === "table" ? [...block.head, ...block.rows.flat()].flat() : []);
}
/** The words of a page for the search, without headings and pictures. */
export function blockText(blocks: HelpBlock[]): string {
  return allBlocks(blocks).map((block) =>
    block.kind === "paragraph" || block.kind === "callout" ? inlineText(block.text)
      : block.kind === "table" ? [block.head, ...block.rows].map((row) => row.map(inlineText).join(" ")).join(" ") : "",
  ).filter(Boolean).join(" ").replace(/\s+/g, " ");
}
