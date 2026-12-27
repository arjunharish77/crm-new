// The one naming scheme for phone merge tokens. Client-safe: no phone metadata here;
// values are built on the server (src/lib/server/phone-tokens.ts).
import type { PhoneFormat } from "@/lib/phone-formats";

export const PHONE_TOKEN_VARIANTS = {
  e164: "E164", dashed: "DASHED", digits: "DIGITS", national: "NATIONAL",
  countryCode: "COUNTRY_CODE", countryCodeDigits: "COUNTRY_CODE_DIGITS", nationalDial: "NATIONAL_DIAL",
} as const satisfies Record<string, PhoneFormat>;
export type PhoneTokenVariant = keyof typeof PHONE_TOKEN_VARIANTS;

export type TokenEscape = "none" | "url" | "json" | "header" | "form" | "html";
export function escapeToken(value: string, escape: TokenEscape): string {
  switch (escape) {
    case "url": case "form": return encodeURIComponent(value);
    case "json": return JSON.stringify(value).slice(1, -1);
    case "header": return value.replace(/[\u0000-\u001f\u007f]/g, "");
    case "html": return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    default: return value;
  }
}

const TOKEN = /\{\{\s*([A-Za-z0-9_.-]+)\s*(?:\|([^{}]*))?\}\}/g;
export function renderTokens(text: string, tokens: Record<string, unknown>, options: { escape?: TokenEscape; unresolved?: Set<string> } = {}) {
  return String(text ?? "").replace(TOKEN, (_match, key: string, fallback?: string) => {
    const value = Object.prototype.hasOwnProperty.call(tokens, key) ? tokens[key] : undefined;
    if (value === undefined) options.unresolved?.add(key);
    const resolved = value === undefined || value === null || value === "" ? (fallback ?? "").trim() : String(value);
    return escapeToken(resolved, options.escape ?? "none");
  });
}

const variantAliases = (from: string, to: string): Record<string, string> => ({
  [`${from}E164`]: `${to}.e164`, [`${from}Digits`]: `${to}.digits`, [`${from}National`]: `${to}.national`,
  [`${from}CountryCode`]: `${to}.countryCode`, [`${from}CountryCodeDigits`]: `${to}.countryCodeDigits`, [`${from}NationalDial`]: `${to}.nationalDial`,
});

// alias → canonical token key, for templates written before the one scheme existed.
export const PHONE_TOKEN_ALIASES = {
  externalPush: variantAliases("lead.phone", "lead.phone"),
  messaging: { ...variantAliases("recipient", "recipient"), phone: "recipient.dashed", ...variantAliases("phone", "recipient") },
  clickToCall: {
    "@leadPhone": "lead.phone", "@LeadPhone": "lead.phone", "@phoneNumber": "lead.phone",
    "@agentPhone": "agent.phone", "@AgentNumberWithoutCC": "agent.phone.national",
    "@phone": "lead.phone.dashed", ...variantAliases("@phone", "lead.phone"),
    "@LeadId": "lead.id", "@leadId": "lead.id", "@LeadName": "lead.name", "@leadName": "lead.name",
    "@LeadEmail": "lead.email", "@leadEmail": "lead.email", "@LeadStatus": "lead.status", "@OwnerName": "owner.name",
    "@AgentEmail": "agent.email", "@agentEmail": "agent.email", "@AgentName": "agent.name", "@AgentId": "agent.id", "@AgentExtension": "agent.extension",
    "@CallerId": "callerId", "@CallerIdWithoutCC": "callerId.national",
    "@CallId": "call.id", "@crmCallId": "call.id", "@callSessionId": "call.providerId", "@disposition": "disposition.name",
    "@CallbackUrl": "callbackUrl", "@TenantId": "tenantId",
    "@OpportunityTitle": "opportunity.title", "@OpportunityStage": "opportunity.stage", "@OpportunityAmount": "opportunity.amount",
  },
  templates: { phone: "lead.phone" },
} as const satisfies Record<string, Record<string, string>>;

export function withAliases(tokens: Record<string, string>, aliases: Record<string, string>) {
  const result = { ...tokens };
  for (const [alias, canonical] of Object.entries(aliases)) if (canonical in tokens && !(alias in result)) result[alias] = tokens[canonical];
  return result;
}

export type PhoneTokenContext = "externalPush" | "webhook" | "marketplaceMapping" | "automation" | "clickToCall" | "messaging" | "messageTemplate" | "voiceBot";
type HelpRow = { token: string; description: string; example: string; alias?: boolean };
type CustomPhoneField = { object: "lead" | "opportunity"; key: string; label: string };

const EXAMPLES: Record<PhoneTokenVariant | "base", [string, string]> = {
  base: ["in the format chosen for this setting", "+91-1234567890"],
  e164: ["E.164, no separators", "+911234567890"],
  dashed: ["country code, dash, national number", "+91-1234567890"],
  digits: ["digits only, with country code", "911234567890"],
  national: ["national number only", "1234567890"],
  countryCode: ["country code with plus", "+91"],
  countryCodeDigits: ["country code digits only", "91"],
  nationalDial: ["national number with trunk 0", "01234567890"],
};

function rowsFor(base: string, label: string): HelpRow[] {
  const [baseDescription, baseExample] = EXAMPLES.base;
  return [
    { token: `{{${base}}}`, description: `${label} ${baseDescription}`, example: baseExample },
    ...(Object.keys(PHONE_TOKEN_VARIANTS) as PhoneTokenVariant[]).map(variant => ({
      token: `{{${base}.${variant}}}`, description: `${label}: ${EXAMPLES[variant][0]}`, example: EXAMPLES[variant][1],
    })),
  ];
}

// Non-phone merge fields for the click-to-call request, the disposition push and the Test tab.
export const TELEPHONY_TOKEN_HELP: HelpRow[] = [
  { token: "{{lead.id}}", description: "CRM lead id", example: "3f2a9c1e-..." },
  { token: "{{lead.name}}", description: "Lead name", example: "Demo Student 1" },
  { token: "{{lead.email}}", description: "Lead email", example: "demo.student1@example.com" },
  { token: "{{lead.status}}", description: "Lead status", example: "NEW" },
  { token: "{{owner.name}}", description: "Name of the lead's owner", example: "Meera" },
  { token: "{{agent.userId}}", description: "CRM user id of the rep placing the call", example: "8c1d2b7a-..." },
  { token: "{{agent.id}}", description: "The rep's agent id from Numbers & agents", example: "201" },
  { token: "{{agent.extension}}", description: "The rep's extension (same value as the agent id)", example: "201" },
  { token: "{{agent.name}}", description: "Rep name", example: "Ravi" },
  { token: "{{agent.email}}", description: "Rep email", example: "ravi@example.com" },
  { token: "{{opportunity.id}}", description: "Opportunity id, when the call starts from an opportunity", example: "b41e0f6c-..." },
  { token: "{{opportunity.title}}", description: "Opportunity title", example: "MBA Jan" },
  { token: "{{opportunity.stage}}", description: "Opportunity stage", example: "Counselling" },
  { token: "{{opportunity.amount}}", description: "Opportunity amount", example: "125000" },
  { token: "{{call.id}}", description: "CRM call log id, so the provider can send it back in call updates", example: "7d9e4a20-..." },
  { token: "{{callbackUrl}}", description: "This workspace's secret call-update URL", example: "https://crm.example.com/api/integrations/telephony/webhook/u/..." },
  { token: "{{tenantId}}", description: "Workspace id", example: "tenant-1" },
  { token: "{{connector.apiKey}}", description: "The connector API key saved in settings (never shown to reps)", example: "" },
  { token: "{{lead.<field key>}} / {{opportunity.<field key>}}", description: "Any custom field, by its key", example: "{{lead.city}}" },
];

function aliasRows(aliases: Record<string, string>, braces: boolean): HelpRow[] {
  return Object.entries(aliases).map(([alias, canonical]) => ({
    token: braces ? `{{${alias}}}` : alias, description: `Same as {{${canonical}}}`, example: "", alias: true,
  }));
}

export function phoneTokenHelp(context: PhoneTokenContext, customPhoneFields: CustomPhoneField[] = []): HelpRow[] {
  const custom = (objects: Array<"lead" | "opportunity">) =>
    customPhoneFields.filter(field => objects.includes(field.object)).flatMap(field => rowsFor(`${field.object}.${field.key}`, field.label));
  const lead = rowsFor("lead.phone", "Lead phone");
  const owner = rowsFor("owner.phone", "Owner phone");
  switch (context) {
    case "externalPush": return [...lead, ...custom(["lead", "opportunity"]), ...owner, ...aliasRows(PHONE_TOKEN_ALIASES.externalPush, true)];
    case "webhook": return (Object.keys(PHONE_TOKEN_VARIANTS) as PhoneTokenVariant[]).map(variant => ({
      token: `phoneFormats.${variant}`, description: `Next to each phone: ${EXAMPLES[variant][0]}`, example: EXAMPLES[variant][1],
    }));
    case "marketplaceMapping": return [
      { token: "phone", description: "Lead phone in the format chosen for this mapping", example: EXAMPLES.base[1] },
      ...(Object.keys(PHONE_TOKEN_VARIANTS) as PhoneTokenVariant[]).map(variant => ({ token: `phone.${variant}`, description: `Lead phone: ${EXAMPLES[variant][0]}`, example: EXAMPLES[variant][1] })),
    ];
    case "automation": case "voiceBot": return [...lead, ...custom(["lead", "opportunity"]), ...owner];
    case "clickToCall": return [...lead, ...rowsFor("agent.phone", "Agent phone"), ...owner, ...rowsFor("callerId", "Caller ID"), ...aliasRows(PHONE_TOKEN_ALIASES.clickToCall, false)];
    case "messaging": return [...rowsFor("recipient", "Recipient"), ...aliasRows(PHONE_TOKEN_ALIASES.messaging, true)];
    case "messageTemplate": return [...lead, ...custom(["lead"]), ...owner, ...aliasRows(PHONE_TOKEN_ALIASES.templates, true)];
  }
}
