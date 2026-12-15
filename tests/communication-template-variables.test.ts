import { describe, expect, it } from "vitest";
import {
  MASKED_VALUE,
  SYSTEM_PLACEHOLDER_PREVIEW,
  TemplateVariableError,
  checkImageUrl,
  checkTemplateText,
  checkTemplateUrl,
  escapeForContext,
  extractTemplateTokens,
  renderTemplateVariables,
  templateVariableListSchema,
  type TemplateVariable,
  type VariableValue,
} from "@/lib/communication-templates/variables";

// P3 WP-3B: the pure variable model (validation, context escaping, masking, fail-closed rendering).

const vars: TemplateVariable[] = [
  { key: "first_name", source: "lead", fieldId: "lead_name", required: false, default: "there" },
  { key: "city", source: "lead", fieldId: "cf_city_1", required: true, default: null },
  { key: "fee", source: "opportunity", fieldId: "opp_amount", required: false },
];

function codeOf(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    return error instanceof TemplateVariableError ? `${error.code}${error.key ? `:${error.key}` : ""}` : `other:${String(error)}`;
  }
  return "no error";
}

describe("variable schema", () => {
  it("accepts a declared list and refuses duplicates, bad keys, extra fields and unsafe defaults", () => {
    expect(templateVariableListSchema.safeParse(vars).success).toBe(true);
    expect(templateVariableListSchema.safeParse([vars[0], vars[0]]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], key: "First" }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], key: "lead.name" }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], extra: true }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], source: "user" }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], default: "{{city}}" }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], default: "a\nb" }]).success).toBe(false);
    expect(templateVariableListSchema.safeParse([{ ...vars[0], fieldId: "x y" }]).success).toBe(false);
  });
});

describe("token extraction and validation", () => {
  it("finds tokens and snippets and flags stray or malformed braces", () => {
    expect(extractTemplateTokens("Hi {{ first_name }}, {{snippet:sig}}")).toEqual({ keys: ["first_name"], snippets: ["sig"], syntaxError: false });
    expect(extractTemplateTokens("Hi {{first_name").syntaxError).toBe(true);
    expect(extractTemplateTokens("Hi {{first_name|friend}}").syntaxError).toBe(true);
    expect(extractTemplateTokens("Hi {{ a b }}").syntaxError).toBe(true);
    expect(extractTemplateTokens("Hi }} there").syntaxError).toBe(true);
  });

  it("refuses unknown variables and placeholders outside allowed places", () => {
    const declared = new Set(["first_name"]);
    const result = checkTemplateText("{{first_name}} {{password}} {{system.unsubscribe_url}} {{snippet:x}}", { location: "subject", declared });
    expect(result.issues.map((issue) => `${issue.code}:${issue.key}`)).toEqual([
      "TEMPLATE_VARIABLE_NOT_ALLOWED:snippet:x",
      "TEMPLATE_VARIABLE_UNKNOWN:password",
      "TEMPLATE_VARIABLE_NOT_ALLOWED:system.unsubscribe_url",
    ]);
    expect(result.used).toEqual(["first_name"]);
    const footer = checkTemplateText("{{system.postal_address}}", { location: "footer", declared, allowSystem: true });
    expect(footer.issues).toEqual([]);
    expect(checkTemplateText("{{reset_link}}", { location: "x", declared }).issues[0].code).toBe("TEMPLATE_VARIABLE_UNKNOWN");
  });
});

describe("links and images", () => {
  it("allows https/http/mailto/tel and variables only in the query", () => {
    expect(checkTemplateUrl("https://example.com/a?ref={{first_name}}")).toEqual({ ok: true });
    expect(checkTemplateUrl("http://example.com")).toEqual({ ok: true, warning: "HTTP_LINK" });
    expect(checkTemplateUrl("mailto:office@example.com?subject={{first_name}}")).toEqual({ ok: true });
    expect(checkTemplateUrl("tel:+919876543210")).toEqual({ ok: true });
    expect(checkTemplateUrl("javascript:alert(1)")).toEqual({ ok: false, code: "TEMPLATE_URL_SCHEME" });
    expect(checkTemplateUrl("data:text/html,<b>x</b>").ok).toBe(false);
    expect(checkTemplateUrl("vbscript:x").ok).toBe(false);
    expect(checkTemplateUrl("https://{{first_name}}.example.com/")).toEqual({ ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" });
    expect(checkTemplateUrl("https://example.com/{{first_name}}")).toEqual({ ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" });
    expect(checkTemplateUrl("{{first_name}}")).toEqual({ ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" });
    expect(checkTemplateUrl("https://user:pw@example.com/")).toEqual({ ok: false, code: "TEMPLATE_URL_INVALID" });
    expect(checkTemplateUrl('https://example.com/"onmouseover=x').ok).toBe(false);
    expect(checkTemplateUrl("{{system.unsubscribe_url}}")).toEqual({ ok: false, code: "TEMPLATE_VARIABLE_URL_POSITION" });
    expect(checkTemplateUrl("{{system.unsubscribe_url}}", { allowSystemLink: true })).toEqual({ ok: true });
  });

  it("images are author-hosted https links only, never with variables (P3-Q6)", () => {
    expect(checkImageUrl("https://cdn.example.com/a.png")).toBe(true);
    expect(checkImageUrl("http://cdn.example.com/a.png")).toBe(false);
    expect(checkImageUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(checkImageUrl("https://cdn.example.com/{{first_name}}.png")).toBe(false);
    expect(checkImageUrl("https://u:p@cdn.example.com/a.png")).toBe(false);
  });
});

describe("renderTemplateVariables", () => {
  const value = (v: string): VariableValue => ({ state: "value", value: v });

  it("HTML-escapes by default and escapes per context", () => {
    const payload = `<script>alert("x")</script>&'`;
    const html = renderTemplateVariables("<p>{{first_name}}</p>", { variables: vars, values: { first_name: value(payload), city: value("c") }, mode: "send" });
    expect(html.output).toBe("<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</p>");
    expect(renderTemplateVariables("https://x.test/?n={{first_name}}", { variables: vars, values: { first_name: value("a b&c=d") }, mode: "send", context: "url_query" }).output).toBe("https://x.test/?n=a%20b%26c%3Dd");
    expect(renderTemplateVariables("{{first_name}}", { variables: vars, values: { first_name: value("x\r\nBcc: evil@x.test") }, mode: "send", context: "header" }).output).toBe("x Bcc: evil@x.test");
    expect(escapeForContext("a b\u0000c", "text")).toBe("a b c");
    expect(escapeForContext('"><img src=x>', "html_attr")).toBe("&quot;&gt;&lt;img src=x&gt;");
  });

  it("never returns a raw token: unknown keys, syntax errors and snippets fail closed", () => {
    expect(codeOf(() => renderTemplateVariables("{{nope}}", { variables: vars, values: {}, mode: "preview" }))).toBe("TEMPLATE_VARIABLE_UNKNOWN:nope");
    expect(codeOf(() => renderTemplateVariables("{{first_name", { variables: vars, values: {}, mode: "preview" }))).toBe("TEMPLATE_VARIABLE_SYNTAX");
    expect(codeOf(() => renderTemplateVariables("{{first_name|x}}", { variables: vars, values: {}, mode: "send" }))).toBe("TEMPLATE_VARIABLE_SYNTAX");
    expect(codeOf(() => renderTemplateVariables("{{snippet:sig}}", { variables: vars, values: {}, mode: "send" }))).toBe("TEMPLATE_VARIABLE_SYNTAX");
    expect(codeOf(() => renderTemplateVariables("{{system.unsubscribe_url}}", { variables: vars, values: {}, mode: "send" }))).toBe("TEMPLATE_VARIABLE_NOT_ALLOWED:system.unsubscribe_url");
  });

  it("a value that looks like a token is printed, not expanded", () => {
    const result = renderTemplateVariables("{{first_name}}", { variables: vars, values: { first_name: value("{{city}}") }, mode: "send", context: "text" });
    expect(result.output).toBe("{{city}}");
  });

  it("masks hidden fields in preview and uses the default or fails closed when sending", () => {
    const preview = renderTemplateVariables("Hi {{first_name}} from {{city}}", { variables: vars, values: { first_name: { state: "hidden" }, city: { state: "hidden" } }, mode: "preview" });
    expect(preview.output).toBe(`Hi ${MASKED_VALUE} from ${MASKED_VALUE}`);
    expect(preview.masked.sort()).toEqual(["city", "first_name"]);
    const send = renderTemplateVariables("Hi {{first_name}}", { variables: vars, values: { first_name: { state: "hidden" } }, mode: "send" });
    expect(send.output).toBe("Hi there");
    expect(send.defaulted).toEqual(["first_name"]);
    expect(codeOf(() => renderTemplateVariables("{{city}}", { variables: vars, values: { city: { state: "hidden" } }, mode: "send" }))).toBe("TEMPLATE_VARIABLE_UNAVAILABLE:city");
    // Hidden + optional + no default still fails closed on send (the reader refused the field).
    expect(codeOf(() => renderTemplateVariables("{{fee}}", { variables: vars, values: { fee: { state: "hidden" } }, mode: "send" }))).toBe("TEMPLATE_VARIABLE_UNAVAILABLE:fee");
  });

  it("applies defaults and required rules for missing values", () => {
    const send = renderTemplateVariables("{{first_name}}|{{fee}}", { variables: vars, values: { first_name: { state: "empty" } }, mode: "send", context: "text" });
    expect(send.output).toBe("there|");
    expect(codeOf(() => renderTemplateVariables("{{city}}", { variables: vars, values: { city: value("   ") }, mode: "send" }))).toBe("TEMPLATE_VARIABLE_MISSING:city");
    const preview = renderTemplateVariables("{{city}}", { variables: vars, values: {}, mode: "preview" });
    expect(preview).toEqual({ output: "", masked: [], defaulted: [], missing: ["city"] });
  });

  it("fills compliance placeholders only where allowed; sending requires real values", () => {
    const preview = renderTemplateVariables("{{system.unsubscribe_url}}", { variables: vars, values: {}, mode: "preview", allowSystem: true, context: "text" });
    expect(preview.output).toBe(SYSTEM_PLACEHOLDER_PREVIEW["system.unsubscribe_url"]);
    expect(codeOf(() => renderTemplateVariables("{{system.postal_address}}", { variables: vars, values: {}, mode: "send", allowSystem: true }))).toBe("TEMPLATE_SYSTEM_PLACEHOLDER_MISSING:system.postal_address");
    const sent = renderTemplateVariables("{{system.postal_address}}", { variables: vars, values: {}, mode: "send", allowSystem: true, system: { "system.postal_address": "1 <Main> St" } });
    expect(sent.output).toBe("1 &lt;Main&gt; St");
  });

  it("is deterministic and bounds very long values", () => {
    const long = "x".repeat(10_000);
    const a = renderTemplateVariables("{{first_name}}", { variables: vars, values: { first_name: value(long) }, mode: "send", context: "text" });
    const b = renderTemplateVariables("{{first_name}}", { variables: vars, values: { first_name: value(long) }, mode: "send", context: "text" });
    expect(a).toEqual(b);
    expect(a.output.length).toBe(2000);
  });
});
