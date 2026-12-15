import { decodeEntities, getAttribute, scanHtml } from "@/lib/communication-html/html-scan";

// Communications P3 WP-3C: the plain-text form of normalized (sanitized or rendered) HTML. Pure.
// Used for custom-HTML blocks inside a block template, and as a fallback text part. Template tokens
// ({{key}}, {{system.*}}) are kept exactly as they are, so the send pipeline fills them in with the
// "text" escaping context.

const BLOCK_TAGS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "ul", "ol", "blockquote", "pre", "address", "dl", "dt", "dd", "caption"]);

export function htmlToText(html: string): string {
  const tokens = scanHtml(String(html ?? ""));
  let out = "";
  const links: Array<{ href: string; start: number }> = [];
  let listDepth = 0;
  const newline = (count = 1) => {
    if (out.length === 0) return;
    let trailing = 0;
    while (trailing < out.length && out[out.length - 1 - trailing] === "\n") trailing += 1;
    if (trailing < count) out += "\n".repeat(count - trailing);
  };
  for (const token of tokens) {
    if (token.type === "text") {
      out += (decodeEntities(token.raw).replace(/[\t\n\f\r ]+/g, " ").replace(/\u00a0/g, " "));
      continue;
    }
    if (token.type === "open") {
      const name = token.name;
      if (name === "br") newline(1);
      else if (name === "hr") {
        newline(1);
        out += ("----------");
        newline(1);
      } else if (name === "li") {
        newline(1);
        out += (`${"  ".repeat(Math.max(0, listDepth - 1))}- `);
      } else if (name === "td" || name === "th") out += (" ");
      else if (name === "img") {
        const alt = getAttribute(token, "alt")?.value;
        if (alt) out += (`[${decodeEntities(alt).trim()}]`);
      } else if (name === "a") {
        links.push({ href: decodeEntities(getAttribute(token, "href")?.value ?? ""), start: out.length });
      } else if (BLOCK_TAGS.has(name)) newline(name.startsWith("h") || name === "p" ? 2 : 1);
      if (name === "ul" || name === "ol") listDepth += 1;
      continue;
    }
    if (token.type === "close") {
      const name = token.name;
      if (name === "a") {
        const link = links.pop();
        if (link?.href) {
          const label = out.slice(link.start).trim();
          if (label !== link.href) out += (` (${link.href})`);
        }
      } else if (name === "ul" || name === "ol") {
        listDepth = Math.max(0, listDepth - 1);
        newline(2);
      } else if (BLOCK_TAGS.has(name)) newline(name.startsWith("h") || name === "p" ? 2 : 1);
    }
  }
  return out
    .split("\n")
    .map((line) => line.replace(/ {2,}/g, " ").trimEnd().replace(/^ (?=\S)/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
