import { describe, expect, it } from "vitest";
import { resolveSenderForSend, resolveSenderWithRouting, type SenderActor, type SenderDomainRow, type SenderRow, type SenderSnapshot } from "@/lib/communication-senders/resolve";
import {
  CHANNEL_STRATEGIES_ENABLED,
  ROUTING_CHANNEL_HOOKS,
  ROUTING_FIELDS,
  describeRoutingConditions,
  evaluateRoutingRules,
  orderedActiveRules,
  parseRoutingCategories,
  parseRoutingConditions,
  routingChannelEnabled,
  routingRecordView,
  type RoutingContext,
  type RoutingRecordFacts,
  type RoutingRule,
} from "@/lib/communication-senders/routing";
import { SENDER_REFUSAL_MESSAGES } from "@/lib/communication-senders/constants";
import { automationConditionMatches } from "@/lib/server/crm";

// Communications P3 WP-3J: the pure routing rules and their place in the WP-G resolver (spec §14):
// explicit authorised choice -> first matching rule (its sender passes every WP-G check now) -> permitted
// default -> SENDER_REQUIRED. Uses the CRM's real condition matcher (automationConditionMatches).

const matcher = (record: Record<string, unknown>, conditions: Record<string, unknown>) => automationConditionMatches(record, conditions);

const domain = (over: Partial<SenderDomainRow> = {}): SenderDomainRow => ({
  id: "dom-acme", domain: "acme.com", state: "VERIFIED", verifiedForSending: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS",
  associationPresent: true, driftCodes: [], sesTenantState: "ACTIVE", sesTenantSendingStatus: "ENABLED", ...over,
});
const sender = (id: string, over: Partial<SenderRow> = {}): SenderRow => ({
  id, kind: "SHARED", status: "ACTIVE", name: id, address: `${id}@acme.com`, domainId: "dom-acme", ownerUserId: null,
  categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"], replyToAddress: null, ...over,
});
const snapshot = (over: Partial<SenderSnapshot> = {}): SenderSnapshot => ({
  settings: { personalSendersEnabled: false, personalSenderCategories: [] },
  senders: [sender("admissions"), sender("sales"), sender("news"), sender("fallback")],
  permissions: [
    { senderId: "admissions", principalType: "ROLE", principalId: "role-sales" },
    { senderId: "sales", principalType: "ROLE", principalId: "role-sales" },
    { senderId: "news", principalType: "AUTOMATION", principalId: "WORKFLOW" },
    { senderId: "fallback", principalType: "ROLE", principalId: "role-sales" },
    { senderId: "fallback", principalType: "AUTOMATION", principalId: "WORKFLOW" },
  ],
  domains: [domain()],
  defaults: [{ category: "BUSINESS_COMMUNICATION", senderId: "fallback" }, { category: "MARKETING", senderId: "fallback" }],
  confirmedReplyTo: [],
  userLoginAddresses: [],
  ...over,
});
const bob: SenderActor = { kind: "USER", userId: "u-bob", email: "bob@acme.com", roleId: "role-sales", teamIds: ["team-north"], isTenantAdmin: false };
const rule = (id: string, priority: number, over: Partial<RoutingRule> = {}): RoutingRule => ({
  id, version: 1, priority, name: id, channel: "EMAIL", status: "ACTIVE", categories: ["BUSINESS_COMMUNICATION", "MARKETING"],
  conditions: { conditions: [], conditionLogic: "AND" }, senderId: "sales", ...over,
});
const lead = (over: Record<string, unknown> = {}): RoutingRecordFacts => ({ lead: { id: "l1", source: "Website", status: "NEW", ownerId: "u-owner", ...over }, opportunity: null, owner: { id: "u-owner", roleId: "role-sales", teamId: "team-north", department: "Admissions" } });
const context = (records: RoutingRecordFacts[] = [], message: Partial<RoutingContext["message"]> = {}): RoutingContext => ({
  message: { channel: "EMAIL", category: "BUSINESS_COMMUNICATION", entryPoint: "INDIVIDUAL", campaignId: null, automationId: null, purposeKey: null, ...message }, records,
});
const resolve = (input: { rules?: RoutingRule[]; records?: RoutingRecordFacts[]; requestedSenderId?: string | null; actor?: SenderActor; snap?: SenderSnapshot; category?: string; message?: Partial<RoutingContext["message"]> } = {}) => {
  const category = input.category ?? "BUSINESS_COMMUNICATION";
  return resolveSenderWithRouting({
    channel: "EMAIL", category, requestedSenderId: input.requestedSenderId ?? null, actor: input.actor ?? bob, snapshot: input.snap ?? snapshot(),
    routing: { rules: input.rules ?? [], context: context(input.records ?? [], { category, ...input.message }), matcher },
  });
};
const cond = (field: string, operator: string, value?: unknown) => ({ field, operator, ...(value === undefined ? {} : { value }) });

describe("rule conditions: the CRM condition shape, restricted to the routing field list", () => {
  it("accepts the builder's shapes and normalises them", () => {
    expect(parseRoutingConditions([cond("lead.source", "equals", " Website "), cond("owner.teamId", "in", ["t1", "t1", "t2"]), cond("lead.score", "greater_than", "50"), cond("lead.email", "contains_data")], "OR"))
      .toEqual({ ok: true, value: { conditionLogic: "OR", conditions: [
        { field: "lead.source", operator: "equals", value: "Website" },
        { field: "owner.teamId", operator: "in", value: ["t1", "t2"] },
        { field: "lead.score", operator: "greater_than", value: 50 },
        { field: "lead.email", operator: "contains_data" },
      ] } });
    // Sources are offered as a list, so a rule can name several.
    expect(parseRoutingConditions([cond("lead.source", "in", ["Website", "Website", "Walk-in"])])).toMatchObject({ ok: true, value: { conditions: [{ operator: "in", value: ["Website", "Walk-in"] }] } });
    expect(parseRoutingConditions(undefined)).toEqual({ ok: true, value: { conditions: [], conditionLogic: "AND" } });
    expect(parseRoutingConditions([cond("owner.id", "equals", "u1")])).toMatchObject({ ok: true, value: { conditions: [{ value: ["u1"] }] } });
  });

  it("refuses unknown fields, operators, shapes, values and too many conditions", () => {
    const bad: Array<[unknown, unknown?]> = [
      [[cond("lead.password", "equals", "x")]],
      [[cond("tenantId", "equals", "t2")]],
      [[cond("lead.source", "greater_than", "1")]],
      [[cond("lead.email", "in", ["a"])]],
      [[cond("lead.source", "contains", ["a"])]],
      [[cond("lead.source", "in", [])]],
      [[cond("lead.score", "equals", "abc")]],
      [[cond("lead.source", "equals", "")]],
      [[cond("lead.source", "equals", "x".repeat(201))]],
      [[{ ...cond("lead.source", "equals", "a"), extra: 1 }]],
      [[cond("owner.teamId", "in", [])]],
      [Array.from({ length: 21 }, () => cond("lead.source", "equals", "a"))],
      ["not a list"],
      [[], "XOR"],
    ];
    for (const [conditions, logic] of bad) expect(parseRoutingConditions(conditions, logic).ok, JSON.stringify(conditions).slice(0, 80)).toBe(false);
  });

  it("categories are 1-3 tenant categories in canonical order", () => {
    expect(parseRoutingCategories(["MARKETING", "TRANSACTIONAL"])).toEqual(["TRANSACTIONAL", "MARKETING"]);
    for (const bad of [[], ["AUTHENTICATION"], ["SYSTEM"], "MARKETING", null]) expect(parseRoutingCategories(bad)).toBeNull();
  });

  it("the matcher sees only the listed fields (no other column of the record)", () => {
    const view = routingRecordView(context().message, lead({ email: "a@b.c", phone: "+91", notes: "secret" }));
    expect(view.lead).toEqual({ source: "Website", status: "NEW", email: "a@b.c" });
    expect(Object.keys(view)).toEqual(["message", "owner", "lead", "opportunity"]);
    expect(ROUTING_FIELDS.every(field => /^(message|owner|lead|opportunity)\./.test(field.key))).toBe(true);
  });
});

describe("ordering and first match", () => {
  it("rules are checked by priority (ties by id); disabled, archived and other-channel rules are skipped", () => {
    const rules = [rule("c", 30), rule("a", 10, { status: "DISABLED" }), rule("b", 20), rule("w", 5, { channel: "WHATSAPP" }), rule("z", 20)];
    expect(orderedActiveRules(rules, "EMAIL").map(r => r.id)).toEqual(["b", "z", "c"]);
  });

  it("the first matching rule wins, even if a later one also matches", () => {
    const rules = [
      rule("web", 20, { senderId: "admissions", conditions: { conditions: [cond("lead.source", "equals", "Website")], conditionLogic: "AND" } as never }),
      rule("all", 30, { senderId: "sales" }),
      rule("north", 10, { senderId: "sales", conditions: { conditions: [cond("owner.teamId", "in", ["team-south"])], conditionLogic: "AND" } as never }),
    ];
    const result = resolve({ rules, records: [lead()] });
    expect(result.resolution).toMatchObject({ ok: true, sender: { senderId: "admissions", route: "RULE" } });
    expect(result.decision).toEqual({ reason: "RULE_MATCHED", ruleId: "web", ruleVersion: 1 });
    // A lead from elsewhere falls to the catch-all rule.
    expect(resolve({ rules, records: [lead({ source: "Referral" })] }).decision).toMatchObject({ reason: "RULE_MATCHED", ruleId: "all" });
  });

  it("a rule applies only to its kinds of message", () => {
    const rules = [rule("mkt", 10, { categories: ["MARKETING"], senderId: "admissions" })];
    expect(resolve({ rules }).decision).toEqual({ reason: "DEFAULT_NO_MATCH", ruleId: null, ruleVersion: null });
    expect(resolve({ rules, category: "MARKETING" }).decision).toMatchObject({ reason: "RULE_MATCHED", ruleId: "mkt" });
  });

  it("owner, business unit (team department), entry point, campaign and workflow conditions", () => {
    const by = (field: string, operator: string, value: unknown) => [rule("r", 10, { senderId: "admissions", conditions: { conditions: [cond(field, operator, value)], conditionLogic: "AND" } as never })];
    expect(resolve({ rules: by("owner.department", "equals", "admissions"), records: [lead()] }).decision.ruleId).toBe("r");
    expect(resolve({ rules: by("owner.id", "in", ["u-owner"]), records: [lead()] }).decision.ruleId).toBe("r");
    expect(resolve({ rules: by("owner.id", "in", ["u-else"]), records: [lead()] }).decision.ruleId).toBeNull();
    expect(resolve({ rules: by("message.entryPoint", "in", ["BULK", "CAMPAIGN"]), message: { entryPoint: "CAMPAIGN" } }).decision.ruleId).toBe("r");
    expect(resolve({ rules: by("message.entryPoint", "in", ["BULK", "CAMPAIGN"]) }).decision.ruleId).toBeNull();
    expect(resolve({ rules: by("message.campaignId", "in", ["cmp-1"]), message: { campaignId: "cmp-1" } }).decision.ruleId).toBe("r");
    expect(resolve({ rules: by("message.automationId", "in", ["wf-7"]), message: { automationId: "wf-7" } }).decision.ruleId).toBe("r");
    // No record: record conditions don't match (no accidental match on empty values).
    expect(resolve({ rules: by("lead.source", "equals", "Website") }).decision.reason).toBe("DEFAULT_NO_MATCH");
  });

  it("several recipients must land on the same rule; otherwise the send is refused (no silent sender mix)", () => {
    const rules = [rule("web", 10, { senderId: "admissions", conditions: { conditions: [cond("lead.source", "equals", "Website")], conditionLogic: "AND" } as never })];
    expect(resolve({ rules, records: [lead(), lead()] }).decision.ruleId).toBe("web");
    const split = resolve({ rules, records: [lead(), lead({ source: "Referral" })] });
    expect(split.resolution).toEqual({ ok: false, code: "SENDER_ROUTING_AMBIGUOUS", reason: "RECIPIENTS_ROUTE_DIFFERENTLY" });
    expect(split.decision.reason).toBe("RECIPIENTS_ROUTE_DIFFERENTLY");
    expect(SENDER_REFUSAL_MESSAGES.SENDER_ROUTING_AMBIGUOUS).toMatch(/Choose a sender/);
    expect(evaluateRoutingRules(rules, context([lead({ source: "x" }), lead({ source: "y" })]), matcher).kind).toBe("NONE");
  });
});

describe("the resolver order: explicit -> rule -> default -> SENDER_REQUIRED", () => {
  const catchAll = [rule("all", 10, { senderId: "admissions" })];

  it("an explicitly chosen, authorised sender wins over every rule", () => {
    const result = resolve({ rules: catchAll, requestedSenderId: "sales" });
    expect(result.resolution).toMatchObject({ ok: true, sender: { senderId: "sales", route: "EXPLICIT" } });
    expect(result.decision).toEqual({ reason: "EXPLICIT_CHOICE", ruleId: null, ruleVersion: null });
  });

  it("a refused explicit choice is refused: never a rule, never the default", () => {
    expect(resolve({ rules: catchAll, requestedSenderId: "news" }).resolution).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED", senderId: "news" });
    expect(resolve({ rules: catchAll, requestedSenderId: "nope" }).resolution).toEqual({ ok: false, code: "SENDER_NOT_FOUND" });
  });

  it("a rule's sender the actor may not use blocks (SENDER_REQUIRED): never a later rule, never the default", () => {
    const rules = [rule("news-first", 10, { senderId: "news" }), rule("later", 20, { senderId: "sales" })];
    const result = resolve({ rules });
    expect(result.resolution).toEqual({ ok: false, code: "SENDER_REQUIRED", reason: "RULE_SENDER_NOT_PERMITTED", senderId: "news" });
    expect(result.decision).toMatchObject({ reason: "RULE_MATCHED", ruleId: "news-first" });
    // The automation is allowed on that sender: the same rule routes it.
    expect(resolve({ rules, actor: { kind: "AUTOMATION", source: "WORKFLOW" } }).resolution).toMatchObject({ ok: true, sender: { senderId: "news", route: "RULE" } });
  });

  it("a drifted / paused domain on the rule's sender blocks at resolve time (DOMAIN_UNVERIFIED), no fallback", () => {
    const drifted = snapshot({ senders: [sender("admissions", { domainId: "dom-old" }), sender("fallback")], domains: [domain(), domain({ id: "dom-old", domain: "acme.com", state: "DRIFTED", driftCodes: ["DKIM_NOT_SUCCESS"] })] });
    expect(resolve({ rules: catchAll, snap: drifted }).resolution).toEqual({ ok: false, code: "DOMAIN_UNVERIFIED", senderId: "admissions", reason: "DOMAIN_DRIFTED" });
    const paused = snapshot({ domains: [domain({ sesTenantSendingStatus: "DISABLED" })] });
    expect(resolve({ rules: catchAll, snap: paused }).resolution).toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "SES_TENANT_PAUSED" });
  });

  it("a rule sender turned off or not allowed for the category blocks", () => {
    expect(resolve({ rules: catchAll, snap: snapshot({ senders: [sender("admissions", { status: "DISABLED" }), sender("fallback")] }) }).resolution).toMatchObject({ ok: false, code: "SENDER_INACTIVE" });
    expect(resolve({ rules: catchAll, snap: snapshot({ senders: [sender("admissions", { categories: ["TRANSACTIONAL"] }), sender("fallback")] }) }).resolution).toMatchObject({ ok: false, code: "SENDER_CATEGORY_NOT_ALLOWED" });
    expect(resolve({ rules: catchAll, snap: snapshot({ senders: [sender("fallback")] }) }).resolution).toMatchObject({ ok: false, code: "SENDER_INACTIVE", reason: "RULE_SENDER_MISSING" });
  });

  it("no rule matched -> the permitted default (DEFAULT_NO_MATCH); no rules -> DEFAULT_NO_RULES", () => {
    const never = [rule("none", 10, { conditions: { conditions: [cond("lead.source", "equals", "Nowhere")], conditionLogic: "AND" } as never })];
    expect(resolve({ rules: never, records: [lead()] })).toMatchObject({ resolution: { ok: true, sender: { senderId: "fallback", route: "DEFAULT" } }, decision: { reason: "DEFAULT_NO_MATCH" } });
    expect(resolve({})).toMatchObject({ resolution: { ok: true, sender: { senderId: "fallback", route: "DEFAULT" } }, decision: { reason: "DEFAULT_NO_RULES" } });
  });

  it("no rule and no permitted default -> SENDER_REQUIRED with an actionable message", () => {
    expect(resolve({ category: "TRANSACTIONAL" }).resolution).toEqual({ ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" });
    expect(resolve({ actor: { kind: "AUTOMATION", source: "API" } }).resolution).toMatchObject({ ok: false, code: "SENDER_REQUIRED", reason: "DEFAULT_NOT_PERMITTED" });
    expect(SENDER_REFUSAL_MESSAGES.SENDER_REQUIRED).toMatch(/^Choose a sender/);
  });

  it("without routing input the P2 behaviour and result shape are unchanged", () => {
    const plain = resolveSenderForSend({ channel: "EMAIL", category: "BUSINESS_COMMUNICATION", actor: bob, snapshot: snapshot() });
    expect(plain).toEqual({ ok: true, sender: { senderId: "fallback", kind: "SHARED", fromName: "fallback", fromAddress: "fallback@acme.com", replyTo: null, domainId: "dom-acme", domain: "acme.com", route: "DEFAULT" } });
    expect(resolveSenderWithRouting({ channel: "WHATSAPP", category: "MARKETING", actor: bob, snapshot: snapshot() })).toEqual({ resolution: { ok: false, code: "UNSUPPORTED_CHANNEL" }, decision: { reason: null, ruleId: null, ruleVersion: null } });
  });

  it("the trace (preview) shows every rule checked", () => {
    const rules = [rule("a", 10, { conditions: { conditions: [cond("lead.source", "equals", "Referral")], conditionLogic: "AND" } as never }), rule("b", 20, { categories: ["MARKETING"] }), rule("c", 30)];
    const result = resolveSenderWithRouting({ channel: "EMAIL", category: "BUSINESS_COMMUNICATION", actor: bob, snapshot: snapshot(), routing: { rules, context: context([lead()]), matcher } }, { trace: true });
    expect(result.decision.evaluation?.trace.map(t => [t.ruleId, t.categoryMatches, t.matched])).toEqual([["a", true, false], ["b", false, false], ["c", true, true]]);
  });
});

describe("channel hooks (types only)", () => {
  it("only email routing is enabled; WhatsApp/SMS and other campaign strategies are reserved", () => {
    expect(routingChannelEnabled("EMAIL")).toBe(true);
    expect(routingChannelEnabled("WHATSAPP")).toBe(false);
    expect(routingChannelEnabled("SMS")).toBe(false);
    expect(ROUTING_CHANNEL_HOOKS.WHATSAPP.enabled).toBe(false);
    expect(CHANNEL_STRATEGIES_ENABLED).toEqual(["EMAIL"]);
  });

  it("describes conditions in plain words", () => {
    expect(describeRoutingConditions({ conditions: [], conditionLogic: "AND" })).toBe("Every message");
    expect(describeRoutingConditions({ conditions: [{ field: "lead.source", operator: "equals", value: "Website" }, { field: "owner.teamId", operator: "in", value: ["t1"] }], conditionLogic: "OR" }, (_f, v) => (v === "t1" ? "North" : v)))
      .toBe("Lead source is Website or Owner's team is one of North");
  });
});
