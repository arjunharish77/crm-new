import { SENDER_CATEGORIES, isSenderCategory, type SenderCategory } from "./constants";

// Communications P3 WP-3J (P3_PLAN §6.14; spec §14 "Routing"): ordered, versioned tenant routing rules
// for email. Browser-safe and pure: the Tenant Admin screen and the server share the same field list,
// validation and evaluation.
//
// The order a sender is chosen in (resolve.ts resolveSenderWithRouting):
//   1. an explicitly selected sender wins if this actor may use it now; a refused explicit choice is
//      returned as refused and never falls back (WP-G);
//   2. otherwise the FIRST active rule, in priority order, whose categories include the message's and
//      whose conditions match (record attributes, record owner, owner's team / business unit, entry
//      point, campaign, automation). Its sender must pass every WP-G check at resolve time (status,
//      permission for this actor, category, verified and undrifted domain, Reply-To). A refused rule
//      sender blocks the send: it never falls through to a later rule or to the default;
//   3. otherwise the permitted default for the category (WP-G);
//   4. otherwise SENDER_REQUIRED ("choose a sender").
//
// Conditions use the CRM's own condition shape and matcher (ConditionBuilder in the UI,
// automationConditionMatches on the server, injected here as `matcher`), restricted to the fields in
// ROUTING_FIELDS so a rule can only read what this list names.
//
// Channel hooks (P5): WhatsApp and SMS are types only and disabled here and in the database.

// ---------------------------------------------------------------------------------------------
// Channel hooks (types only; P3 accepts EMAIL)
// ---------------------------------------------------------------------------------------------
export const ROUTING_CHANNELS = ["EMAIL", "WHATSAPP", "SMS"] as const;
export type RoutingChannel = (typeof ROUTING_CHANNELS)[number];
/** Which channels may carry routing rules now. WhatsApp and SMS arrive with P4/P5. */
export const ROUTING_CHANNEL_HOOKS: Record<RoutingChannel, { enabled: boolean; note: string }> = {
  EMAIL: { enabled: true, note: "Email routing rules (P3)." },
  WHATSAPP: { enabled: false, note: "Reserved for P5: WhatsApp connections and phone numbers." },
  SMS: { enabled: false, note: "Reserved: SMS connectors." },
};
export function routingChannelEnabled(channel: unknown): channel is "EMAIL" {
  return typeof channel === "string" && (ROUTING_CHANNELS as readonly string[]).includes(channel) && ROUTING_CHANNEL_HOOKS[channel as RoutingChannel].enabled;
}

/** What happens when the routed channel fails. Reserved: only NONE in P3 (no fallback at all). */
export const ROUTING_FALLBACK_POLICIES = ["NONE", "CONFIRMED_FAILURE"] as const;
export type RoutingFallbackPolicy = (typeof ROUTING_FALLBACK_POLICIES)[number];

/** A campaign version's channel strategy (spec §14). Reserved: only EMAIL in P3. */
export const CHANNEL_STRATEGIES = ["EMAIL", "WHATSAPP", "ALL_ELIGIBLE", "PREFERRED_CHANNEL"] as const;
export type ChannelStrategy = (typeof CHANNEL_STRATEGIES)[number];
export const CHANNEL_STRATEGIES_ENABLED: readonly ChannelStrategy[] = ["EMAIL"];

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------
export const ROUTING_RULE_STATUSES = ["ACTIVE", "DISABLED", "ARCHIVED"] as const;
export type RoutingRuleStatus = (typeof ROUTING_RULE_STATUSES)[number];

export const ROUTING_LIMITS = {
  /** Live (active or disabled) rules per workspace and channel. */
  rulesPerChannel: 100,
  conditionsPerRule: 20,
  valuesPerCondition: 50,
  valueLength: 200,
  nameLength: 100,
  descriptionLength: 500,
  /** Priorities are spaced so a rule can be moved without renumbering everything (the service renumbers anyway). */
  priorityStep: 10,
} as const;

export type RoutingCondition = { field: string; operator: string; value?: string | number | boolean | string[] | null };
export type RoutingConditions = { conditions: RoutingCondition[]; conditionLogic: "AND" | "OR" };

export type RoutingRule = {
  id: string;
  version: number;
  priority: number;
  name: string;
  channel: RoutingChannel;
  status: RoutingRuleStatus;
  categories: readonly string[];
  conditions: RoutingConditions;
  senderId: string;
};

/** Why this sender (stored on each message: "routingReason", with the rule id and version for RULE_MATCHED). */
export const ROUTING_REASONS = ["EXPLICIT_CHOICE", "RULE_MATCHED", "DEFAULT_NO_RULES", "DEFAULT_NO_MATCH"] as const;
export type RoutingReason = (typeof ROUTING_REASONS)[number];

export const ROUTING_REASON_LABELS: Record<RoutingReason | "RECIPIENTS_ROUTE_DIFFERENTLY", string> = {
  EXPLICIT_CHOICE: "The sender chosen for this message",
  RULE_MATCHED: "A routing rule matched",
  DEFAULT_NO_RULES: "The default sender (no routing rules)",
  DEFAULT_NO_MATCH: "The default sender (no routing rule matched)",
  RECIPIENTS_ROUTE_DIFFERENTLY: "Recipients match different routing rules",
};

export const ROUTING_AUDIT = {
  CREATED: "COMMUNICATION_ROUTING_RULE_CREATED",
  UPDATED: "COMMUNICATION_ROUTING_RULE_UPDATED",
  ARCHIVED: "COMMUNICATION_ROUTING_RULE_ARCHIVED",
  REORDERED: "COMMUNICATION_ROUTING_RULES_REORDERED",
  /** A sender was archived, so the active rules that pointed at it were turned off (comm-senders.ts archiveSender). */
  DISABLED_BY_SENDER_ARCHIVE: "COMMUNICATION_ROUTING_RULES_DISABLED",
} as const;

// ---------------------------------------------------------------------------------------------
// Fields a rule may test (the only paths the matcher sees)
// ---------------------------------------------------------------------------------------------
export type RoutingFieldType = "text" | "number" | "select";
/** `optionsFrom` names a list the admin screen fills from the workspace (users, teams, roles, campaigns). */
export type RoutingField = {
  key: string;
  label: string;
  group: "Message" | "Record owner" | "Lead" | "Opportunity";
  type: RoutingFieldType;
  options?: ReadonlyArray<{ value: string; label: string }>;
  optionsFrom?: "users" | "teams" | "roles" | "campaigns" | "automations";
};

export const ROUTING_ENTRY_POINT_OPTIONS = [
  { value: "INDIVIDUAL", label: "One email from a record" },
  { value: "BULK", label: "Bulk email" },
  { value: "WORKFLOW", label: "Workflow / automation" },
  { value: "CAMPAIGN", label: "Campaign" },
  { value: "API", label: "API" },
] as const;

export const ROUTING_FIELDS: readonly RoutingField[] = [
  { key: "message.entryPoint", label: "Sent from", group: "Message", type: "select", options: ROUTING_ENTRY_POINT_OPTIONS },
  { key: "message.campaignId", label: "Campaign", group: "Message", type: "select", optionsFrom: "campaigns" },
  { key: "message.automationId", label: "Workflow", group: "Message", type: "select", optionsFrom: "automations" },
  { key: "message.purposeKey", label: "Purpose key", group: "Message", type: "text" },
  { key: "owner.id", label: "Record owner", group: "Record owner", type: "select", optionsFrom: "users" },
  { key: "owner.teamId", label: "Owner's team", group: "Record owner", type: "select", optionsFrom: "teams" },
  { key: "owner.department", label: "Owner's business unit (team department)", group: "Record owner", type: "text" },
  { key: "owner.roleId", label: "Owner's role", group: "Record owner", type: "select", optionsFrom: "roles" },
  { key: "lead.source", label: "Lead source", group: "Lead", type: "text" },
  { key: "lead.status", label: "Lead status", group: "Lead", type: "text" },
  { key: "lead.company", label: "Lead company", group: "Lead", type: "text" },
  { key: "lead.email", label: "Lead email", group: "Lead", type: "text" },
  { key: "lead.tags", label: "Lead tags", group: "Lead", type: "text" },
  { key: "lead.score", label: "Lead score", group: "Lead", type: "number" },
  { key: "opportunity.stageId", label: "Opportunity stage (id)", group: "Opportunity", type: "text" },
  { key: "opportunity.opportunityTypeId", label: "Opportunity type (id)", group: "Opportunity", type: "text" },
  { key: "opportunity.priority", label: "Opportunity priority", group: "Opportunity", type: "select", options: [{ value: "LOW", label: "Low" }, { value: "MEDIUM", label: "Medium" }, { value: "HIGH", label: "High" }] },
  { key: "opportunity.amount", label: "Opportunity amount", group: "Opportunity", type: "number" },
];

const FIELD_BY_KEY = new Map(ROUTING_FIELDS.map(field => [field.key, field]));

/** Operators per field type, the same ones the CRM ConditionBuilder offers for that type. */
const OPERATORS: Record<RoutingFieldType, readonly string[]> = {
  text: ["equals", "not_equals", "contains", "contains_data", "not_contains_data"],
  number: ["equals", "not_equals", "greater_than", "greater_than_or_equal", "less_than", "less_than_or_equal", "contains_data", "not_contains_data"],
  select: ["equals", "not_equals", "in", "not_in", "contains_data", "not_contains_data"],
};
// The screen offers the workspace's sources as a list; a part of the name can still be typed.
const SOURCE = "lead.source";
const NO_VALUE = new Set(["contains_data", "not_contains_data"]);

export type RoutingConditionsError = { ok: false; code: "CONDITIONS_INVALID"; detail: string };

/** Strict validation of a rule's conditions (server and screen). Unknown fields, operators or shapes are refused. */
export function parseRoutingConditions(input: unknown, logicInput?: unknown): { ok: true; value: RoutingConditions } | RoutingConditionsError {
  const fail = (detail: string): RoutingConditionsError => ({ ok: false, code: "CONDITIONS_INVALID", detail });
  const raw = input === undefined || input === null ? [] : input;
  if (!Array.isArray(raw)) return fail("NOT_A_LIST");
  if (raw.length > ROUTING_LIMITS.conditionsPerRule) return fail("TOO_MANY");
  const logic = logicInput === undefined || logicInput === null || logicInput === "" ? "AND" : logicInput;
  if (logic !== "AND" && logic !== "OR") return fail("LOGIC");
  const conditions: RoutingCondition[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return fail("SHAPE");
    const { field, operator, value } = item as Record<string, unknown>;
    const extra = Object.keys(item).filter(key => !["field", "operator", "value"].includes(key));
    if (extra.length) return fail("SHAPE");
    const definition = typeof field === "string" ? FIELD_BY_KEY.get(field) : undefined;
    if (!definition) return fail("FIELD");
    if (typeof operator !== "string" || !(OPERATORS[definition.type].includes(operator) || (definition.key === SOURCE && OPERATORS.select.includes(operator)))) return fail("OPERATOR");
    if (NO_VALUE.has(operator)) {
      conditions.push({ field: definition.key, operator });
      continue;
    }
    const tooLong = (text: string) => text.length > ROUTING_LIMITS.valueLength;
    if (Array.isArray(value)) {
      if (definition.type !== "select" && (definition.key !== SOURCE || operator === "contains")) return fail("VALUE");
      if (!value.length || value.length > ROUTING_LIMITS.valuesPerCondition) return fail("VALUE");
      const values = value.map(entry => (typeof entry === "string" || typeof entry === "number" ? String(entry).trim() : null));
      if (values.some(entry => entry === null || entry === "" || tooLong(entry))) return fail("VALUE");
      conditions.push({ field: definition.key, operator, value: [...new Set(values as string[])] });
      continue;
    }
    if (operator === "in" || operator === "not_in") return fail("VALUE");
    if (definition.type === "number") {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
      if (!Number.isFinite(number)) return fail("VALUE");
      conditions.push({ field: definition.key, operator, value: number });
      continue;
    }
    if (typeof value !== "string" || !value.trim() || tooLong(value.trim())) return fail("VALUE");
    // A single select value is stored as a one-element list (the ConditionBuilder's own shape).
    conditions.push({ field: definition.key, operator, value: definition.type === "select" ? [value.trim()] : value.trim() });
  }
  return { ok: true, value: { conditions, conditionLogic: logic } };
}

/** 1-3 tenant categories (spec §9), in the canonical order. */
export function parseRoutingCategories(input: unknown): SenderCategory[] | null {
  if (!Array.isArray(input) || !input.length || input.length > SENDER_CATEGORIES.length) return null;
  if (!input.every(isSenderCategory)) return null;
  return SENDER_CATEGORIES.filter(category => input.includes(category));
}

// ---------------------------------------------------------------------------------------------
// Context: what one message (and each recipient's record) looks like to the matcher
// ---------------------------------------------------------------------------------------------
export type RoutingOwnerFacts = { id: string; roleId: string | null; teamId: string | null; department: string | null };
export type RoutingRecordFacts = {
  lead: Record<string, unknown> | null;
  opportunity: Record<string, unknown> | null;
  owner: RoutingOwnerFacts | null;
};
export type RoutingMessageFacts = {
  channel: RoutingChannel;
  category: string;
  entryPoint: string | null;
  campaignId: string | null;
  automationId: string | null;
  purposeKey: string | null;
};
/** `records` empty = a message about no record (evaluated once, record fields empty). */
export type RoutingContext = { message: RoutingMessageFacts; records: readonly RoutingRecordFacts[] };

/** Matches one rule's conditions against one record view (the CRM's automationConditionMatches). */
export type RoutingConditionMatcher = (record: Record<string, unknown>, conditions: Record<string, unknown>) => boolean;

/** Only what ROUTING_FIELDS names reaches the matcher (no other column of the record). */
export function routingRecordView(message: RoutingMessageFacts, record: RoutingRecordFacts | null): Record<string, unknown> {
  const pick = (row: Record<string, unknown> | null | undefined, prefix: string) => {
    const out: Record<string, unknown> = {};
    if (!row) return out;
    for (const field of ROUTING_FIELDS) {
      if (!field.key.startsWith(`${prefix}.`)) continue;
      const key = field.key.slice(prefix.length + 1);
      if (row[key] !== undefined) out[key] = row[key];
    }
    return out;
  };
  return {
    message: pick(message as unknown as Record<string, unknown>, "message"),
    owner: pick(record?.owner as unknown as Record<string, unknown> | null, "owner"),
    lead: pick(record?.lead, "lead"),
    opportunity: pick(record?.opportunity, "opportunity"),
  };
}

export type RuleTrace = { ruleId: string; version: number; priority: number; name: string; categoryMatches: boolean; matched: boolean };
export type RoutingEvaluation =
  | { kind: "MATCH"; rule: RoutingRule; trace: RuleTrace[] }
  | { kind: "NONE"; trace: RuleTrace[] }
  | { kind: "NO_RULES"; trace: RuleTrace[] }
  /** A bulk send / campaign chunk whose recipients would be routed to different rules (or some to none). */
  | { kind: "SPLIT"; trace: RuleTrace[] };

/** Active rules of the channel in priority order (ties: id, so the order is total). */
export function orderedActiveRules(rules: readonly RoutingRule[], channel: RoutingChannel): RoutingRule[] {
  return rules.filter(rule => rule.status === "ACTIVE" && rule.channel === channel)
    .slice()
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function firstMatch(rules: readonly RoutingRule[], message: RoutingMessageFacts, record: RoutingRecordFacts | null, matcher: RoutingConditionMatcher, trace?: RuleTrace[]): RoutingRule | null {
  const view = routingRecordView(message, record);
  let found: RoutingRule | null = null;
  for (const rule of rules) {
    const categoryMatches = rule.categories.includes(message.category);
    // The trace (preview) evaluates every rule; sending stops at the first match.
    const matched = categoryMatches && (found === null || !!trace) && matcher(view, rule.conditions as unknown as Record<string, unknown>);
    trace?.push({ ruleId: rule.id, version: rule.version, priority: rule.priority, name: rule.name, categoryMatches, matched });
    if (matched && !found) {
      found = rule;
      if (!trace) break;
    }
  }
  return found;
}

/**
 * The first matching rule for a message. With several recipients (bulk / campaign chunk), every
 * recipient's record is evaluated; they must all land on the same rule (or all on none), otherwise
 * SPLIT (the send is refused and the author chooses a sender: no silent per-recipient sender mix).
 */
export function evaluateRoutingRules(rules: readonly RoutingRule[], context: RoutingContext, matcher: RoutingConditionMatcher, options: { trace?: boolean } = {}): RoutingEvaluation {
  const ordered = orderedActiveRules(rules, context.message.channel);
  if (!ordered.length) return { kind: "NO_RULES", trace: [] };
  const records: ReadonlyArray<RoutingRecordFacts | null> = context.records.length ? context.records : [null];
  const trace: RuleTrace[] = [];
  let chosen: RoutingRule | null | undefined;
  for (let index = 0; index < records.length; index += 1) {
    const rule = firstMatch(ordered, context.message, records[index], matcher, options.trace && index === 0 ? trace : undefined);
    if (chosen === undefined) chosen = rule;
    else if ((chosen?.id ?? null) !== (rule?.id ?? null)) return { kind: "SPLIT", trace };
  }
  return chosen ? { kind: "MATCH", rule: chosen, trace } : { kind: "NONE", trace };
}

/** Plain-language summary of a condition list, for the rule list. */
export function describeRoutingConditions(conditions: RoutingConditions, labelFor?: (field: string, value: string) => string): string {
  if (!conditions.conditions.length) return "Every message";
  const words: Record<string, string> = {
    equals: "is", not_equals: "is not", in: "is one of", not_in: "is not one of", contains: "contains",
    contains_data: "has any value", not_contains_data: "is empty", greater_than: ">", greater_than_or_equal: "≥", less_than: "<", less_than_or_equal: "≤",
  };
  const parts = conditions.conditions.map(condition => {
    const field = FIELD_BY_KEY.get(condition.field);
    const values = Array.isArray(condition.value) ? condition.value : condition.value === undefined || condition.value === null ? [] : [String(condition.value)];
    const shown = values.map(value => (labelFor ? labelFor(condition.field, value) : value)).join(", ");
    return `${field?.label ?? condition.field} ${words[condition.operator] ?? condition.operator}${shown ? ` ${shown}` : ""}`;
  });
  return parts.join(conditions.conditionLogic === "OR" ? " or " : " and ");
}
