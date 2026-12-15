import { PHONE_TOKEN_ALIASES, PHONE_TOKEN_VARIANTS, escapeToken, renderTokens, withAliases, type TokenEscape } from "@/lib/phone-token-names";
import type { PhoneFormat } from "@/lib/phone-formats";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { phoneTokenSet, recordPhoneTokens } from "@/lib/server/phone-tokens";
import type { TelephonyRequestType } from "@/lib/telephony-config";

export type TelephonyTokenContext = {
  tenantId: string;
  lead: Record<string, any> | null; // with customFields; phone = the dialled number
  opportunity: Record<string, any> | null; // with customFields, stageName, amount
  agent: { userId: string; name: string; email: string; phone: string; agentId: string };
  ownerName: string;
  callerId: string; // team-aware
  callLogId: string; // "" in a dry run
  callbackUrl: string; // the workspace's secret call-update URL, or ""
  connectorApiKey: string; // decrypted; never echoed to a rep
  extra?: Record<string, string>; // e.g. disposition.*, call.providerId
};

const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));

function customFieldText(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(", ");
  return null;
}

export async function buildTelephonyTokens(ctx: TelephonyTokenContext, options: { customerFormat: PhoneFormat; agentFormat: PhoneFormat }): Promise<Record<string, string>> {
  const settings = await getTenantPhoneSettings(ctx.tenantId);
  const tokens: Record<string, string> = await recordPhoneTokens(
    ctx.tenantId,
    { lead: ctx.lead, opportunity: ctx.opportunity, agentPhone: ctx.agent.phone },
    { defaultFormat: options.customerFormat, agentFormat: options.agentFormat },
  );
  // The caller ID is the company's number, so it uses the workspace's display format, not the lead's.
  Object.assign(tokens, phoneTokenSet("callerId", ctx.callerId, { country: settings.defaultPhoneCountry, defaultFormat: settings.phoneDisplayFormat }));
  for (const [object, record] of [["lead", ctx.lead], ["opportunity", ctx.opportunity]] as const) {
    for (const [key, value] of Object.entries(record?.customFields ?? {})) {
      const name = `${object}.${key}`;
      const rendered = customFieldText(value);
      if (rendered !== null && !(name in tokens)) tokens[name] = rendered;
    }
  }
  // Built-in fields go last so a custom field with the same key can't replace them.
  Object.assign(tokens, {
    "lead.id": text(ctx.lead?.id), "lead.name": text(ctx.lead?.name), "lead.email": text(ctx.lead?.email), "lead.status": text(ctx.lead?.status),
    "owner.name": ctx.ownerName,
    "agent.userId": ctx.agent.userId, "agent.id": ctx.agent.agentId, "agent.extension": ctx.agent.agentId, "agent.name": ctx.agent.name, "agent.email": ctx.agent.email,
    "opportunity.id": text(ctx.opportunity?.id), "opportunity.title": text(ctx.opportunity?.title), "opportunity.stage": text(ctx.opportunity?.stageName), "opportunity.amount": text(ctx.opportunity?.amount),
    "call.id": ctx.callLogId, callbackUrl: ctx.callbackUrl, tenantId: ctx.tenantId, "connector.apiKey": ctx.connectorApiKey,
    ...ctx.extra,
  });
  return withAliases(tokens, PHONE_TOKEN_ALIASES.clickToCall);
}

export type ProviderRequestTemplate = { url: string; method: "GET" | "POST"; requestType: TelephonyRequestType; headers: Array<{ key: string; value: string }>; bodyTemplate: string };
export type BuiltProviderRequest = { url: string; method: "GET" | "POST"; headers: Record<string, string>; body: string | undefined; unresolved: string[] };

const longestAliasesFirst = (keys: string[]) => keys.filter((key) => key.startsWith("@")).sort((a, b) => b.length - a.length);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOKEN_SEGMENT = /\{\{[^{}]*\}\}/g;

// TR-M9: "@alias" words in the template become ordinary {{...}} placeholders BEFORE merging, and
// the template is merged once. Merged values (a lead's email such as asha@phonepe.com, a name typed
// into a public form) are therefore never scanned for aliases again. An alias only matches when no
// letter or digit follows it, and never inside an existing {{...}}.
function mergeText(template: string, tokens: Record<string, string>, escape: TokenEscape, unresolved: Set<string>) {
  const aliases = longestAliasesFirst(Object.keys(tokens));
  if (!aliases.length) return renderTokens(template, tokens, { escape, unresolved });
  const scoped: Record<string, string> = { ...tokens };
  const pattern = new RegExp(`(?:${aliases.map(escapeRegExp).join("|")})(?![A-Za-z0-9])`, "g");
  const swap = (text: string) => text.replace(pattern, (alias) => {
    const name = `__alias.${aliases.indexOf(alias)}`;
    scoped[name] = tokens[alias];
    return `{{${name}}}`;
  });
  let prepared = "";
  let last = 0;
  for (const match of template.matchAll(TOKEN_SEGMENT)) {
    prepared += swap(template.slice(last, match.index)) + match[0];
    last = (match.index ?? 0) + match[0].length;
  }
  prepared += swap(template.slice(last));
  return renderTokens(prepared, scoped, { escape, unresolved });
}

// Form and query fields: the template is a JSON object of name -> value, or "a=b&c=d" text. Each
// value is merged without escaping and URLSearchParams encodes it exactly once.
function fieldPairs(template: string, tokens: Record<string, string>, unresolved: Set<string>): Array<[string, string]> {
  const body = template.trim();
  if (!body) return [];
  if (body.startsWith("{")) {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    return Object.entries(parsed).map(([name, value]) => [name, mergeText(String(value ?? ""), tokens, "none", unresolved)]);
  }
  return body.split("&").filter(Boolean).map((pair) => {
    const [name, ...rest] = pair.split("=");
    return [decodeURIComponent(name), mergeText(decodeURIComponent(rest.join("=")), tokens, "none", unresolved)];
  });
}

export function buildProviderRequest(template: ProviderRequestTemplate, tokens: Record<string, string>): BuiltProviderRequest {
  const unresolved = new Set<string>();
  let url = mergeText(template.url, tokens, "url", unresolved);
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (template.requestType === "JSON") {
    headers["Content-Type"] = "application/json";
    body = template.bodyTemplate.trim() ? mergeText(template.bodyTemplate, tokens, "json", unresolved) : undefined;
  } else {
    const pairs = fieldPairs(template.bodyTemplate, tokens, unresolved);
    if (template.requestType === "QUERY") {
      const target = new URL(url);
      for (const [name, value] of pairs) target.searchParams.append(name, value);
      url = target.toString();
    } else {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(pairs).toString();
    }
  }
  for (const header of template.headers) {
    if (header.key) headers[header.key] = escapeToken(mergeText(header.value, tokens, "header", unresolved), "header");
  }
  return { url, method: template.method, headers, body: template.method === "GET" ? undefined : body, unresolved: [...unresolved].sort() };
}

const MASK = "••••••";

function secretForms(secret: string): string[] {
  const forms = [secret, encodeURIComponent(secret), new URLSearchParams([["", secret]]).toString().slice(1), JSON.stringify(secret).slice(1, -1), secret.replace(/[\u0000-\u001f\u007f]/g, "")];
  try {
    forms.push(encodeURI(secret));
    // What new URL(...).toString() makes of an encoded value in the query (it turns ' into %27) or the path.
    const encoded = encodeURIComponent(secret);
    forms.push(new URL(`https://x.invalid/?${encoded}`).search.slice(1), new URL(`https://x.invalid/?${secret}`).search.slice(1), new URL(`https://x.invalid/${secret}`).pathname.slice(1));
  } catch { /* a lone surrogate can't be encoded */ }
  // A JSON body may also carry an URL-encoded copy, and a query string a JSON-escaped one.
  forms.push(JSON.stringify(encodeURIComponent(secret)).slice(1, -1), encodeURIComponent(JSON.stringify(secret).slice(1, -1)));
  // A form cut short by a "#" in the key must not mask unrelated short text.
  return forms.filter((form) => form.length >= Math.min(secret.length, 4));
}

export function maskSecretTokens(request: BuiltProviderRequest, secrets: string[]): BuiltProviderRequest {
  const present = secrets.filter(Boolean);
  // A secret can appear in every form the request builder writes it in, so all of them are hidden:
  // raw, encodeURIComponent (URL and form tokens), URLSearchParams (form and query fields: space as
  // "+", ! ' ( ) ~ percent-encoded), the WHATWG URL serializer (encodeURI-like), JSON-escaped
  // (" and \ in a JSON body) and with control characters stripped (headers).
  const variants = [...new Set(present.flatMap((secret) => secretForms(secret)))].filter(Boolean).sort((a, b) => b.length - a.length);
  const mask = (value: string) => variants.reduce((result, secret) => result.split(secret).join(MASK), value);
  return {
    ...request,
    url: mask(request.url),
    headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, mask(value)])),
    body: request.body === undefined ? undefined : mask(request.body),
  };
}

function walkPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".").map((item) => item.trim()).filter(Boolean)) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!match) return undefined;
    const [, name, indexes] = match;
    if (name) {
      if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
      const record = current as Record<string, unknown>;
      const key = name in record ? name : Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
      if (key === undefined) return undefined;
      current = record[key];
    }
    for (const index of indexes.match(/\d+/g) ?? []) {
      if (!Array.isArray(current)) return undefined;
      current = current[Number(index)];
    }
  }
  return current;
}

// The provider's own call id, read from its click-to-call answer (JSON or a=b&c=d text).
export function readResponseCallId(body: string, path: string): string | null {
  if (!path.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    if (!/^[^=&\s]+=/.test(body.trim())) return null;
    parsed = Object.fromEntries(new URLSearchParams(body.trim()));
  }
  const value = walkPath(parsed, path);
  return typeof value === "string" || typeof value === "number" ? String(value).slice(0, 200) || null : null;
}

function buildSample(): Record<string, string> {
  const sample: Record<string, string> = {
    "lead.id": "lead-id", "lead.name": "Asha Rao", "lead.email": "asha@example.com", "lead.status": "NEW",
    "owner.name": "Meera",
    "agent.userId": "user-id", "agent.id": "201", "agent.extension": "201", "agent.name": "Ravi", "agent.email": "ravi@example.com",
    "opportunity.id": "opportunity-id", "opportunity.title": "MBA Jan", "opportunity.stage": "Counselling", "opportunity.amount": "1",
    "call.id": "call-log-id", "call.providerId": "provider-call-id", callbackUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/setting/token", tenantId: "tenant-id", "connector.apiKey": "api-key",
    "disposition.name": "Interested", "disposition.id": "disposition-id", "disposition.notes": "Call back tomorrow",
  };
  for (const base of ["lead.phone", "owner.phone", "agent.phone", "callerId"]) {
    sample[base] = "+919876543210";
    for (const [variant, format] of Object.entries(PHONE_TOKEN_VARIANTS)) {
      sample[`${base}.${variant}`] = ({ E164: "+919876543210", DASHED: "+91-9876543210", DIGITS: "919876543210", NATIONAL: "9876543210", COUNTRY_CODE: "+91", COUNTRY_CODE_DIGITS: "91", NATIONAL_DIAL: "09876543210" } as Record<string, string>)[format];
    }
  }
  return withAliases(sample, PHONE_TOKEN_ALIASES.clickToCall);
}

// A sample value for every merge field, used to check a template at save time and in the Test tab.
export const TELEPHONY_TOKEN_SAMPLE: Record<string, string> = buildSample();

export function validateProviderTemplate(bodyTemplate: string, requestType: TelephonyRequestType): void {
  if (!bodyTemplate.trim()) return;
  const request = { url: "https://example.com/", method: "POST" as const, headers: [] };
  if (requestType === "JSON") {
    try {
      JSON.parse(buildProviderRequest({ ...request, requestType, bodyTemplate }, TELEPHONY_TOKEN_SAMPLE).body ?? "");
    } catch {
      throw new Error("TELEPHONY_TEMPLATE_INVALID_JSON");
    }
    return;
  }
  try {
    fieldPairs(bodyTemplate, TELEPHONY_TOKEN_SAMPLE, new Set());
    if (bodyTemplate.trim().startsWith("{")) {
      const parsed = JSON.parse(bodyTemplate.replace(/\{\{[^{}]*\}\}/g, "1")) as unknown;
      const ok = !!parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.values(parsed).every((value) => typeof value === "string" || typeof value === "number");
      if (!ok) throw new Error("fields");
    } else if (!bodyTemplate.split("&").filter(Boolean).every((pair) => /^[^=]+=/.test(pair))) {
      throw new Error("fields");
    }
  } catch {
    throw new Error("TELEPHONY_TEMPLATE_INVALID_FIELDS");
  }
}
