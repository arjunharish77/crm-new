import { decodeEntities, encodeAttribute, scanHtml, serializeOpenTag, type HtmlToken } from "@/lib/communication-html/html-scan";
import {
  TemplateVariableError,
  checkTemplateUrl,
  renderTemplateVariables,
  type RenderVariablesOptions,
  type RenderVariablesResult,
} from "@/lib/communication-templates/variables";

// Communications P3 WP-3C: fills template variables into stored, normalized HTML (the rendered
// block document or sanitized custom HTML), escaping each value for the exact place it lands.
// Pure and client-safe. Fails closed (TemplateVariableError) for any token somewhere it may not be.
//
// Where a token may appear, and how its value is escaped:
//   text between tags              -> "html" (HTML-escaped)
//   alt / title / aria-label       -> decoded, value in "text" context, then attribute-encoded
//   a[href], query part only       -> "url_query" (encodeURIComponent), then attribute-encoded
//   a[href] = {{system.unsubscribe_url}} / {{system.preference_url}} exactly
//                                  -> the supplied link, which must itself be an https/http URL
// Anywhere else (src, style, colours, sizes, names, comments, <style>, doctype) -> refused.

const TOKEN_HINT = /\{\{|\}\}/;
const TEXT_ATTRIBUTES = new Set(["alt", "title", "aria-label"]);
const WHOLE_SYSTEM_LINK = /^\{\{\s*(system\.(?:unsubscribe|preference)_url)\s*\}\}$/;

export type HtmlTokenProblem = { code: "TEMPLATE_VARIABLE_NOT_ALLOWED" | "TEMPLATE_VARIABLE_URL_POSITION"; location: string };

type Visitor = {
  text(raw: string): string;
  textAttribute(decoded: string): string;
  hrefQuery(query: string): string;
  systemLink(decoded: string): string;
  problem(problem: HtmlTokenProblem): void;
};

function walk(html: string, visitor: Visitor): string {
  const tokens = scanHtml(html);
  const out: HtmlToken[] = [];
  let index = 0;
  for (const token of tokens) {
    index += 1;
    if (token.type === "text") {
      out.push(TOKEN_HINT.test(token.raw) ? { type: "text", raw: visitor.text(token.raw) } : token);
      continue;
    }
    if (token.type !== "open") {
      // CSS in the renderer's <style> legitimately ends in "}}"; a token always opens with "{{".
      if (/\{\{/.test(token.raw)) visitor.problem({ code: "TEMPLATE_VARIABLE_NOT_ALLOWED", location: `${token.type}[${index}]` });
      out.push(token);
      continue;
    }
    if (!token.attrs.some((attr) => attr.value !== null && TOKEN_HINT.test(attr.value))) {
      out.push(token);
      continue;
    }
    const attrs = token.attrs.map((attr) => {
      if (attr.value === null || !TOKEN_HINT.test(attr.value)) return attr;
      const location = `${token.name}[${index}].${attr.name}`;
      const decoded = decodeEntities(attr.value);
      if (TEXT_ATTRIBUTES.has(attr.name)) return { ...attr, value: encodeAttribute(visitor.textAttribute(decoded)) };
      if (attr.name === "href" && token.name === "a") {
        const trimmed = decoded.trim();
        if (WHOLE_SYSTEM_LINK.test(trimmed)) return { ...attr, value: encodeAttribute(visitor.systemLink(trimmed)) };
        const check = checkTemplateUrl(trimmed);
        const queryAt = trimmed.indexOf("?");
        if (!check.ok || queryAt === -1) {
          visitor.problem({ code: "TEMPLATE_VARIABLE_URL_POSITION", location });
          return attr;
        }
        return { ...attr, value: encodeAttribute(`${trimmed.slice(0, queryAt + 1)}${visitor.hrefQuery(trimmed.slice(queryAt + 1))}`) };
      }
      visitor.problem({ code: "TEMPLATE_VARIABLE_NOT_ALLOWED", location });
      return attr;
    });
    const next = { ...token, attrs };
    out.push({ ...next, raw: serializeOpenTag(next) });
  }
  return out.map((token) => token.raw).join("");
}

/** Where tokens sit somewhere they can't be filled safely. Empty = the HTML is fillable. */
export function findHtmlTokenProblems(html: string): HtmlTokenProblem[] {
  const problems: HtmlTokenProblem[] = [];
  walk(html, {
    text: (raw) => raw,
    textAttribute: (decoded) => decoded,
    hrefQuery: (query) => query,
    systemLink: (decoded) => decoded,
    problem: (problem) => problems.push(problem),
  });
  return problems;
}

/**
 * Fills every token in `html` (a rendered block document or sanitized custom HTML). Same rules as
 * renderTemplateVariables (masking, defaults, required, placeholders), applied per context.
 */
export function applyTemplateVariablesToHtml(html: string, options: Omit<RenderVariablesOptions, "context" | "allowSystem">): RenderVariablesResult {
  const masked = new Set<string>();
  const defaulted = new Set<string>();
  const missing = new Set<string>();
  const render = (text: string, context: "html" | "text" | "url_query") => {
    const result = renderTemplateVariables(text, { ...options, context, allowSystem: true });
    result.masked.forEach((key) => masked.add(key));
    result.defaulted.forEach((key) => defaulted.add(key));
    result.missing.forEach((key) => missing.add(key));
    return result.output;
  };
  const output = walk(String(html ?? ""), {
    text: (raw) => render(raw, "html"),
    textAttribute: (decoded) => render(decoded, "text"),
    hrefQuery: (query) => render(query, "url_query"),
    systemLink: (decoded) => {
      const url = render(decoded, "text").trim();
      const check = checkTemplateUrl(url);
      if (!check.ok || !/^https?:/i.test(url)) throw new TemplateVariableError("TEMPLATE_SYSTEM_PLACEHOLDER_MISSING", decoded.replace(/[{}\s]/g, ""));
      return url;
    },
    problem: (problem) => {
      throw new TemplateVariableError(problem.code === "TEMPLATE_VARIABLE_URL_POSITION" ? "TEMPLATE_VARIABLE_URL_POSITION" : "TEMPLATE_VARIABLE_NOT_ALLOWED");
    },
  });
  return { output, masked: [...masked], defaulted: [...defaulted], missing: [...missing] };
}
