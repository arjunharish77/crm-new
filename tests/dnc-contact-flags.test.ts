import { describe, expect, it, beforeEach, vi } from "vitest";
import { recipientHash } from "@comm/contracts/recipient-hash";
import { parseContactFlagChanges, contactFlagsOf, FLAG_FOR_CHANNEL, CONTACT_FLAGS } from "@/lib/contact-flags";
import { suppressionForEvent } from "@/lib/server/comm-message-state";

// Owner decision 14 Dec 2026 (do-not-contact flags): the low-level reads and writes (contact-flags.ts) on an
// in-memory fake transaction that models "Lead", "Opportunity", the recipient registry / consent state, the
// suppression list and the flag history. The real SQL runs on PG16 in scripts/dnc-flags-native-check.ts.

type Lead = { id: string; email: string | null; phone: string | null; doNotEmail: boolean; doNotCall: boolean; doNotSms: boolean; doNotWhatsapp: boolean };
const db = vi.hoisted(() => ({
  leads: [] as Lead[],
  opportunities: [] as Array<{ id: string; leadId: string }>,
  optedOutHashes: new Set<string>(),
  suppressedHashes: new Map<string, string>(),
  history: [] as Array<{ leadId: string; flag: string; oldValue: boolean; newValue: boolean; source: string; actorKind: string; sourceRef: string | null }>,
  calls: [] as string[],
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakeTx(): any {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      db.calls.push(sql);
      if (sql.includes(`lower(btrim(email)) = any`)) {
        const candidates = values[1] as string[];
        const want = sql.match(/"(doNotEmail|doNotCall|doNotSms|doNotWhatsapp)" = (true|false)/);
        return { rows: db.leads.filter(lead => lead.email && candidates.includes(lead.email.trim().toLowerCase()) && (!want || lead[want[1] as "doNotEmail"] === (want[2] === "true"))) };
      }
      if (sql.includes(`and id = any($2::text[]) and "doNotEmail" = true`)) return { rows: db.leads.filter(lead => lead.doNotEmail && (values[1] as string[]).includes(lead.id)).map(lead => ({ id: lead.id })) };
      if (sql.includes(`select id from "Lead" where "tenantId" = $1 and id = $2`)) return { rows: db.leads.filter(lead => lead.id === values[1]).map(lead => ({ id: lead.id })) };
      if (sql.includes(`select o."leadId" from "Opportunity" o`)) {
        const opportunity = db.opportunities.find(item => item.id === values[1]);
        return { rows: opportunity && db.leads.some(lead => lead.id === opportunity.leadId) ? [{ leadId: opportunity.leadId }] : [] };
      }
      if (sql.includes(`select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead"`)) return { rows: db.leads.filter(lead => lead.id === values[1]) };
      if (sql.includes(`regexp_replace(phone, '[^0-9]', '', 'g') = $2`)) {
        const flag = sql.match(/"(doNotCall|doNotSms|doNotWhatsapp)" = true/)![1] as "doNotCall";
        return { rows: [{ found: db.leads.some(lead => (lead.phone ?? "").replace(/[^0-9]/g, "") === values[1] && lead[flag]) }] };
      }
      if (sql.includes(`from "CommunicationConsentState" s`)) return { rows: [{ found: db.optedOutHashes.has(String(values[1])) }] };
      if (sql.includes(`from "CommunicationSuppressionEntry" where`)) {
        const id = db.suppressedHashes.get(String(values[1]));
        return { rows: id ? [{ id }] : [] };
      }
      if (sql.includes(`update "Lead" set "doNotEmail" = true`)) {
        for (const lead of db.leads) if ((values[1] as string[]).includes(lead.id)) lead.doNotEmail = true;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes(`update "Lead" set "doNotEmail" = false`)) {
        for (const lead of db.leads) if ((values[1] as string[]).includes(lead.id)) lead.doNotEmail = false;
        return { rows: [], rowCount: 1 };
      }
      if (/^update "Lead" set ("do\w+" = true, )*"do\w+" = true, "updatedAt" = now\(\) where "tenantId" = \$1 and id = \$2$/.test(sql)) {
        const lead = db.leads.find(item => item.id === values[1])!;
        for (const [, flag] of sql.matchAll(/"(do\w+)" = true/g)) (lead as Record<string, unknown>)[flag] = true;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes(`insert into "LeadContactFlagChange"`)) {
        const ids = values[9] as string[];
        ids.forEach((leadId, index) => db.history.push({
          leadId, flag: (values[10] as string[])[index], oldValue: (values[11] as boolean[])[index], newValue: (values[12] as boolean[])[index],
          source: String(values[1]), actorKind: String(values[2]), sourceRef: values[6] as string | null,
        }));
        return { rows: [], rowCount: ids.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

const lead = (over: Partial<Lead> & { id: string }): Lead => ({ email: null, phone: null, doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false, ...over });
const recipient = (address: string) => { const normalized = address.trim().toLowerCase(); return { normalized, domain: normalized.split("@")[1], hash: recipientHash(normalized) }; };

beforeEach(() => {
  db.leads = [
    lead({ id: "l1", email: "Asha@Example.com", phone: "+91 98765 43210" }),
    lead({ id: "l2", email: " asha@example.com " }),
    lead({ id: "l3", email: "asha.other@example.com" }),
    lead({ id: "l4", email: "Asha Rao <asha@example.com>" }), // same normalised address, but not an index candidate
  ];
  db.opportunities = [{ id: "o1", leadId: "l1" }];
  db.optedOutHashes = new Set();
  db.suppressedHashes = new Map();
  db.history = [];
  db.calls = [];
});

describe("pure rules (src/lib/contact-flags.ts)", () => {
  it("the four flags; each channel has its flag", () => {
    expect(CONTACT_FLAGS).toEqual(["doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp"]);
    expect(FLAG_FOR_CHANNEL).toEqual({ EMAIL: "doNotEmail", PHONE: "doNotCall", SMS: "doNotSms", WHATSAPP: "doNotWhatsapp" });
    expect(contactFlagsOf({ doNotEmail: true, doNotSms: "yes" as never })).toEqual({ doNotEmail: true, doNotCall: false, doNotSms: false, doNotWhatsapp: false });
  });
  it("a change request accepts only the four keys with booleans, at least one", () => {
    expect(parseContactFlagChanges({ doNotEmail: true, doNotSms: false })).toEqual({ ok: true, changes: { doNotEmail: true, doNotSms: false } });
    expect(parseContactFlagChanges({})).toEqual({ ok: false, code: "FLAGS_EMPTY" });
    expect(parseContactFlagChanges({ doNotEmail: "true" })).toEqual({ ok: false, code: "FLAGS_INVALID" });
    expect(parseContactFlagChanges({ email: true })).toEqual({ ok: false, code: "FLAGS_INVALID" });
    expect(parseContactFlagChanges(null)).toEqual({ ok: false, code: "FLAGS_INVALID" });
    expect(parseContactFlagChanges([true])).toEqual({ ok: false, code: "FLAGS_INVALID" });
  });
  it("only a hard (permanent) bounce or a complaint suppresses, so a soft bounce never sets Do not Email", () => {
    const at = new Date("2026-12-14T10:00:00Z");
    expect(suppressionForEvent({ eventType: "BOUNCE", bounceType: "PERMANENT", occurredAt: at, isSimulator: false })).toBe("HARD_BOUNCE");
    expect(suppressionForEvent({ eventType: "COMPLAINT", bounceType: null, occurredAt: at, isSimulator: false })).toBe("COMPLAINT");
    expect(suppressionForEvent({ eventType: "BOUNCE", bounceType: "TRANSIENT", occurredAt: at, isSimulator: false })).toBeNull();
    expect(suppressionForEvent({ eventType: "BOUNCE", bounceType: "UNDETERMINED", occurredAt: at, isSimulator: false })).toBeNull();
    expect(suppressionForEvent({ eventType: "BOUNCE", bounceType: "PERMANENT", occurredAt: at, isSimulator: true })).toBeNull();
  });
});

describe("automatic Do not Email on every lead with the same normalised address", () => {
  it("sets the flag on both duplicates (case and spacing differ), not on another address; one SYSTEM history row each; idempotent", async () => {
    const { setDoNotEmailForAddress } = await import("@/lib/server/contact-flags");
    const changed = await setDoNotEmailForAddress(fakeTx(), "t1", recipient("asha@example.com"), { source: "HARD_BOUNCE", actor: { kind: "SYSTEM" }, sourceRef: "provider-event:e1" });
    expect(changed).toEqual(["l1", "l2"]);
    expect(db.leads.map(item => [item.id, item.doNotEmail])).toEqual([["l1", true], ["l2", true], ["l3", false], ["l4", false]]);
    expect(db.history).toEqual([
      { leadId: "l1", flag: "doNotEmail", oldValue: false, newValue: true, source: "HARD_BOUNCE", actorKind: "SYSTEM", sourceRef: "provider-event:e1" },
      { leadId: "l2", flag: "doNotEmail", oldValue: false, newValue: true, source: "HARD_BOUNCE", actorKind: "SYSTEM", sourceRef: "provider-event:e1" },
    ]);
    expect(await setDoNotEmailForAddress(fakeTx(), "t1", recipient("asha@example.com"), { source: "COMPLAINT", actor: { kind: "SYSTEM" } })).toEqual([]);
    expect(db.history).toHaveLength(2);
  });
  it("candidates are confirmed with the P1 normaliser (an IDN domain also matches its Unicode spelling)", async () => {
    const { emailCandidates, leadsWithAddress } = await import("@/lib/server/contact-flags");
    expect(emailCandidates({ normalized: "a@xn--bcher-kva.example", domain: "xn--bcher-kva.example" })).toEqual(["a@xn--bcher-kva.example", "a@bücher.example"]);
    db.leads.push(lead({ id: "l5", email: "A@Bücher.example" }));
    const { normalizeRecipientForHash } = await import("@/lib/server/comm-suppression");
    const found = await leadsWithAddress(fakeTx(), "t1", normalizeRecipientForHash("a@bücher.example")!);
    expect(found.map(row => row.id)).toEqual(["l5"]);
  });
  it("a lead created with a suppressed (or unsubscribed) address gets the flag; an unsuppressed one doesn't", async () => {
    const { applySuppressedAddressToLead } = await import("@/lib/server/contact-flags");
    expect(await applySuppressedAddressToLead(fakeTx(), "t1", "l3", "asha.other@example.com")).toBe(false);
    db.suppressedHashes.set(recipientHash("asha.other@example.com"), "sup-9");
    expect(await applySuppressedAddressToLead(fakeTx(), "t1", "l3", "asha.other@example.com")).toBe(true);
    expect(db.history.at(-1)).toMatchObject({ leadId: "l3", source: "SUPPRESSED_ADDRESS", sourceRef: "suppression:sup-9", actorKind: "SYSTEM" });
    // Only the new lead: a duplicate with the same address is left as it is.
    db.leads.push(lead({ id: "l6", email: "asha.other@example.com" }));
    db.optedOutHashes.add(recipientHash("asha.other@example.com"));
    db.suppressedHashes.clear();
    expect(await applySuppressedAddressToLead(fakeTx(), "t1", "l6", "asha.other@example.com")).toBe(true);
    expect(db.leads.find(item => item.id === "l6")?.doNotEmail).toBe(true);
    expect(await applySuppressedAddressToLead(fakeTx(), "t1", "l6", "not an address")).toBe(false);
  });
});

describe("the Do not Email fact for one message", () => {
  it("the record's lead decides; an opportunity reads its linked lead", async () => {
    const { doNotEmailFact } = await import("@/lib/server/contact-flags");
    const asha = recipient("asha@example.com");
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: asha, entity: { entityType: "LEAD", entityId: "l1" } })).toBe(false);
    db.leads[0].doNotEmail = true;
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: asha, entity: { entityType: "LEAD", entityId: "l1" } })).toBe(true);
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: asha, entity: { entityType: "OPPORTUNITY", entityId: "o1" } })).toBe(true);
    // Review I-2 (coordinator ruling): a flag on ANY lead with the address blocks the mailbox, so naming
    // another record (an unflagged duplicate) with the same address is refused too.
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: asha, entity: { entityType: "LEAD", entityId: "l2" } })).toBe(true);
    // A record whose lead has no flag and an address no flagged lead has: allowed.
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("someone.else@example.com"), entity: { entityType: "LEAD", entityId: "l2" } })).toBe(false);
  });
  it("with no record, any lead of the workspace with the address decides", async () => {
    const { doNotEmailFact } = await import("@/lib/server/contact-flags");
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("asha@example.com") })).toBe(false);
    db.leads[1].doNotEmail = true;
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("asha@example.com") })).toBe(true);
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("nobody@example.com") })).toBe(false);
  });
  it("the person's own unsubscribe (a recipient opt-out) refuses every record and an address without a lead", async () => {
    const { doNotEmailFact } = await import("@/lib/server/contact-flags");
    db.optedOutHashes.add(recipientHash("nobody@example.com"));
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("nobody@example.com") })).toBe(true);
    db.optedOutHashes.add(recipientHash("asha@example.com"));
    expect(await doNotEmailFact(fakeTx(), "t1", { recipient: recipient("asha@example.com"), entity: { entityType: "LEAD", entityId: "l2" } })).toBe(true);
  });
});

describe("Do not Call / SMS / WhatsApp", () => {
  it("the record's lead (or an opportunity's) decides; with no record, a lead with the same phone digits", async () => {
    const { phoneChannelBlockedByFlag } = await import("@/lib/server/contact-flags");
    db.leads[0].doNotCall = true;
    db.leads[0].doNotSms = false;
    expect(await phoneChannelBlockedByFlag(fakeTx(), "t1", "doNotCall", { entity: { entityType: "OPPORTUNITY", entityId: "o1" } })).toBe(true);
    expect(await phoneChannelBlockedByFlag(fakeTx(), "t1", "doNotSms", { entity: { entityType: "LEAD", entityId: "l1" } })).toBe(false);
    expect(await phoneChannelBlockedByFlag(fakeTx(), "t1", "doNotCall", { phone: "+919876543210" })).toBe(true);
    expect(await phoneChannelBlockedByFlag(fakeTx(), "t1", "doNotWhatsapp", { phone: "+919876543210" })).toBe(false);
    expect(await phoneChannelBlockedByFlag(fakeTx(), "t1", "doNotCall", { phone: "12" })).toBe(false);
  });
});

describe("undo of the person's own unsubscribe", () => {
  it("clears only the leads that their unsubscribe set and nothing changed since", async () => {
    const { clearUnsubscribeDoNotEmail } = await import("@/lib/server/contact-flags");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tx: any = {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.includes(`from "LeadContactFlagChange" h`)) {
          expect(sql).toContain(`h.source in ('UNSUBSCRIBE', 'LEGACY_LINK')`);
          expect(sql).toContain(`n."createdAt" > h."createdAt"`); // a later change (a bounce, a team member) wins
          expect(values[1]).toEqual(["consent:e1"]);
          return { rows: [{ leadId: "l1", sourceRef: "consent:e1" }] };
        }
        return fakeTx().query(sql, values);
      },
    };
    db.leads[0].doNotEmail = true;
    expect(await clearUnsubscribeDoNotEmail(tx, "t1", ["consent:e1", "bad ref with spaces"])).toEqual(["l1"]);
    expect(db.leads[0].doNotEmail).toBe(false);
    expect(db.history.at(-1)).toMatchObject({ leadId: "l1", oldValue: true, newValue: false, source: "UNSUBSCRIBE_UNDO", actorKind: "RECIPIENT" });
    expect(await clearUnsubscribeDoNotEmail(tx, "t1", [])).toEqual([]);
  });
});

describe("merging duplicate leads never drops an opt-out", () => {
  it("every flag of the merged-away lead is set on the survivor, with a history row through the merged-away lead", async () => {
    const { carryFlagsOnMerge } = await import("@/lib/server/contact-flags");
    db.leads[1].doNotEmail = true; // survivor l2 already has Do not Email
    const carried = await carryFlagsOnMerge(fakeTx(), "t1", "l2", { id: "l1", doNotEmail: true, doNotCall: true, doNotSms: false, doNotWhatsapp: true }, "u1");
    expect(carried).toEqual(["doNotCall", "doNotWhatsapp"]);
    expect(db.leads[1]).toMatchObject({ doNotEmail: true, doNotCall: true, doNotSms: false, doNotWhatsapp: true });
    expect(db.history.map(row => [row.leadId, row.flag, row.source, row.actorKind, row.sourceRef])).toEqual([
      ["l2", "doNotCall", "USER", "USER", "merge:l1"], ["l2", "doNotWhatsapp", "USER", "USER", "merge:l1"],
    ]);
    expect(await carryFlagsOnMerge(fakeTx(), "t1", "l2", { id: "l1", doNotCall: true }, "u1")).toEqual([]);
  });
});
