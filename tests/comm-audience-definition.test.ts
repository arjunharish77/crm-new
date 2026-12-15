import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADDRESS_REASONS,
  AUDIENCE_DEFAULT_CHUNK,
  AUDIENCE_MAX_CHUNK,
  EXCLUSION_REASONS,
  RECORD_REASONS,
  audienceDefinitionHash,
  audienceFieldRefs,
  audienceSourceSchema,
  boundedChunkSize,
  fieldLabels,
  filterPermissionKey,
  legacyTokenFields,
  parseFilterAst,
  reasonForRefusal,
  recordHidesField,
  recordModuleForSource,
  refusedFields,
  resolveAudiencePolicy,
  sourceFromVersionAudience,
  type FrozenAudienceDefinition,
} from "@/lib/communication-audiences/definition";

// Communications P3 WP-3D: the pure audience rules (field permissions P3-F4, Q9 policy, reasons, bounds).

const open = { leads: {}, opportunities: {} };

describe("field permissions (P3-F4: a filter or personalisation never uses a field the person can't see)", () => {
  it("maps filter fields to their permission keys", () => {
    expect(filterPermissionKey("leads", "customFields.budget")).toBe("budget");
    expect(filterPermissionKey("leads", "statusCategory")).toBe("status");
    expect(filterPermissionKey("opportunities", "stageCategory")).toBe("stageId");
    expect(filterPermissionKey("leads", "id")).toBeNull();
    expect(filterPermissionKey("leads", "source")).toBe("source");
  });

  it("always includes the recipient address (the lead's email), also for opportunity audiences", () => {
    expect(audienceFieldRefs({ module: "LEAD", filters: [] })).toEqual([{ module: "leads", key: "email", use: "address" }]);
    const refs = audienceFieldRefs({ module: "OPPORTUNITY", filters: [{ conditions: [{ field: "amount", operator: "gt", value: 10 }] }] });
    expect(refs).toContainEqual({ module: "leads", key: "email", use: "address" });
    expect(refs).toContainEqual({ module: "opportunities", key: "amount", use: "filter" });
  });

  it("refuses a hidden filter field, a hidden personalisation field and a hidden address — never ignores them", () => {
    const refs = audienceFieldRefs({
      module: "LEAD",
      filters: [{ logic: "OR", conditions: [{ field: "source", operator: "equals", value: "web" }, { field: "customFields.salary", operator: "gt", value: 1 }] }],
      personalisation: [{ module: "leads", key: "company" }, { module: "opportunities", key: "amount" }],
    });
    expect(refusedFields(refs, open)).toEqual([]);
    const hidden = { leads: { salary: "hidden", company: "hidden", source: "readonly" }, opportunities: { amount: "hidden" } };
    expect(fieldLabels(refusedFields(refs, hidden))).toEqual(["leads.salary", "leads.company", "opportunities.amount"]);
    expect(fieldLabels(refusedFields(refs, { leads: { email: "hidden" }, opportunities: {} }))).toEqual(["leads.email"]);
  });

  it("per-record opportunity type scope: a type that hides a used field blocks that record only", () => {
    const refs = audienceFieldRefs({ module: "OPPORTUNITY", filters: [{ conditions: [{ field: "amount", operator: "gt", value: 1 }] }] });
    expect(recordHidesField(refs, { amount: "hidden" })).toBe(true);
    expect(recordHidesField(refs, { title: "hidden" })).toBe(false);
    // The address field is a leads field, never blocked by an opportunity type map.
    expect(recordHidesField(refs, { email: "hidden" })).toBe(false);
  });

  it("legacy body tokens map to the lead fields they print", () => {
    expect(legacyTokenFields(["name", "leadName", "company", "phoneE164", "lead.phone.dashed", "unknown"])).toEqual([
      { module: "leads", key: "name" }, { module: "leads", key: "company" }, { module: "leads", key: "phone" },
    ]);
  });
});

describe("sources (Q16: existing CRM records only)", () => {
  it("accepts lead lists, saved views (leads or opportunities tab), lead filters and opportunity filters", () => {
    for (const source of [
      { type: "LEAD_LIST", leadListId: "l1" },
      { type: "SAVED_VIEW", savedViewId: "v1" },
      { type: "SAVED_VIEW", savedViewId: "v1", module: "OPPORTUNITIES" },
      { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] },
      { type: "OPPORTUNITY", filters: [] },
    ]) expect(audienceSourceSchema.safeParse(source).success).toBe(true);
    expect(recordModuleForSource({ type: "SAVED_VIEW", savedViewId: "v", module: "OPPORTUNITIES" })).toBe("OPPORTUNITY");
    expect(recordModuleForSource({ type: "LEAD_LIST", leadListId: "l" })).toBe("LEAD");
  });

  it("refuses MANUAL / external recipients and unknown fields", () => {
    expect(audienceSourceSchema.safeParse({ type: "MANUAL", recipients: ["a@b.c"] }).success).toBe(false);
    expect(sourceFromVersionAudience({ type: "MANUAL", config: { recipients: ["a@b.c"] } })).toBeNull();
    expect(audienceSourceSchema.safeParse({ type: "LEAD_LIST", leadListId: "l1", tenantId: "x" }).success).toBe(false);
  });

  it("reads WP-3A version audiences", () => {
    expect(sourceFromVersionAudience({ type: "LEAD_LIST", config: { leadListId: "l1" } })).toEqual({ type: "LEAD_LIST", leadListId: "l1" });
    expect(sourceFromVersionAudience({ type: "SAVED_VIEW", config: { savedViewId: "v1" } })).toEqual({ type: "SAVED_VIEW", savedViewId: "v1" });
    expect(sourceFromVersionAudience(null)).toBeNull();
  });

  it("parses the CRM's one-level filter AST and refuses nesting or oversized values", () => {
    expect(parseFilterAst({ logic: "AND", conditions: [{ field: "source", operator: "equals", value: "web" }] })).toHaveLength(1);
    expect(parseFilterAst(null)).toEqual([]);
    expect(parseFilterAst([{ conditions: [{ logic: "OR", conditions: [] }] }])).toBeNull();
    expect(parseFilterAst([{ conditions: [{ field: "source", value: "x".repeat(5000) }] }])).toBeNull();
    expect(parseFilterAst([{ conditions: [{ field: "bad field;drop", value: 1 }] }])).toBeNull();
  });
});

describe("policy (P3-Q9)", () => {
  it("one-time: snapshot by default, dynamic when asked; recurring: always dynamic", () => {
    expect(resolveAudiencePolicy(undefined, false)).toEqual({ policy: "SNAPSHOT", forced: false });
    expect(resolveAudiencePolicy("DYNAMIC", false)).toEqual({ policy: "DYNAMIC", forced: false });
    expect(resolveAudiencePolicy("SNAPSHOT", true)).toEqual({ policy: "DYNAMIC", forced: true });
    expect(resolveAudiencePolicy("DYNAMIC", true)).toEqual({ policy: "DYNAMIC", forced: false });
  });
});

describe("reasons", () => {
  it("covers no email, invalid, suppressed, opted out, consent required, duplicate and field permission", () => {
    for (const reason of ["NO_EMAIL", "INVALID_ADDRESS", "SUPPRESSED", "OPTED_OUT", "CONSENT_REQUIRED", "DUPLICATE_ADDRESS", "FIELD_NOT_PERMITTED"]) {
      expect(EXCLUSION_REASONS).toContain(reason);
    }
    expect(new Set([...ADDRESS_REASONS, ...RECORD_REASONS]).size).toBe(EXCLUSION_REASONS.length);
    expect(ADDRESS_REASONS.filter(reason => RECORD_REASONS.includes(reason))).toEqual([]);
  });

  it("maps every WP-H refusal code", () => {
    expect(reasonForRefusal("RECIPIENT_INVALID")).toBe("INVALID_ADDRESS");
    expect(reasonForRefusal("SUPPRESSED")).toBe("SUPPRESSED");
    expect(reasonForRefusal("OPTED_OUT")).toBe("OPTED_OUT");
    expect(reasonForRefusal("CONSENT_REQUIRED")).toBe("CONSENT_REQUIRED");
    for (const code of ["PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE"]) expect(reasonForRefusal(code)).toBe("PURPOSE_UNAVAILABLE");
  });

  it("migration 0189's exclusion-table check allows exactly the record-level reasons", () => {
    const sql = readFileSync(join(__dirname, "../migrations/0189_communication_campaign_audiences.sql"), "utf8");
    const match = sql.match(/"reason" text not null check \("reason" in \(([^)]*)\)\)/);
    expect(match).toBeTruthy();
    const listed = match![1].split(",").map(item => item.trim().replace(/'/g, ""));
    expect(new Set(listed)).toEqual(new Set(RECORD_REASONS));
  });
});

describe("chunk bounds", () => {
  it("clamps to 1..1000 and defaults to 500", () => {
    expect(boundedChunkSize(undefined)).toBe(AUDIENCE_DEFAULT_CHUNK);
    expect(boundedChunkSize(0)).toBe(AUDIENCE_DEFAULT_CHUNK);
    expect(boundedChunkSize("abc")).toBe(AUDIENCE_DEFAULT_CHUNK);
    expect(boundedChunkSize(1_000_000)).toBe(AUDIENCE_MAX_CHUNK);
    expect(boundedChunkSize(37.9)).toBe(37);
  });
});

describe("frozen definition hash", () => {
  const base: FrozenAudienceDefinition = {
    schemaVersion: 1,
    source: { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] },
    module: "LEAD",
    filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }],
    staticListId: null,
    policy: "SNAPSHOT",
    policyForced: false,
    purposeKey: "newsletter",
    maxRecipients: 1000,
    fields: [{ module: "leads", key: "email", use: "address" }],
  };

  it("is stable across key order and sensitive to material changes", () => {
    const reordered = JSON.parse(JSON.stringify({ fields: base.fields, maxRecipients: 1000, purposeKey: "newsletter", policyForced: false, policy: "SNAPSHOT", staticListId: null, filters: base.filters, module: "LEAD", source: base.source, schemaVersion: 1 }));
    expect(audienceDefinitionHash(reordered)).toBe(audienceDefinitionHash(base));
    expect(audienceDefinitionHash({ ...base, maxRecipients: 1001 })).not.toBe(audienceDefinitionHash(base));
    expect(audienceDefinitionHash({ ...base, policy: "DYNAMIC" })).not.toBe(audienceDefinitionHash(base));
    expect(audienceDefinitionHash({ ...base, filters: [{ conditions: [{ field: "source", operator: "equals", value: "ads" }] }] })).not.toBe(audienceDefinitionHash(base));
    expect(audienceDefinitionHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});
