// Who or what made a change. Stored at write time in
// AuditLog.metadata.source, Activity."createdSource"/"updatedSource" and Note."updatedSource", so
// the Activity and History tabs can say "Automation: Welcome flow" instead of the stand-in user a
// system write runs under (AuditLog."userId" must be a real user). Client-safe: no server imports.
import { personName } from "@/lib/person-name";

export type ChangeSourceKind =
  | "USER" | "AUTOMATION" | "JOURNEY" | "CAMPAIGN" | "WEB_FORM" | "IMPORT" | "TELEPHONY"
  | "MESSAGE_PROVIDER" | "VOICE_BOT" | "API_KEY" | "APP" | "INBOUND_WEBHOOK" | "SCIM"
  | "ASSIGNMENT_RULE" | "WEBSITE_TRACKING" | "RETENTION" | "DEMO_DATA" | "SYSTEM"
  // MCP (26 Dec 2026). AI_APP: a person, through Claude or ChatGPT. AI_AGENT: an automated agent.
  | "AI_APP" | "AI_AGENT"
  // A person or partner on one of the workspace's portals (30 Dec 2026).
  | "PORTAL"
  // A lead source: a Meta or Google lead form, or an agency (31 Dec 2026).
  | "LEAD_SOURCE";

export type ChangeSource = {
  kind: ChangeSourceKind;
  // The automation, journey, campaign, form, import job, key, app, rule or bot it came from.
  id?: string | null;
  // Its name when the change was made (kept when it is renamed or deleted later).
  label?: string | null;
  botId?: string | null; // VOICE_BOT (wave E shape)
  callId?: string | null; // VOICE_BOT, TELEPHONY
  channel?: string | null; // MESSAGE_PROVIDER
};

export type ChangeActor = { text: string; href: string | null; kind: ChangeSourceKind; isPerson: boolean };

const KINDS = new Set<ChangeSourceKind>([
  "USER", "AUTOMATION", "JOURNEY", "CAMPAIGN", "WEB_FORM", "IMPORT", "TELEPHONY", "MESSAGE_PROVIDER",
  "VOICE_BOT", "API_KEY", "APP", "INBOUND_WEBHOOK", "SCIM", "ASSIGNMENT_RULE", "WEBSITE_TRACKING",
  "RETENTION", "DEMO_DATA", "SYSTEM", "AI_APP", "AI_AGENT", "PORTAL", "LEAD_SOURCE",
]);

// Ids the code uses for writes with no signed-in person: never a "User" row.
const STAND_IN_IDS = new Set(["system", "public-form", "automation-worker"]);

function text(value: unknown, max = 200) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

export function cleanSource(value: unknown): ChangeSource | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!KINDS.has(raw.kind as ChangeSourceKind)) return null;
  const source: ChangeSource = { kind: raw.kind as ChangeSourceKind };
  for (const key of ["id", "label", "botId", "callId", "channel"] as const) {
    if (key in raw) source[key] = text(raw[key]);
  }
  return source;
}

// People act directly, through their API key or through their AI app; everything else is the CRM acting on its own.
export function isSystemSource(source: ChangeSource | null | undefined) {
  return !!source && source.kind !== "USER" && source.kind !== "API_KEY" && source.kind !== "AI_APP";
}

// The value for "updatedBy"/"createdBy"-style user columns: null when no person made the change.
export function userIdForWrite(user: { id: string; changeSource?: ChangeSource | null }) {
  if (isSystemSource(user.changeSource) || STAND_IN_IDS.has(user.id)) return null;
  return user.id;
}

type AuditUser = { apiKeyId?: string | null; isImpersonating?: boolean | null; impersonatedBy?: string | null; changeSource?: ChangeSource | null };

// AuditLog.metadata for a write: the API key or the impersonating platform admin (as before) and
// the source. The one copy of what leads-, opportunities-, activities- and automations-postgres
// each wrote by hand.
export function auditMetadataFor(user: AuditUser) {
  const metadata: Record<string, unknown> = {};
  if (user.apiKeyId) metadata.apiKeyId = user.apiKeyId;
  else if (user.isImpersonating && user.impersonatedBy) metadata.impersonatedBy = user.impersonatedBy;
  const source = cleanSource(user.changeSource);
  if (source) metadata.source = source;
  return Object.keys(metadata).length ? metadata : null;
}

// New and legacy rows. Legacy: metadata.source "FORM" (forms), "distribution_engine" /
// "manual_reassignment" (assignment), diff.source "AUTOMATION", metadata.apiKeyId only.
export function normalizeStoredSource(metadata: unknown, diff?: unknown): ChangeSource | null {
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, any>) : {};
  const changes = diff && typeof diff === "object" ? (diff as Record<string, any>) : {};
  const stored = cleanSource(meta.source);
  if (stored) return stored;
  if (meta.source === "FORM") return { kind: "WEB_FORM", id: null, label: null };
  if (meta.source === "distribution_engine") return { kind: "ASSIGNMENT_RULE", id: text(changes.ruleId), label: null };
  if (changes.source === "AUTOMATION") return { kind: "AUTOMATION", id: text(changes.automationId), label: null };
  if (meta.apiKeyId) return { kind: "API_KEY", id: String(meta.apiKeyId), label: null };
  return null;
}

const PROVIDER_NAMES: Record<string, string> = { plivo: "Plivo", exotel: "Exotel", twilio: "Twilio", knowlarity: "Knowlarity" };

// Calls: "Plivo (call)" when the CRM logs the call, "Plivo (call update)" for later changes.
export function telephonySource(provider: string | null | undefined, phase: "create" | "update", callId?: string | null): ChangeSource {
  const key = String(provider ?? "").toLowerCase();
  const name = PROVIDER_NAMES[key] ?? (key ? key[0].toUpperCase() + key.slice(1) : "Phone system");
  return { kind: "TELEPHONY", label: `${name} (${phase === "create" ? "call" : "call update"})`, callId: callId ?? null };
}

const CHANNEL_NAMES: Record<string, string> = { EMAIL: "Email", WHATSAPP: "WhatsApp", SMS: "SMS" };

export function messageProviderSource(channel: string | null | undefined): ChangeSource {
  const key = String(channel ?? "").toUpperCase();
  return { kind: "MESSAGE_PROVIDER", channel: key || null, label: `${CHANNEL_NAMES[key] ?? "Message"} provider (delivery update)` };
}

type Person = { name?: string | null; email?: string | null } | null | undefined;

const ADMIN_ONLY_KINDS = new Set<ChangeSourceKind>(["API_KEY", "APP", "INBOUND_WEBHOOK", "SCIM", "ASSIGNMENT_RULE", "IMPORT", "AI_AGENT", "LEAD_SOURCE"]);

function named(prefix: string, label: string | null | undefined) {
  return label ? `${prefix}: ${label}` : `${prefix} (deleted)`;
}

function hrefFor(source: ChangeSource): string | null {
  const id = source.id ? encodeURIComponent(source.id) : null;
  switch (source.kind) {
    case "AUTOMATION": return id ? `/dashboard/automations-v2/${id}` : null;
    case "JOURNEY": return "/dashboard/marketing?tab=journeys";
    case "CAMPAIGN": return id ? `/dashboard/marketing/campaigns/${id}` : null;
    case "WEB_FORM": return id ? `/dashboard/forms/${id}` : null;
    case "PORTAL": return id ? `/dashboard/portals/${id}` : null;
    case "VOICE_BOT": return source.botId ?? source.id ? `/dashboard/voice-bots/${encodeURIComponent(String(source.botId ?? source.id))}` : null;
    case "IMPORT":
    case "INBOUND_WEBHOOK": return "/dashboard/settings/integrations";
    case "API_KEY": return "/dashboard/settings/security/api-keys";
    case "APP": return "/dashboard/settings/integrations/marketplace";
    case "SCIM": return "/dashboard/settings/access/provisioning";
    case "LEAD_SOURCE": return "/dashboard/settings/integrations/lead-sources";
    case "ASSIGNMENT_RULE": return "/dashboard/settings/automation/assignment-rules";
    case "AI_AGENT": return "/dashboard/settings/integrations/ai-apps?section=agents";
    default: return null;
  }
}

function sourceText(source: ChangeSource): string {
  switch (source.kind) {
    case "AUTOMATION": return named("Automation", source.label);
    case "JOURNEY": return named("Journey", source.label);
    case "CAMPAIGN": return named("Campaign", source.label);
    case "WEB_FORM": return source.label ? `Web form: ${source.label}` : "Web form";
    case "LEAD_SOURCE": return named("Lead source", source.label);
    case "PORTAL": return source.label ? `Portal: ${source.label}` : "Portal";
    case "IMPORT": return source.label ? `Import: ${source.label}` : "Import";
    case "VOICE_BOT": return named("Voice bot", source.label);
    case "API_KEY": return source.label ? `API key: ${source.label}` : "API key";
    case "APP": return named("App", source.label);
    case "INBOUND_WEBHOOK": return named("Inbound webhook", source.label);
    case "ASSIGNMENT_RULE": return source.label ? `Assignment rule: ${source.label}` : "Assignment rules";
    case "AI_AGENT": return named("AI agent", source.label);
    case "TELEPHONY": return source.label ?? "Phone system (call update)";
    case "MESSAGE_PROVIDER": return source.label ?? "Message provider (delivery update)";
    case "SCIM": return "SCIM";
    case "WEBSITE_TRACKING": return "Website tracking";
    case "RETENTION": return "Data retention policy";
    case "DEMO_DATA": return "Demo data";
    default: return source.label ?? "System";
  }
}

export function describeChangeSource(
  source: ChangeSource | null | undefined,
  person: Person,
  options: { isAdmin?: boolean; impersonator?: Person } = {},
): ChangeActor {
  if (!source || source.kind === "USER") {
    const name = personName(person, "Unknown user");
    const impersonator = personName(options.impersonator, null);
    return { text: impersonator ? `${impersonator} (as ${name})` : name, href: null, kind: "USER", isPerson: true };
  }
  // The person did it; the app they used is named beside them.
  if (source.kind === "AI_APP") return { text: `${personName(person, "Unknown user")} (with ${source.label || "an AI app"})`, href: null, kind: "AI_APP", isPerson: true };
  const href = hrefFor(source);
  const hidden = ADMIN_ONLY_KINDS.has(source.kind) && options.isAdmin === false;
  return { text: sourceText(source), href: hidden ? null : href, kind: source.kind, isPerson: source.kind === "API_KEY" };
}
