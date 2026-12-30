// A portal's own CSS: fine-tuning by a person or an AI app. Limited to the portal's own part of the page and to
// harmless rules: nothing is loaded from elsewhere, nothing can cover the page over what the portal shows.
// A small reader rather than a pattern: anything it doesn't understand is left out and reported.

const PROPERTY = /^(?:--[a-z][a-z0-9-]*|-webkit-line-clamp|-webkit-box-orient|-webkit-background-clip|-webkit-text-fill-color|[a-z][a-z-]*)$/;
const REFUSED_PROPERTIES = new Set(["behavior", "-moz-binding", "content-visibility"]);
const REFUSED_VALUE = /url\s*\(|image-set\s*\(|(?:-webkit-)?cross-fade\s*\(|element\s*\(|src\s*\(|expression\s*\(|javascript:|@import|\\|<|\battr\s*\(|\bfixed\b/i;
const AT_ALLOWED = /^@(?:media|container|supports)\b[^{};\\<]*$/i;
const KEYFRAMES = /^@(?:-webkit-)?keyframes\s+([a-zA-Z][\w-]*)$/i;

export type CleanCss = { css: string; problems: string[] };

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ");

function declarations(body: string, problems: string[]): string {
  const out: string[] = [];
  for (const part of splitOutside(body, ";")) {
    const cut = part.indexOf(":");
    if (!part.trim()) continue;
    const name = part.slice(0, cut).trim().toLowerCase(), value = part.slice(cut + 1).trim();
    if (cut < 1 || !PROPERTY.test(name) || REFUSED_PROPERTIES.has(name)) { problems.push(`Left out "${part.trim().slice(0, 60)}"`); continue; }
    if (!value || REFUSED_VALUE.test(value) || /[{}]/.test(value)) { problems.push(`Left out "${name}": this value isn't allowed here (nothing is loaded from other addresses; upload pictures instead)`); continue; }
    out.push(`${name}:${value}`);
  }
  return out.join(";");
}
function splitOutside(text: string, mark: string): string[] {
  const parts: string[] = []; let depth = 0, quote = "", from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const letter = text[at];
    if (quote) { if (letter === quote) quote = ""; continue; }
    if (letter === "\"" || letter === "'") quote = letter;
    else if (letter === "(" || letter === "[") depth += 1;
    else if (letter === ")" || letter === "]") depth = Math.max(0, depth - 1);
    else if (letter === mark && depth === 0) { parts.push(text.slice(from, at)); from = at + 1; }
  }
  parts.push(text.slice(from));
  return parts;
}
function scoped(selector: string, root: string, problems: string[]): string | null {
  const parts = splitOutside(selector, ",").map((part) => part.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (/[{}<\\;@]/.test(part) || part.length > 400) { problems.push(`Left out the rule for "${part.slice(0, 60)}"`); continue; }
    const own = part.replace(/^(?:html|body|:root|\.portal-root)\b/i, "").trim();
    // "+" and "~" right after the root would reach what stands beside the portal.
    if (/^[+~]/.test(own)) { problems.push(`Left out the rule for "${part.slice(0, 60)}"`); continue; }
    out.push(own ? (/^(?::|\.|\[)/.test(own) && own !== part ? `${root}${own}` : `${root} ${own}`) : root);
  }
  return out.length ? out.join(",") : null;
}

export function cleanPortalCss(source: string, root = ".portal-root"): CleanCss {
  const problems: string[] = [];
  const read = (css: string, depth: number): string => {
    let out = "", at = 0;
    while (at < css.length) {
      const open = nextOutside(css, at, "{"), stop = nextOutside(css, at, ";");
      if (stop !== -1 && (open === -1 || stop < open)) { const lost = css.slice(at, stop).trim(); if (lost) problems.push(`Left out "${lost.slice(0, 60)}"`); at = stop + 1; continue; }
      if (open === -1) { if (css.slice(at).trim()) problems.push(`Left out "${css.slice(at).trim().slice(0, 60)}"`); break; }
      const head = css.slice(at, open).trim(), close = matching(css, open);
      if (close === -1) { problems.push(`A "}" is missing after "${head.slice(0, 60)}"`); break; }
      const body = css.slice(open + 1, close); at = close + 1;
      if (head.startsWith("@")) {
        const frames = KEYFRAMES.exec(head);
        if (frames && depth === 0) {
          const steps = [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((step) => /^\s*(?:(?:from|to|\d{1,3}(?:\.\d+)?%)\s*,?\s*)+$/.test(step[1])).map((step) => `${step[1].trim()}{${declarations(step[2], problems)}}`).join("");
          if (steps) out += `@keyframes ${frames[1]}{${steps}}`;
        } else if (AT_ALLOWED.test(head) && depth < 3) { const inside = read(body, depth + 1); if (inside) out += `${head}{${inside}}`; }
        else problems.push(`Left out "${head.slice(0, 60)}"`);
        continue;
      }
      const selector = scoped(head, root, problems);
      if (/\{/.test(body)) { problems.push(`Write the rules for "${head.slice(0, 60)}" without rules inside them`); continue; }
      const rules = selector && declarations(body, problems);
      if (rules) out += `${selector}{${rules}}`;
    }
    return out;
  };
  const css = read(withoutComments(source.slice(0, 60000)), 0);
  return { css: css.replace(/<\//g, ""), problems: [...new Set(problems)].slice(0, 30) };
}
function nextOutside(css: string, from: number, mark: string): number {
  let quote = "";
  for (let at = from; at < css.length; at += 1) { const letter = css[at]; if (quote) { if (letter === quote) quote = ""; } else if (letter === "\"" || letter === "'") quote = letter; else if (letter === mark) return at; }
  return -1;
}
function matching(css: string, open: number): number {
  let depth = 0, quote = "";
  for (let at = open; at < css.length; at += 1) { const letter = css[at]; if (quote) { if (letter === quote) quote = ""; continue; } if (letter === "\"" || letter === "'") quote = letter; else if (letter === "{") depth += 1; else if (letter === "}") { depth -= 1; if (!depth) return at; } }
  return -1;
}
