import { describe, expect, it } from "vitest";
import { automationRouteError } from "@/lib/server/automation-route-errors";
import { stepVariables, WHATSAPP_STEP_PROBLEMS } from "@/lib/whatsapp/automation-step";
import {
  blankRules, blankSettings, defaultNumberFor, defaultValue, idList, MASKED_VALUE, mayStartFrom, numbersFor, pickOpportunity, setupState, shownBlanks, sourceLabel, sourcePermission,
  STANDARD_MERGE_FIELDS, templateOnNumber, templateType, usesOpportunity, valuesFromDefaults, valuesFromPerson, BLANK_SOURCE,
} from "@/lib/whatsapp/blanks";
import { CAMPAIGN_HOLDS, WhatsAppCampaignError } from "@/lib/whatsapp/campaigns";

// A template with a heading blank, two body blanks and a link ending.
const components = [
  { type: "HEADER", format: "TEXT", text: "About {{1}}" }, { type: "BODY", text: "Hi {{1}}, your counsellor is {{2}}." },
  { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://example.edu/{{1}}" }] },
];
const values = { "lead.firstName": "Asha", "lead.fee": "45,000", "owner.name": "Nikhil Rao", "opportunity.title": "MBA 2027", "sender.name": "Meera", "workspace.name": "Smoke School" };
const none = new Set<string>();

describe("a template's blanks: defaults, fallback and the lock (W12)", () => {
  it("knows the sources a blank can read, and nothing else", () => {
    for (const source of ["none", "text", "lead.name", "lead.course_interest", "opportunity.title", "opportunity.fee_plan", "owner.email", "sender.firstName", "workspace.name"]) expect(BLANK_SOURCE.test(source)).toBe(true);
    for (const source of ["", "tenant.secret", "workspace.plan", "lead.", "lead.a b", "user.password", "opportunity", "LEAD.name"]) expect(BLANK_SOURCE.test(source)).toBe(false);
    expect(STANDARD_MERGE_FIELDS.every((field) => BLANK_SOURCE.test(field.source))).toBe(true);
    expect(new Set(STANDARD_MERGE_FIELDS.map((field) => field.group))).toEqual(new Set(["Lead", "Opportunity", "Lead's owner", "Sender", "Workspace"]));
    expect([sourceLabel("lead.firstName"), sourceLabel("lead.course", new Map([["lead.course", "Course"]])), sourceLabel("lead.gone"), sourceLabel("opportunity.gone")]).toEqual(["Lead's first name", "Course", "A lead field", "An opportunity field"]);
  });

  it("reads saved settings tolerantly", () => {
    expect(blankSettings({
      a: { source: "lead.name", fallback: " there ", editable: false, extra: 1 }, b: { source: "text", value: 7, fallback: "x" }, c: { source: "tenant.secret" }, d: null, e: { source: "none", editable: true }, f: { source: "owner.name", fallback: "  " },
    })).toEqual({ a: { source: "lead.name", fallback: " there ", editable: false }, b: { source: "text", value: "7" }, e: { source: "none", editable: true }, f: { source: "owner.name" } });
    for (const raw of [null, undefined, [], "x", 3]) expect(blankSettings(raw)).toEqual({});
  });

  it("a blank saved in the new screen is locked unless its switch is on; one with nothing set needs set-up", () => {
    const template = { components, legacyBlanks: false, variables: {
      "header.1": { source: "text", value: "fees", editable: false }, "body.1": { source: "lead.firstName", fallback: "there", editable: false }, "body.2": { source: "none", editable: true },
    } };
    const rules = blankRules(template);
    expect(rules.map((rule) => [rule.key, rule.source, rule.editable, rule.hasDefault, rule.ready, rule.oldRule])).toEqual([
      ["header.1", "text", false, true, true, false], ["body.1", "lead.firstName", false, true, true, false], ["body.2", "none", true, false, true, false], ["button.0", "none", false, false, false, false],
    ]);
    expect(rules.every((rule) => rule.kind === "text")).toBe(true);
    expect(setupState(template)).toBe("NEEDS_SETUP");
    expect(setupState({ ...template, variables: { ...template.variables, "button.0": { source: "text", value: "apply", editable: false } } })).toBe("READY");
    // Fixed words that are empty are no default.
    expect(setupState({ ...template, variables: { ...template.variables, "button.0": { source: "text", value: "  ", editable: false } } })).toBe("NEEDS_SETUP");
    expect(setupState({ components: [{ type: "BODY", text: "No blanks" }], variables: {}, legacyBlanks: false })).toBe("READY");
  });

  it("carries a template from before locks over unchanged: matched blanks stay changeable, unmatched ones are typed", () => {
    const old = { components, legacyBlanks: true, variables: { "body.1": { source: "lead.firstName" } } };
    expect(blankRules(old).map((rule) => [rule.key, rule.editable, rule.hasDefault, rule.ready, rule.oldRule])).toEqual([
      ["header.1", true, false, true, true], ["body.1", true, true, true, true], ["body.2", true, false, true, true], ["button.0", true, false, true, true],
    ]);
    expect(setupState(old)).toBe("OLD_RULE");
    // Saved once by an admin: a blank that was left out now needs set-up; an old-style entry keeps its rule.
    const saved = { ...old, legacyBlanks: false };
    expect(blankRules(saved).map((rule) => [rule.key, rule.editable, rule.ready])).toEqual([["header.1", false, false], ["body.1", true, true], ["body.2", false, false], ["button.0", false, false]]);
    expect(setupState(saved)).toBe("NEEDS_SETUP");
    // A template that is new after the release never had the old rule.
    expect(setupState({ components, variables: {} })).toBe("NEEDS_SETUP");
  });

  it("fills a default from fixed words, a field, or the fallback when the field is empty", () => {
    expect(defaultValue({ source: "text", value: " fees\n2027 ", fallback: "" }, values)).toBe("fees 2027");
    expect(defaultValue({ source: "lead.firstName", value: "", fallback: "there" }, values)).toBe("Asha");
    expect(defaultValue({ source: "lead.city", value: "", fallback: "your city" }, values)).toBe("your city");
    expect(defaultValue({ source: "lead.city", value: "", fallback: "" }, values)).toBe("");
    expect(defaultValue({ source: "none", value: "ignored", fallback: "ignored" }, values)).toBe("");
  });

  const template = { components, legacyBlanks: false, variables: {
    "header.1": { source: "opportunity.title", fallback: "your course", editable: false }, "body.1": { source: "lead.firstName", fallback: "there", editable: false },
    "body.2": { source: "owner.name", editable: true }, "button.0": { source: "lead.fee", editable: false },
  } };
  const rules = blankRules(template);

  it("shows a person each blank: locked ones filled, a hidden field as a placeholder or left empty", () => {
    expect(shownBlanks(rules, values, none)).toMatchObject([
      { key: "header.1", editable: false, masked: false, value: "MBA 2027" }, { key: "body.1", editable: false, masked: false, value: "Asha" },
      { key: "body.2", editable: true, masked: false, value: "Nikhil Rao" }, { key: "button.0", editable: false, masked: false, value: "45,000" },
    ]);
    const hidden = new Set(["lead.fee", "owner.name"]);
    const shown = shownBlanks(rules, values, hidden);
    // Locked and hidden: a placeholder, never the value. Open and hidden: empty, for the person to type.
    expect([shown[3], shown[2]]).toMatchObject([{ key: "button.0", editable: false, masked: true, value: MASKED_VALUE }, { key: "body.2", editable: true, masked: false, value: "" }]);
    expect(JSON.stringify(shown)).not.toContain("45,000");
    expect(JSON.stringify(shown)).not.toContain("Nikhil");
  });

  it("sends locked blanks with their defaults and open ones with what the person typed", () => {
    expect(valuesFromPerson(rules, values, none, { "body.2": "  Meera \n" })).toMatchObject({ values: { "header.1": "MBA 2027", "body.1": "Asha", "body.2": "Meera", "button.0": "45,000" } });
    // Nothing sent for an open blank is an empty blank. The values they were shown, sent back unchanged: fine.
    expect(valuesFromPerson(rules, values, none, {})).toEqual({ refusal: "FIELDS_REQUIRED", key: "body.2" });
    expect("values" in valuesFromPerson(rules, values, none, { "header.1": "MBA 2027", "body.1": "Asha", "body.2": "Nikhil Rao", "button.0": "45,000" })).toBe(true);
  });

  it("refuses a forged value for a locked blank instead of quietly replacing it", () => {
    expect(valuesFromPerson(rules, values, none, { "body.1": "Boss", "body.2": "Meera" })).toEqual({ refusal: "BLANK_LOCKED", key: "body.1" });
    expect(valuesFromPerson(rules, values, none, { "body.2": "Meera", "button.0": "1" })).toEqual({ refusal: "BLANK_LOCKED", key: "button.0" });
  });

  it("never lets a hidden value be found by trying", () => {
    const hidden = new Set(["lead.fee"]);
    // The placeholder they were shown is accepted and the real value goes out.
    expect(valuesFromPerson(rules, values, hidden, { "button.0": MASKED_VALUE, "body.2": "Meera" })).toMatchObject({ values: { "header.1": "MBA 2027", "body.1": "Asha", "body.2": "Meera", "button.0": "45,000" } });
    // A guess is refused whether it is right or wrong, so the answer says nothing about the value.
    expect(valuesFromPerson(rules, values, hidden, { "button.0": "45,000", "body.2": "Meera" })).toEqual({ refusal: "BLANK_LOCKED", key: "button.0" });
    expect(valuesFromPerson(rules, values, hidden, { "button.0": "44,000", "body.2": "Meera" })).toEqual({ refusal: "BLANK_LOCKED", key: "button.0" });
    // An open blank whose default is hidden must be typed: the hidden default is not used behind the person's back.
    expect(valuesFromPerson(rules, values, new Set(["owner.name"]), {})).toEqual({ refusal: "FIELDS_REQUIRED", key: "body.2" });
  });

  it("refuses an empty blank and a template that isn't set up", () => {
    expect(valuesFromPerson(rules, values, none, { "body.2": " " })).toEqual({ refusal: "FIELDS_REQUIRED", key: "body.2" });
    expect(valuesFromPerson(rules, { ...values, "lead.fee": "" }, none, { "body.2": "Meera" })).toEqual({ refusal: "BLANK_EMPTY", key: "button.0" });
    // The fallback stands in for an empty field.
    expect(valuesFromPerson(rules, { ...values, "lead.firstName": "", "opportunity.title": "" }, none, { "body.2": "Meera" })).toMatchObject({ values: { "header.1": "your course", "body.1": "there", "body.2": "Meera", "button.0": "45,000" } });
    const unset = blankRules({ components, legacyBlanks: false, variables: { "body.1": { source: "lead.firstName", editable: false } } });
    expect(valuesFromPerson(unset, values, none, { "header.1": "x", "body.2": "y", "button.0": "z" })).toEqual({ refusal: "TEMPLATE_NOT_SET_UP", key: "header.1" });
  });

  it("an old-rule blank behaves as before: prefilled, changeable, and required", () => {
    const old = blankRules({ components: [{ type: "BODY", text: "Hi {{1}}, this is {{2}}." }], legacyBlanks: true, variables: { "body.1": { source: "lead.firstName" } } });
    expect(shownBlanks(old, values, none).map((blank) => [blank.editable, blank.value])).toEqual([[true, "Asha"], [true, ""]]);
    expect(valuesFromPerson(old, values, none, { "body.1": "Priya" })).toEqual({ refusal: "FIELDS_REQUIRED", key: "body.2" });
    expect(valuesFromPerson(old, values, none, { "body.1": "Priya", "body.2": "Nikhil" })).toMatchObject({ values: { "body.1": "Priya", "body.2": "Nikhil" } });
    // A field hidden from the person stays empty for them to fill in.
    expect(shownBlanks(old, values, new Set(["lead.firstName"]))[0]).toMatchObject({ key: "body.1", editable: true, masked: false, value: "" });
  });

  it("campaigns and automations use every blank's default, whatever its switch says", () => {
    expect(valuesFromDefaults(rules, values)).toEqual({ "header.1": "MBA 2027", "body.1": "Asha", "body.2": "Nikhil Rao", "button.0": "45,000" });
    expect(valuesFromDefaults(rules, {})).toEqual({ "header.1": "your course", "body.1": "there", "body.2": "", "button.0": "" });
    // An automation step's own choices are read the same way, with their fallback.
    const step = blankRules({ components: [{ type: "BODY", text: "Hi {{1}}, about {{2}}" }], legacyBlanks: false, variables: stepVariables({ variables: { "body.1": { source: "sender.name", fallback: "your counsellor" }, "body.2": { source: "opportunity.title" }, x: { source: "tenant.secret" } } }) });
    expect(valuesFromDefaults(step, { "opportunity.title": "MBA 2027" })).toEqual({ "body.1": "your counsellor", "body.2": "MBA 2027" });
  });

  it("knows whose permission hides a source", () => {
    expect([sourcePermission("lead.firstName"), sourcePermission("lead.fee"), sourcePermission("owner.phone"), sourcePermission("opportunity.stage"), sourcePermission("opportunity.type"), sourcePermission("opportunity.fee_plan")]).toEqual([
      { module: "leads", field: "name" }, { module: "leads", field: "fee" }, { module: "leads", field: "ownerId" }, { module: "opportunities", field: "stageId" }, { module: "opportunities", field: "opportunityTypeId" }, { module: "opportunities", field: "fee_plan" },
    ]);
    expect([sourcePermission("sender.name"), sourcePermission("workspace.name"), sourcePermission("text")]).toEqual([null, null, null]);
  });
});

describe("which opportunity a blank reads (W13)", () => {
  it("only matters to a template that reads one", () => {
    expect([usesOpportunity(["lead.name", "opportunity.title"]), usesOpportunity(["lead.name", "text", "owner.name"]), usesOpportunity([])]).toEqual([true, false, false]);
  });
  it("uses the opportunity the message is about; else the only open one; a person chooses among several; a campaign takes the latest", () => {
    expect(pickOpportunity({ open: ["a", "b"], given: "z", who: "person" })).toEqual({ id: "z", mustChoose: false });
    expect(pickOpportunity({ open: [], who: "person" })).toEqual({ id: null, mustChoose: false });
    expect(pickOpportunity({ open: ["a"], who: "person" })).toEqual({ id: "a", mustChoose: false });
    expect(pickOpportunity({ open: ["a", "b"], who: "person" })).toEqual({ id: null, mustChoose: true });
    expect(pickOpportunity({ open: ["a", "b"], given: "b", who: "person" })).toEqual({ id: "b", mustChoose: false });
    // `open` comes with the one changed most recently first.
    expect(pickOpportunity({ open: ["newest", "older"], who: "system" })).toEqual({ id: "newest", mustChoose: false });
    expect(pickOpportunity({ open: [], who: "system" })).toEqual({ id: null, mustChoose: false });
    expect(pickOpportunity({ open: ["a", "b"], given: "run", who: "system" })).toEqual({ id: "run", mustChoose: false });
  });
});

describe("templates per number (W14)", () => {
  const first = { id: "n1", connectionId: "c1" }, second = { id: "n2", connectionId: "c1" }, other = { id: "n3", connectionId: "c2" };
  it("starts on every number of its account, and can be limited to some", () => {
    expect([first, second, other].map((number) => templateOnNumber({ connectionId: "c1", numberIds: null }, number))).toEqual([true, true, false]);
    expect([first, second, other].map((number) => templateOnNumber({ connectionId: "c1" }, number))).toEqual([true, true, false]);
    expect([first, second, other].map((number) => templateOnNumber({ connectionId: "c1", numberIds: ["n2"] }, number))).toEqual([false, true, false]);
    // A list that names another account's number never widens it; an empty list is "nowhere".
    expect(templateOnNumber({ connectionId: "c1", numberIds: ["n3"] }, other)).toBe(false);
    expect(templateOnNumber({ connectionId: "c1", numberIds: [] }, first)).toBe(false);
  });
  it("reads a stored list of ids", () => {
    expect([idList(null), idList(undefined), idList("n1"), idList(["n1", "n1", 3, "", "n2"])]).toEqual([null, null, null, ["n1", "n2"]]);
  });
  it("names a template's type by its heading and buttons", () => {
    const body = { type: "BODY", text: "Hi" };
    expect([
      templateType({ category: "UTILITY", components: [body] }), templateType({ category: "UTILITY", components: [{ type: "HEADER", format: "TEXT", text: "T" }, body] }),
      templateType({ category: "MARKETING", components: [body, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Yes" }] }] }),
      templateType({ category: "MARKETING", components: [{ type: "HEADER", format: "IMAGE" }, body, { type: "BUTTONS", buttons: [{ type: "URL", text: "Open" }] }] }),
      templateType({ category: "MARKETING", components: [{ type: "header", format: "video" }, body] }), templateType({ category: "UTILITY", components: [{ type: "HEADER", format: "DOCUMENT" }, body] }),
      templateType({ category: "UTILITY", components: [{ type: "HEADER", format: "LOCATION" }, body] }), templateType({ category: "MARKETING", components: [body, { type: "CAROUSEL" }] }),
      templateType({ category: "MARKETING", components: [body, { type: "LIMITED_TIME_OFFER" }] }), templateType({ category: "AUTHENTICATION", components: [body] }),
    ]).toEqual(["TEXT", "TEXT", "BUTTONS", "IMAGE", "VIDEO", "DOCUMENT", "LOCATION", "CAROUSEL", "OFFER", "CODE"]);
  });
  it("has words for a campaign whose template may no longer be sent from its number", () => {
    expect(CAMPAIGN_HOLDS.TEMPLATE_NOT_ON_NUMBER).toMatch(/limited to other numbers/);
    const error = new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER");
    expect([error.status, /may not be sent from this number/.test(error.userMessage)]).toEqual([400, true]);
  });
});

describe("numbers per team (W16)", () => {
  const open = { id: "n1", isDefault: true, teamIds: null, defaultForTeamIds: [] as string[] };
  const sales = { id: "n2", isDefault: false, teamIds: ["sales"], defaultForTeamIds: ["sales"] };
  const support = { id: "n3", isDefault: false, teamIds: ["support", "sales"], defaultForTeamIds: ["support"] };
  const admin = { isAdmin: true, teamId: null }, seller = { isAdmin: false, teamId: "sales" }, helper = { isAdmin: false, teamId: "support" }, loner = { isAdmin: false, teamId: null };
  const partner = { isAdmin: false, isPartner: true, teamId: null };

  it("a number is open to everyone until an admin limits it to teams; admins use every number", () => {
    expect([admin, seller, helper, loner, partner].map((person) => mayStartFrom(person, open))).toEqual([true, true, true, true, true]);
    expect([admin, seller, helper, loner, partner].map((person) => mayStartFrom(person, sales))).toEqual([true, true, false, false, true]);
    expect([seller, helper, loner].map((person) => numbersFor(person, [open, sales, support]).map((number) => number.id))).toEqual([["n1", "n2", "n3"], ["n1", "n3"], ["n1"]]);
    // Limited to no team at all: admins only.
    expect([admin, seller].map((person) => mayStartFrom(person, { teamIds: [] }))).toEqual([true, false]);
  });

  it("says in words what is wrong with an automation step's number", async () => {
    expect(WHATSAPP_STEP_PROBLEMS.TEMPLATE_NOT_ON_NUMBER).toMatch(/may not be sent from the chosen number/);
    const response = automationRouteError(new Error("AUTOMATION_WHATSAPP_STEP_INVALID:TEMPLATE_NOT_ON_NUMBER"), "x");
    expect([response.status, (await response.json()).message]).toEqual([400, "A WhatsApp step needs fixing: its template may not be sent from the chosen number any more. Choose another number or another template."]);
  });

  it("a new chat starts from the team's default, else the workspace's, else the first number the person may use", () => {
    const all = [open, sales, support];
    expect([admin, seller, helper, loner, partner].map((person) => defaultNumberFor(person, all))).toEqual(["n1", "n2", "n3", "n1", "n1"]);
    // An admin who is in a team starts from that team's number too.
    expect(defaultNumberFor({ isAdmin: true, teamId: "support" }, all)).toBe("n3");
    // The workspace's default is limited to another team: the first number this person may use.
    const limited = [{ ...open, teamIds: ["support"] }, { ...sales, defaultForTeamIds: [] }, support];
    expect([seller, helper, loner].map((person) => defaultNumberFor(person, limited))).toEqual(["n2", "n3", null]);
    // A team's default that the team may no longer use is not offered.
    expect(defaultNumberFor(helper, [open, { ...sales, defaultForTeamIds: ["support"] }])).toBe("n1");
    expect(defaultNumberFor(seller, [])).toBeNull();
  });
});
