import { createHash } from "crypto";
import { z } from "zod";
import { stableJson } from "@/lib/communication-campaigns/version";

// Communications P3 WP-3D (P3_PLAN §5 WP-3D, §6.4, §6.5; spec §14 audiences; owner decisions P3-Q9 snapshot
// for one-time campaigns / recurring always dynamic / consent and suppression re-checked at send, P3-Q14 no
// default frequency limit, P3-Q16 existing CRM records only). PURE: no database, no clock, no I/O.
//
// What lives here:
//   - the audience SOURCES an engine campaign may use: a lead list (smart or static), a saved view's LEADS
//     or OPPORTUNITIES tab, a lead filter written with the CRM filter AST, an opportunity filter. Every one
//     of them resolves to existing CRM records (Q16: no external or MANUAL recipients);
//   - the FIELD-PERMISSION check (finding P3-F4 in the brief, P3-F5 in the plan inventory): every field a
//     filter or a personalisation variable reads must be readable by the person checked (the author at
//     freeze, the execution owner at run time). "hidden" = refused, never silently ignored;
//   - the snapshot/dynamic POLICY (Q9) and the canonical, hashed frozen DEFINITION;
//   - the stable EXCLUSION REASONS and the mapping from the WP-H eligibility refusal codes;
//   - the CHUNK BOUNDS the expansion jobs use (memory is bounded by the chunk; nothing loads an audience
//     whole).

// ---------------------------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------------------------
/** Default records read per expansion chunk (plan §6.5 "default chunk 500, configurable"). */
export const AUDIENCE_DEFAULT_CHUNK = 500;
/** Hard ceiling per chunk: the repository page functions refuse more than 1,000 rows per page. */
export const AUDIENCE_MAX_CHUNK = 1000;
export const AUDIENCE_MIN_CHUNK = 1;
/** Records a preview evaluates for its eligibility breakdown (the total count is always exact). */
export const AUDIENCE_PREVIEW_SAMPLE_RECORDS = 200;
/** Masked sample rows a preview returns at most. */
export const AUDIENCE_PREVIEW_MAX_SAMPLES = 5;
/** Entities remembered per address row for the duplicate and consent checks (bounded metadata). */
export const AUDIENCE_MAX_ENTITIES_PER_ADDRESS = 50;
/** Absolute record ceiling for a snapshot (the version's maxRecipients ceiling is 10,000,000). */
export const AUDIENCE_SNAPSHOT_RECORD_CEILING = 10_000_000;
/** Default lease for an expansion or snapshot worker. */
export const AUDIENCE_DEFAULT_LEASE_MS = 120_000;

/** Clamp a requested chunk size into [1, 1000]; anything unusable becomes the default. */
export function boundedChunkSize(requested: unknown): number {
  const n = Math.trunc(Number(requested));
  if (!Number.isFinite(n) || n <= 0) return AUDIENCE_DEFAULT_CHUNK;
  return Math.max(AUDIENCE_MIN_CHUNK, Math.min(AUDIENCE_MAX_CHUNK, n));
}

// ---------------------------------------------------------------------------------------------
// Filter AST (the CRM's one-level group shape: query-filters.ts normalizeFilterGroups)
// ---------------------------------------------------------------------------------------------
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}(\.[A-Za-z0-9_-]{1,64})?$/;
const OPERATOR = /^[a-z_]{1,40}$/;
const MAX_GROUPS = 20;
const MAX_CONDITIONS = 50;
const MAX_VALUE_JSON = 4000;

const filterValue = z.unknown().refine(value => {
  try {
    return JSON.stringify(value ?? null).length <= MAX_VALUE_JSON;
  } catch {
    return false;
  }
}, "Filter value too large");

export const filterConditionSchema = z.object({
  field: z.string().regex(FIELD),
  operator: z.string().regex(OPERATOR).optional(),
  value: filterValue.optional(),
}).strict();

export const filterGroupSchema = z.object({
  logic: z.enum(["AND", "OR"]).optional(),
  conditions: z.array(filterConditionSchema).max(MAX_CONDITIONS),
}).strict();

/** A list of groups (each group's own logic, groups ANDed), as the leads/opportunities list APIs take. */
export const filterAstSchema = z.array(filterGroupSchema).max(MAX_GROUPS)
  .refine(groups => groups.reduce((sum, group) => sum + group.conditions.length, 0) <= MAX_CONDITIONS, "Too many filter conditions");

export type FilterCondition = z.infer<typeof filterConditionSchema>;
export type FilterGroup = z.infer<typeof filterGroupSchema>;
export type FilterAst = FilterGroup[];

/** Every field a filter AST reads, in first-seen order. */
export function filterFields(ast: FilterAst | null | undefined): string[] {
  const seen = new Set<string>();
  for (const group of ast ?? []) for (const condition of group.conditions) if (condition.field) seen.add(condition.field);
  return [...seen];
}

/** Parses stored or client filters into the one-level AST, or null when the shape isn't the CRM's. */
export function parseFilterAst(value: unknown): FilterAst | null {
  let groups: unknown = value;
  if (value === null || value === undefined) groups = [];
  else if (!Array.isArray(value) && typeof value === "object") groups = [value];
  const parsed = filterAstSchema.safeParse(groups);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------------------------
// Sources (Q16: CRM records only)
// ---------------------------------------------------------------------------------------------
const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const AUDIENCE_SOURCE_TYPES = ["LEAD_LIST", "SAVED_VIEW", "FILTER", "OPPORTUNITY"] as const;
export type AudienceSourceType = (typeof AUDIENCE_SOURCE_TYPES)[number];
export type AudienceRecordModule = "LEAD" | "OPPORTUNITY";

export const audienceSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("LEAD_LIST"), leadListId: id }).strict(),
  // A saved view's LEADS tab by default, or its OPPORTUNITIES tab.
  z.object({ type: z.literal("SAVED_VIEW"), savedViewId: id, module: z.enum(["LEADS", "OPPORTUNITIES"]).optional() }).strict(),
  // A lead filter built in the campaign with the CRM filter AST.
  z.object({ type: z.literal("FILTER"), filters: filterAstSchema }).strict(),
  // Opportunities matching a filter (possibly empty = every visible opportunity); the recipient is the
  // linked lead's email (plan §6.4, finding P3-F6).
  z.object({ type: z.literal("OPPORTUNITY"), filters: filterAstSchema }).strict(),
]);
export type AudienceSource = z.infer<typeof audienceSourceSchema>;

/**
 * The source of a WP-3A version's `audience` block ({type, config, policy}). Null when the version has no
 * usable CRM-record audience (MANUAL / external lists are never a source: Q16).
 */
export function sourceFromVersionAudience(audience: { type?: unknown; config?: unknown } | null | undefined): AudienceSource | null {
  if (!audience || typeof audience !== "object") return null;
  const config = (audience.config && typeof audience.config === "object" ? audience.config : {}) as Record<string, unknown>;
  const candidate =
    audience.type === "LEAD_LIST" ? { type: "LEAD_LIST", leadListId: config.leadListId }
    : audience.type === "SAVED_VIEW" ? { type: "SAVED_VIEW", savedViewId: config.savedViewId, ...(config.module ? { module: config.module } : {}) }
    : audience.type === "FILTER" ? { type: "FILTER", filters: config.filters ?? [] }
    : audience.type === "OPPORTUNITY" ? { type: "OPPORTUNITY", filters: config.filters ?? [] }
    : null;
  if (!candidate) return null;
  const parsed = audienceSourceSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function recordModuleForSource(source: AudienceSource): AudienceRecordModule {
  if (source.type === "OPPORTUNITY") return "OPPORTUNITY";
  if (source.type === "SAVED_VIEW" && source.module === "OPPORTUNITIES") return "OPPORTUNITY";
  return "LEAD";
}

// ---------------------------------------------------------------------------------------------
// Field permissions (P3-F4 / plan P3-F5)
// ---------------------------------------------------------------------------------------------
export type FieldAccessMap = { leads: Record<string, string>; opportunities: Record<string, string> };
export type PermissionModule = keyof FieldAccessMap;

/** A field read by an audience, named by the key field permissions are configured on. */
export type AudienceFieldRef = { module: PermissionModule; key: string; use: "filter" | "personalisation" | "address" };

// Filter fields that read another column's permission (statusCategory is derived from status).
const DERIVED_PERMISSION_KEY: Record<PermissionModule, Record<string, string>> = {
  leads: { statusCategory: "status" },
  opportunities: { stageCategory: "stageId" },
};
// Record identity, never a permission-controlled field.
const IDENTITY_FIELDS = new Set(["id"]);

/** The field-permission key a filter field is checked against, or null for record identity. */
export function filterPermissionKey(module: PermissionModule, field: string): string | null {
  if (IDENTITY_FIELDS.has(field)) return null;
  if (field.startsWith("customFields.")) return field.slice("customFields.".length) || field;
  return DERIVED_PERMISSION_KEY[module][field] ?? field;
}

/** Every field an audience reads: its filter fields, the recipient address, and personalisation fields. */
export function audienceFieldRefs(input: {
  module: AudienceRecordModule;
  filters: FilterAst | null;
  personalisation?: ReadonlyArray<{ module: PermissionModule; key: string }>;
}): AudienceFieldRef[] {
  const filterModule: PermissionModule = input.module === "OPPORTUNITY" ? "opportunities" : "leads";
  const refs: AudienceFieldRef[] = [];
  const seen = new Set<string>();
  const add = (ref: AudienceFieldRef) => {
    const key = `${ref.module}:${ref.key}:${ref.use}`;
    if (!seen.has(key)) { seen.add(key); refs.push(ref); }
  };
  // The address is the lead's email (for an opportunity, its linked lead's email).
  add({ module: "leads", key: "email", use: "address" });
  for (const field of filterFields(input.filters)) {
    const key = filterPermissionKey(filterModule, field);
    if (key) add({ module: filterModule, key, use: "filter" });
  }
  for (const field of input.personalisation ?? []) add({ module: field.module, key: field.key, use: "personalisation" });
  return refs;
}

/** The refs the person may NOT read ("hidden"). Empty = allowed. Refused, never ignored. */
export function refusedFields(refs: readonly AudienceFieldRef[], access: FieldAccessMap): AudienceFieldRef[] {
  return refs.filter(ref => access[ref.module]?.[ref.key] === "hidden");
}

/** "module.key" labels for a refusal (field keys are configuration, not record data). */
export function fieldLabels(refs: readonly AudienceFieldRef[]): string[] {
  return [...new Set(refs.map(ref => `${ref.module}.${ref.key}`))];
}

/**
 * Opportunity field permissions can differ per opportunity type (field-permissions.ts typeId scope).
 * True when a record of this type hides a filter or personalisation field on opportunities: that record is
 * excluded with FIELD_NOT_PERMITTED instead of being matched or rendered with a field the owner can't see.
 */
export function recordHidesField(refs: readonly AudienceFieldRef[], typeAccess: Record<string, string>): boolean {
  return refs.some(ref => ref.module === "opportunities" && ref.use !== "address" && typeAccess?.[ref.key] === "hidden");
}

// Legacy body tokens (marketing-communications.ts leadTokens) and the lead fields they print.
const LEGACY_TOKEN_FIELDS: Record<string, string> = {
  name: "name", leadName: "name", email: "email", company: "company", source: "source", status: "status", score: "score",
  phone: "phone", phoneNumber: "phone", mobile: "phone", leadPhone: "phone",
};

/** Lead fields printed by legacy {{tokens}} in a plain subject/body (no template variable schema). */
export function legacyTokenFields(keys: readonly string[]): Array<{ module: PermissionModule; key: string }> {
  const out = new Map<string, { module: PermissionModule; key: string }>();
  for (const key of keys) {
    // Dotted phone-token scheme (phone-token-names.ts): lead.phone, lead.phone.dashed, lead.name, ...
    const name = key.startsWith("lead.") ? key.slice("lead.".length).split(".")[0] : key;
    const field = LEGACY_TOKEN_FIELDS[name] ?? (/^phone/i.test(name) ? "phone" : null);
    if (field) out.set(field, { module: "leads", key: field });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------------------------
// Policy (P3-Q9)
// ---------------------------------------------------------------------------------------------
export type AudiencePolicy = "SNAPSHOT" | "DYNAMIC";

/**
 * Q9: one-time campaigns use a snapshot unless the author chose dynamic; a recurring campaign is ALWAYS
 * dynamic (it re-evaluates filters and consent each run). `forced` records that a requested snapshot was
 * overridden by the recurrence rule.
 */
export function resolveAudiencePolicy(requested: unknown, recurring: boolean): { policy: AudiencePolicy; forced: boolean } {
  const asked: AudiencePolicy = requested === "DYNAMIC" ? "DYNAMIC" : "SNAPSHOT";
  if (recurring) return { policy: "DYNAMIC", forced: asked !== "DYNAMIC" };
  return { policy: asked, forced: false };
}

// ---------------------------------------------------------------------------------------------
// Frozen definition
// ---------------------------------------------------------------------------------------------
export const AUDIENCE_DEFINITION_SCHEMA = 1;

export type FrozenAudienceDefinition = {
  schemaVersion: number;
  source: AudienceSource;
  module: AudienceRecordModule;
  /** The filters as frozen at submit: a smart list's or saved view's filters copied, or the campaign's own. */
  filters: FilterAst | null;
  /** Static list membership is read through the list (snapshot mode freezes the members). */
  staticListId: string | null;
  policy: AudiencePolicy;
  policyForced: boolean;
  purposeKey: string;
  maxRecipients: number | null;
  fields: AudienceFieldRef[];
};

export function audienceDefinitionHash(definition: FrozenAudienceDefinition): string {
  return createHash("sha256").update(stableJson(definition), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------
// Exclusion reasons (spec §14; plan §6.8 dry-run list)
// ---------------------------------------------------------------------------------------------
export const EXCLUSION_REASONS = [
  "NO_EMAIL",            // the record has no email address
  "INVALID_ADDRESS",     // the address doesn't normalize (P1 recipient-hash rules)
  "SUPPRESSED",          // active tenant suppression (hard bounce, complaint, unsubscribe, manual)
  "OPTED_OUT",           // newest applicable consent decision is an opt-out
  "CONSENT_REQUIRED",    // opt-in purpose without recorded consent (Q8)
  "PURPOSE_UNAVAILABLE", // the frozen purpose is unknown or inactive (defensive; the run is held first)
  "DUPLICATE_ADDRESS",   // another record with the same normalized address was chosen for this run
  "FIELD_NOT_PERMITTED", // the record's type hides a field the audience reads (opportunity type scope)
  "NOT_VISIBLE",         // deleted, merged, or outside the execution owner's record access
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

/** Reasons that belong to the address (stored on the per-address recipient row). */
export const ADDRESS_REASONS: readonly ExclusionReason[] = ["SUPPRESSED", "OPTED_OUT", "CONSENT_REQUIRED", "PURPOSE_UNAVAILABLE"];
/** Reasons that belong to one record with no recipient row of its own (stored in the exclusion table). */
export const RECORD_REASONS: readonly ExclusionReason[] = ["NO_EMAIL", "INVALID_ADDRESS", "DUPLICATE_ADDRESS", "FIELD_NOT_PERMITTED", "NOT_VISIBLE"];

/** WP-H refusal code (communication-preferences/eligibility.ts) → the audience reason. */
export function reasonForRefusal(code: string): ExclusionReason {
  switch (code) {
    case "RECIPIENT_INVALID": return "INVALID_ADDRESS";
    case "SUPPRESSED": return "SUPPRESSED";
    case "OPTED_OUT": return "OPTED_OUT";
    // Owner decision 14 Dec 2026: Do not Email is recorded under the existing OPTED_OUT exclusion reason
    // (the 0189 reason constraint is unchanged).
    case "DO_NOT_EMAIL": return "OPTED_OUT";
    case "CONSENT_REQUIRED": return "CONSENT_REQUIRED";
    default: return "PURPOSE_UNAVAILABLE";
  }
}

export function emptyReasonCounts(): Record<ExclusionReason, number> {
  return Object.fromEntries(EXCLUSION_REASONS.map(reason => [reason, 0])) as Record<ExclusionReason, number>;
}

/** Run-level hold reasons the expander may set (never silently truncating, spec §14). */
export const AUDIENCE_HOLD_REASONS = [
  "AUDIENCE_CAP_EXCEEDED",       // more eligible recipients than the approved maxRecipients (re-approval)
  "FIELD_NOT_PERMITTED",         // the execution owner can no longer read a field the audience uses
  "OWNER_INACTIVE",              // the execution owner is deactivated, removed or in another workspace
  "OWNER_FORBIDDEN",             // the execution owner no longer holds "Email campaigns: Manage"
  "PURPOSE_UNAVAILABLE",         // the frozen consent purpose is unknown or inactive
  "AUDIENCE_DEFINITION_MISSING", // the version has no frozen audience definition
  "AUDIENCE_SOURCE_UNAVAILABLE", // the list/view is gone or its filters can't be applied strictly
  "SNAPSHOT_FAILED",             // snapshot mode, and the version's snapshot could not be built
] as const;
export type AudienceHoldReason = (typeof AUDIENCE_HOLD_REASONS)[number];
