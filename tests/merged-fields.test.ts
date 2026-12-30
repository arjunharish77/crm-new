import { beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.fn();
vi.mock("@/lib/db/query", () => ({ query: (...args: unknown[]) => query(...args), queryOne: vi.fn() }));

import { STANDARD_TEMPLATE_FIELDS } from "@/lib/communication-templates/fields";
import {
  portalCodeSql,
  heldMessageColumn, heldMessageSql, heldNoteIds, heldNotesSql, historyWithoutNotes, mayHoldMessages, mergedFieldsPayload, mergedTokenFields,
  mergedVariableFields, mergeFieldLists, readableNotesSql, readablePayload, TEXT_LEFT_OUT, TEXT_LEFT_OUT_SQL, withReadableHistory, withReadableNotes,
} from "@/lib/server/merged-fields";
import { hiddenSources } from "@/lib/server/whatsapp/blanks";

// A field merged into an email or SMS stays hidden after sending (owner, 27 Dec 2026). What the SQL decides
// for real rows is checked in scripts/merged-fields-smoke.ts.

type Rules = Record<string, Record<string, string>>;
const person = (rules: Rules = {}, modules: Record<string, string> = {}, more: Record<string, unknown> = {}) => ({
  id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "write", opportunities: "write", activities: "write", ...modules } } },
  permissionTemplates: [{ permissions: { fieldPermissions: rules } }], ...more,
}) as never;
const everyone = person();
const noSource = person({ lead: { source: "hidden" } });

beforeEach(() => { query.mockReset(); query.mockResolvedValue([]); });

describe("which fields a text shows", () => {
  it("names the field behind each {{token}} once, and nothing that isn't a record's field", () => {
    expect(mergedTokenFields(["Hi {{name}}", "From {{ source }}, {{source|friend}}. {{owner.name}} {{opportunity.amount}} {{lead.fee_due}} {{lead.phone.e164}} {{unsubscribeUrl}} {{snippet:sign}}"]))
      .toEqual(["lead.fee_due", "lead.name", "lead.phone", "lead.source", "opportunity.amount", "owner.name"]);
    expect(mergedTokenFields([null, undefined, "", "No token, {{constructor}}"])).toEqual([]);
  });

  it("leaves out a token that was given no value", () => {
    expect(mergedTokenFields(["{{source}} {{company}}"], { source: "Fair" })).toEqual(["lead.source"]);
  });

  it("names the field behind each declared variable the text uses", () => {
    const variables = [
      { key: "from", source: "lead", fieldId: "lead_source" }, { key: "fee", source: "opportunity", fieldId: "opp_amount" },
      { key: "who", source: "owner", fieldId: "owner_name" }, { key: "school", source: "tenant", fieldId: "tenant_name" }, { key: "unused", source: "lead", fieldId: "lead_company" },
    ] as never;
    const texts = ["{{from}} {{fee}}", "{{who}} {{school}}"];
    expect(mergedVariableFields(variables, texts, "OPPORTUNITY")).toEqual(["lead.source", "opportunity.amount", "opportunity.ownerId"]);
    // A lead's message has no opportunity: that variable is empty. The owner is the lead's.
    expect(mergedVariableFields(variables, texts, "LEAD")).toEqual(["lead.source", "owner.name"]);
    // The sender couldn't see the field, so its value isn't in the text.
    expect(mergedVariableFields(variables, texts, "LEAD", { from: { state: "hidden" } })).toEqual(["owner.name"]);
  });

  it("keeps an empty list, and nothing at all when the fields aren't known", () => {
    expect(mergedFieldsPayload([])).toEqual({ mergedFields: [] });
    expect(mergedFieldsPayload(undefined)).toEqual({});
    expect(mergeFieldLists(["b", "a"], ["a"])).toEqual(["a", "b"]);
    expect(mergeFieldLists(["a"], undefined)).toBeUndefined();
  });
});

describe("who is asked about at all", () => {
  it("nobody with nothing hidden, and nobody for whom only phone, email or name is hidden", async () => {
    for (const user of [everyone, person({ lead: { phone: "hidden", email: "hidden", name: "hidden" } }), person({ lead: { source: "readonly" }, activity: { notes: "hidden" } })]) {
      expect(mayHoldMessages(user)).toBe(false);
      expect(heldMessageSql(user)).toBeNull();
      expect(heldNotesSql(user)).toBeNull();
      // Only a portal's sign-in code is held back, from everybody.
      expect(heldMessageColumn(user)).toBe(`(${portalCodeSql()} or false) as "heldBack"`);
      expect(readableNotesSql(user, "notes")).toBe("notes");
      const rows = [{ id: "a1", notes: "Hello" }];
      expect(await withReadableNotes(user, rows)).toBe(rows);
      expect((await heldNoteIds(user, ["a1"])).size).toBe(0);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("everyone else, also an admin with a template, and a role without opportunities", () => {
    expect(mayHoldMessages(noSource)).toBe(true);
    expect(mayHoldMessages(person({ lead: { source: "hidden" } }, { admin: "full" }, { isTenantAdmin: true }))).toBe(true);
    expect(mayHoldMessages(person({ "opportunity:type-a": { amount: "hidden" } }))).toBe(true);
    expect(mayHoldMessages(person({}, { opportunities: "none" }))).toBe(true);
  });
});

describe("the condition", () => {
  it("has no question mark, also when a stored key or type has one: the filter builder puts values there", () => {
    for (const user of [noSource, person({ lead: { "what?": "hidden" }, "opportunity:odd?type'": { "fee?": "hidden" } }), person({}, { opportunities: "none" })]) {
      expect(heldMessageSql(user)).not.toContain("?");
      expect(heldNotesSql(user)).not.toContain("?");
    }
    expect(TEXT_LEFT_OUT_SQL).not.toContain("?");
  });

  it("keeps a quote in a stored key inside its text", () => {
    expect(heldMessageSql(person({ lead: { "it's": "hidden" } }))).toContain("'lead.it''s'");
  });

  it("asks for the opportunity's type only when types differ", () => {
    expect(heldMessageSql(noSource)).not.toContain('"Opportunity"');
    expect(heldMessageSql(person({ opportunity: { amount: "hidden" } }))).not.toContain('"Opportunity"');
    expect(heldMessageSql(person({ "opportunity:type-a": { amount: "hidden" } }))).toContain("when kind.id = 'type-a' then array['opportunity.amount']");
  });

  it("answers the permission question as WhatsApp does, for every field a message can show", () => {
    const sources = [...new Set([...STANDARD_TEMPLATE_FIELDS.filter((field) => field.source !== "tenant").map((field) => `${field.source}.${field.key}`), "owner.phone", "lead.score", "lead.fee_due", "opportunity.stage", "opportunity.type", "opportunity.plan"])]
      .filter((source) => !["lead.name", "lead.email", "lead.phone"].includes(source));
    for (const source of sources) {
      const [part, field] = source.split(".");
      const rules: Rules = part === "opportunity" ? { opportunity: { [{ stage: "stageId", type: "opportunityTypeId" }[field] ?? field]: "hidden" } } : { lead: { [part === "owner" ? "ownerId" : field]: "hidden" } };
      const user = person(rules);
      const listed = [...(heldMessageSql(user) ?? "").matchAll(/from \(select array\[([^\]]*)\]::text\[\] as hidden\) rule/g)][0]?.[1].split(", ").map((item) => item.slice(1, -1)) ?? [];
      expect(sources.filter((item) => listed.includes(item)).sort(), source).toEqual([...hiddenSources(user, sources, null)].sort());
    }
  });
});

describe("rows already read", () => {
  it("puts one sentence in place of the notes, also in the saved changes", async () => {
    query.mockResolvedValue([{ id: "a1" }]);
    const rows = await withReadableNotes(noSource, [
      { id: "a1", notes: "Subject: From SECRET", outcome: "Sent", auditEvents: [{ before: { notes: "SECRET", outcome: "x" }, after: null, diff: { notes: { from: "SECRET", to: null } } }] },
      { id: "a2", notes: "Mine" }, { id: "a3", notes: null },
    ]);
    expect(JSON.stringify(rows)).not.toContain("SECRET");
    expect(rows[0]).toMatchObject({ notes: TEXT_LEFT_OUT, outcome: "Sent", auditEvents: [{ before: { notes: TEXT_LEFT_OUT, outcome: "x" }, diff: { notes: { from: TEXT_LEFT_OUT, to: null } } }] });
    expect(rows.slice(1)).toEqual([{ id: "a2", notes: "Mine" }, { id: "a3", notes: null }]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual(["t1", ["a1", "a2"]]);
  });

  it("does the same for the audit log, for activities only", async () => {
    query.mockResolvedValue([{ id: "a1" }]);
    const lead = { entityType: "LEAD", entityId: "a1", before: { notes: "Lead's own" }, after: null, diff: null };
    const rows = await withReadableHistory(noSource, [{ entityType: "ACTIVITY", entityId: "a1", before: { fields: { notes: "SECRET" } }, after: { notes: "SECRET" }, diff: null }, lead]);
    expect(JSON.stringify(rows)).not.toContain("SECRET");
    expect(rows[1]).toBe(lead);
    expect(historyWithoutNotes(null)).toBeNull();
  });

  it("takes the record and the second message out of an automation's payload", () => {
    const payload = { sourceRecord: { source: "SECRET" }, fallback: { channel: "SMS", body: "SECRET", subject: "SECRET" }, step: 2 };
    expect(readablePayload(noSource, payload)).toEqual({ fallback: { channel: "SMS" }, step: 2 });
    expect(readablePayload(everyone, payload)).toBe(payload);
    expect(readablePayload(noSource, null)).toBeNull();
  });
});
