import { z } from "zod";

// Communications P3 WP-3B (P3_PLAN §6.6; spec §9): the template variable model. Client-safe and pure:
// no database, no permission lookup. The server resolves values (masked readers) and passes them in.
//
// Rules:
// - A template declares its variables. Each one has an author-chosen key ([a-z][a-z0-9_]*) bound to a
//   STABLE field ID (standard field id such as "lead_name", or the custom field's FieldDefinition id),
//   so renaming a custom field's key never breaks a template.
// - Text references a variable as {{key}}. No inline fallbacks ({{key|x}}), no expressions. A token
//   that is not declared is an error (TEMPLATE_VARIABLE_UNKNOWN); a malformed brace pair is an error
//   (TEMPLATE_VARIABLE_SYNTAX). Nothing unresolved is ever sent raw.
// - Compliance placeholders ({{system.unsubscribe_url}}, {{system.preference_url}},
//   {{system.postal_address}}) are filled by the send pipeline (P2 WP-H), never from a record, and may
//   only appear where the caller allows them (the footer slot, custom HTML).
// - Escaping depends on where the value lands (VariableContext); HTML escaping is the default.
// - A field the viewer or sender may not read is "hidden": a preview shows MASKED_VALUE; a send uses
//   the declared default or fails closed (TEMPLATE_VARIABLE_UNAVAILABLE). A missing value uses the
//   default; a required variable without one fails (TEMPLATE_VARIABLE_MISSING) when sending.

export const VARIABLE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;
export const FIELD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_TEMPLATE_VARIABLES = 100;
export const MAX_VARIABLE_DEFAULT_LENGTH = 500;
export const MAX_VARIABLE_VALUE_LENGTH = 2000;
/** What a preview shows for a field the viewer may not read. Never the value. */
export const MASKED_VALUE = "•••";

export const VARIABLE_SOURCES = ["lead", "opportunity", "owner", "tenant"] as const;
export type VariableSource = (typeof VARIABLE_SOURCES)[number];

export const SYSTEM_PLACEHOLDERS = ["system.unsubscribe_url", "system.preference_url", "system.postal_address"] as const;
export type SystemPlaceholder = (typeof SYSTEM_PLACEHOLDERS)[number];
/** Preview stand-ins for the compliance placeholders (inert, reserved .invalid host). */
export const SYSTEM_PLACEHOLDER_PREVIEW: Record<SystemPlaceholder, string> = {
  "system.unsubscribe_url": "https://unsubscribe.example.invalid/preview",
  "system.preference_url": "https://preferences.example.invalid/preview",
  "system.postal_address": "[Your workspace postal address]",
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const defaultValue = z
  .string()
  .max(MAX_VARIABLE_DEFAULT_LENGTH)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Defaults can't contain control characters")
  .refine((value) => !/\{\{|\}\}/.test(value), "Defaults can't contain {{ or }}");

export const templateVariableSchema = z
  .object({
    key: z.string().regex(VARIABLE_KEY_PATTERN, "Use lower-case letters, digits and _ (starting with a letter)"),
    source: z.enum(VARIABLE_SOURCES),
    fieldId: z.string().regex(FIELD_ID_PATTERN),
    label: z.string().trim().min(1).max(80).optional(),
    required: z.boolean().default(false),
    default: defaultValue.nullable().optional(),
  })
  .strict();
export type TemplateVariable = z.infer<typeof templateVariableSchema>;

export const templateVariableListSchema = z
  .array(templateVariableSchema)
  .max(MAX_TEMPLATE_VARIABLES)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((variable, index) => {
      if (seen.has(variable.key)) ctx.addIssue({ code: "custom", path: [index, "key"], message: `Variable ${variable.key} is declared twice` });
      seen.add(variable.key);
    });
  });

export type VariableErrorCode =
  | "TEMPLATE_VARIABLE_UNKNOWN"
  | "TEMPLATE_VARIABLE_SYNTAX"
  | "TEMPLATE_VARIABLE_NOT_ALLOWED"
  | "TEMPLATE_VARIABLE_UNAVAILABLE"
  | "TEMPLATE_VARIABLE_MISSING"
  | "TEMPLATE_VARIABLE_URL_POSITION"
  | "TEMPLATE_SYSTEM_PLACEHOLDER_MISSING";

export class TemplateVariableError extends Error {
  constructor(readonly code: VariableErrorCode, readonly key?: string) {
    super(key ? `${code}:${key}` : code);
    this.name = "TemplateVariableError";
  }
}

/** Where a value lands. Each context escapes differently. */
export type VariableContext = "html" | "html_attr" | "text" | "header" | "url_query";

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

/** Values are single-line: control and line-separator characters become spaces. */
function singleLine(value: string) {
  return value.replace(CONTROL, " ");
}

export function escapeForContext(value: string, context: VariableContext): string {
  const clean = singleLine(value).slice(0, MAX_VARIABLE_VALUE_LENGTH);
  switch (context) {
    case "html":
    case "html_attr":
      return escapeHtml(clean);
    case "header":
      return clean.replace(/\s+/g, " ").trim().slice(0, 998);
    case "url_query":
      return encodeURIComponent(clean);
    case "text":
    default:
      return clean;
  }
}

// One token: {{ key }} with an optional dotted system name. Anything else with braces is a syntax error.
const TOKEN = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const SNIPPET = /\{\{\s*snippet:([a-zA-Z0-9_.-]+)\s*\}\}/g;

export type ExtractedTokens = { keys: string[]; snippets: string[]; syntaxError: boolean };

/** Every {{key}} and {{snippet:key}} in a string, and whether a stray or malformed brace remains. */
export function extractTemplateTokens(text: string): ExtractedTokens {
  const source = String(text ?? "");
  const snippets = [...new Set([...source.matchAll(SNIPPET)].map((match) => match[1]))];
  const withoutSnippets = source.replace(SNIPPET, "");
  const keys = [...new Set([...withoutSnippets.matchAll(TOKEN)].map((match) => match[1]))];
  const rest = withoutSnippets.replace(TOKEN, "");
  return { keys, snippets, syntaxError: /\{\{|\}\}/.test(rest) };
}

export function isSystemPlaceholder(key: string): key is SystemPlaceholder {
  return (SYSTEM_PLACEHOLDERS as readonly string[]).includes(key);
}

export type TokenIssue = { code: VariableErrorCode; key?: string; location: string };

/**
 * Validation of one piece of template text: syntax, unknown variables, placeholders where they are
 * not allowed. Snippet references are reported back (the caller checks they exist and expands them).
 */
export function checkTemplateText(
  text: string,
  options: { location: string; declared: ReadonlySet<string>; allowSystem?: boolean; allowSnippets?: boolean },
): { issues: TokenIssue[]; used: string[]; snippets: string[] } {
  const extracted = extractTemplateTokens(text);
  const issues: TokenIssue[] = [];
  if (extracted.syntaxError) issues.push({ code: "TEMPLATE_VARIABLE_SYNTAX", location: options.location });
  if (extracted.snippets.length && !options.allowSnippets) {
    for (const key of extracted.snippets) issues.push({ code: "TEMPLATE_VARIABLE_NOT_ALLOWED", key: `snippet:${key}`, location: options.location });
  }
  const used: string[] = [];
  for (const key of extracted.keys) {
    if (isSystemPlaceholder(key)) {
      if (!options.allowSystem) issues.push({ code: "TEMPLATE_VARIABLE_NOT_ALLOWED", key, location: options.location });
      continue;
    }
    if (!options.declared.has(key)) {
      issues.push({ code: "TEMPLATE_VARIABLE_UNKNOWN", key, location: options.location });
      continue;
    }
    used.push(key);
  }
  return { issues, used, snippets: extracted.snippets };
}

export type UrlCheck = { ok: true; warning?: "HTTP_LINK" } | { ok: false; code: "TEMPLATE_URL_INVALID" | "TEMPLATE_URL_SCHEME" | "TEMPLATE_VARIABLE_URL_POSITION" };

const LINK_SCHEMES = new Set(["https:", "http:", "mailto:", "tel:"]);

/**
 * A link a template author wrote. Allowed schemes: https, http (warning), mailto, tel. Variables may
 * appear only in the query part of an http(s)/mailto link (after the first "?"), never in the scheme,
 * host or path. The whole link may also be exactly one link placeholder ({{system.unsubscribe_url}},
 * {{system.preference_url}}) when `allowSystemLink` is set.
 */
export function checkTemplateUrl(raw: string, options: { allowSystemLink?: boolean } = {}): UrlCheck {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 2048 || /[\s"'<>\\]/.test(value)) return { ok: false, code: "TEMPLATE_URL_INVALID" };
  const whole = value.match(/^\{\{\s*(system\.(?:unsubscribe|preference)_url)\s*\}\}$/);
  if (whole) return options.allowSystemLink ? { ok: true } : { ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" };
  const queryAt = value.indexOf("?");
  const head = queryAt === -1 ? value : value.slice(0, queryAt);
  if (/\{\{|\}\}/.test(head)) return { ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" };
  let parsed: URL;
  try {
    parsed = new URL(value.replace(TOKEN, "x"));
  } catch {
    return { ok: false, code: "TEMPLATE_URL_INVALID" };
  }
  if (!LINK_SCHEMES.has(parsed.protocol)) return { ok: false, code: "TEMPLATE_URL_SCHEME" };
  if (parsed.protocol === "tel:" && queryAt !== -1) return { ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" };
  if ((parsed.protocol === "https:" || parsed.protocol === "http:") && (!parsed.hostname || parsed.username || parsed.password)) {
    return { ok: false, code: "TEMPLATE_URL_INVALID" };
  }
  return parsed.protocol === "http:" ? { ok: true, warning: "HTTP_LINK" } : { ok: true };
}

/**
 * An image address (P3-Q6: author-hosted https links only until the group 5 scanner exists). No
 * variables, no credentials, never fetched by the server.
 */
export function checkImageUrl(raw: string): boolean {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 2048 || /[\s"'<>\\{}]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** The value of one variable for one render, as the server's masked reader resolved it. */
export type VariableValue =
  | { state: "value"; value: string }
  | { state: "empty" }
  /** The viewer or sender may not read this field. The value never reaches this function. */
  | { state: "hidden" };

export type RenderMode = "preview" | "send";

export type RenderVariablesOptions = {
  variables: readonly TemplateVariable[];
  values: Readonly<Record<string, VariableValue | undefined>>;
  mode: RenderMode;
  /** Default: html. */
  context?: VariableContext;
  /** Compliance placeholders allowed here. In send mode their values must be supplied. */
  allowSystem?: boolean;
  system?: Partial<Record<SystemPlaceholder, string>>;
};

export type RenderVariablesResult = {
  output: string;
  /** Keys shown as MASKED_VALUE (preview) or replaced by their default (send) because the field is hidden. */
  masked: string[];
  /** Keys that used their declared default. */
  defaulted: string[];
  /** Preview only: required keys without a value or default (a send would fail). */
  missing: string[];
};

/**
 * Pure. Replaces every {{key}} in `text` with its escaped value. Fails closed: unknown keys, syntax
 * errors and placeholders outside allowed places throw TemplateVariableError, so a raw token is never
 * returned. Snippets must be expanded before this is called.
 */
export function renderTemplateVariables(text: string, options: RenderVariablesOptions): RenderVariablesResult {
  const source = String(text ?? "");
  const context = options.context ?? "html";
  const byKey = new Map(options.variables.map((variable) => [variable.key, variable]));
  const extracted = extractTemplateTokens(source);
  if (extracted.syntaxError || extracted.snippets.length) throw new TemplateVariableError("TEMPLATE_VARIABLE_SYNTAX");
  for (const key of extracted.keys) {
    if (isSystemPlaceholder(key)) {
      if (!options.allowSystem) throw new TemplateVariableError("TEMPLATE_VARIABLE_NOT_ALLOWED", key);
    } else if (!byKey.has(key)) {
      throw new TemplateVariableError("TEMPLATE_VARIABLE_UNKNOWN", key);
    }
  }
  const masked = new Set<string>();
  const defaulted = new Set<string>();
  const missing = new Set<string>();
  const output = source.replace(TOKEN, (_match, key: string) => {
    if (isSystemPlaceholder(key)) {
      const supplied = options.system?.[key];
      if (supplied !== undefined && supplied !== "") return escapeForContext(supplied, context);
      if (options.mode === "send") throw new TemplateVariableError("TEMPLATE_SYSTEM_PLACEHOLDER_MISSING", key);
      return escapeForContext(SYSTEM_PLACEHOLDER_PREVIEW[key], context);
    }
    const variable = byKey.get(key)!;
    const fallback = variable.default ?? "";
    const value = options.values[key] ?? { state: "empty" as const };
    if (value.state === "hidden") {
      masked.add(key);
      if (options.mode === "preview") return escapeForContext(MASKED_VALUE, context);
      if (fallback !== "") {
        defaulted.add(key);
        return escapeForContext(fallback, context);
      }
      throw new TemplateVariableError("TEMPLATE_VARIABLE_UNAVAILABLE", key);
    }
    const resolved = value.state === "value" ? singleLine(String(value.value)).trim() : "";
    if (resolved !== "") return escapeForContext(resolved, context);
    if (fallback !== "") {
      defaulted.add(key);
      return escapeForContext(fallback, context);
    }
    if (variable.required) {
      if (options.mode === "send") throw new TemplateVariableError("TEMPLATE_VARIABLE_MISSING", key);
      missing.add(key);
    }
    return "";
  });
  return { output, masked: [...masked], defaulted: [...defaulted], missing: [...missing] };
}
