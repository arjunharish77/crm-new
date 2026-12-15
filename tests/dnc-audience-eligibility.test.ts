import { describe, expect, it } from "vitest";
import { recipientHash } from "@comm/contracts/recipient-hash";
import { reasonForRefusal } from "@/lib/communication-audiences/definition";
import { loadAddressEligibility } from "@/lib/server/communication-audience-records";
import { DEFAULT_PURPOSES } from "@/lib/communication-preferences/purposes";

// Owner decision 14 Dec 2026 (do-not-contact flags) in WP-3D's bulk eligibility loader (P3 audiences and
// expansion): an address is refused DO_NOT_EMAIL when the lead of ANY record sharing it has Do not Email
// (an opportunity reads its linked lead) or the person unsubscribed the address; marketing needs no recorded
// consent any more. Recorded under the existing OPTED_OUT exclusion reason.
const hashA = recipientHash("a@example.com");
const hashB = recipientHash("b@example.com");
const hashC = recipientHash("c@example.com");

function fakeTx(state: { flagged: string[]; recipients?: Array<{ id: string; addressHash: string }>; optedOut?: string[]; suppressed?: string[] }) {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes(`from "CommunicationSuppressionEntry"`)) return { rows: (state.suppressed ?? []).map(addressHash => ({ addressHash, reason: "HARD_BOUNCE", expiresAt: null })) };
      if (sql.includes(`from "CommunicationRecipient"`)) return { rows: state.recipients ?? [] };
      if (sql.includes(`from "CommunicationRecipientLink"`)) return { rows: [] };
      if (sql.includes(`from "CommunicationConsentState"`)) return { rows: (state.optedOut ?? []).map(subjectKey => ({ subjectKey, scopeKey: "channel", status: "OPTED_OUT", occurredAt: new Date() })) };
      if (sql.includes(`from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "doNotEmail" = true`)) {
        return { rows: (values[1] as string[]).filter(id => state.flagged.includes(id)).map(id => ({ id })) };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
}
const groups = [
  { hash: hashA, entities: [{ type: "LEAD" as const, id: "l1", leadId: null, at: null }, { type: "LEAD" as const, id: "l2", leadId: null, at: null }] },
  { hash: hashB, entities: [{ type: "OPPORTUNITY" as const, id: "o1", leadId: "l3", at: null }] },
  { hash: hashC, entities: [{ type: "LEAD" as const, id: "l4", leadId: null, at: null }] },
];

describe("WP-3D bulk eligibility with the do-not-contact flags", () => {
  it("a flagged lead blocks its address; an opportunity reads its linked lead; marketing without consent is allowed", async () => {
    const result = await loadAddressEligibility(fakeTx({ flagged: ["l2", "l3"] }) as never, "t1", "newsletter", groups, new Date(), [...DEFAULT_PURPOSES]);
    expect(result.get(hashA)?.decision).toMatchObject({ allowed: false, code: "DO_NOT_EMAIL" });
    expect(result.get(hashB)?.decision).toMatchObject({ allowed: false, code: "DO_NOT_EMAIL" });
    expect(result.get(hashC)?.decision).toEqual({ allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" });
  });
  it("the person's own unsubscribe (recipient opt-out) blocks the address; a suppression is reported first", async () => {
    const result = await loadAddressEligibility(
      fakeTx({ flagged: [], recipients: [{ id: "r3", addressHash: hashC }], optedOut: ["r:r3"], suppressed: [hashA] }) as never,
      "t1", "newsletter", groups, new Date(), [...DEFAULT_PURPOSES]);
    expect(result.get(hashA)?.decision).toMatchObject({ allowed: false, code: "SUPPRESSED" });
    expect(result.get(hashB)?.decision.allowed).toBe(true);
    expect(result.get(hashC)?.decision).toMatchObject({ allowed: false, code: "DO_NOT_EMAIL" });
    expect(result.get(hashC)?.recipientId).toBe("r3");
  });
  it("DO_NOT_EMAIL is recorded under the existing OPTED_OUT exclusion reason (0189 constraint unchanged)", () => {
    expect(reasonForRefusal("DO_NOT_EMAIL")).toBe("OPTED_OUT");
    expect(reasonForRefusal("SUPPRESSED")).toBe("SUPPRESSED");
  });
});
