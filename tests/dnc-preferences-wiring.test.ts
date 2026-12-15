import { beforeEach, describe, expect, it, vi } from "vitest";
import { recipientHash } from "@comm/contracts/recipient-hash";

// Owner decision 14 Dec 2026 (do-not-contact flags): how the WP-H service, the legacy mirrors, WP-3D's bulk
// eligibility loader and WP-J's postal address use the flags. contact-flags.ts is mocked here (its own rules
// are in tests/dnc-contact-flags.test.ts); the SQL runs on PG16 in scripts/dnc-flags-native-check.ts.
const flags = vi.hoisted(() => ({
  doNotEmailFact: vi.fn(async () => false),
  setDoNotEmailForAddress: vi.fn(async () => ["l1"]),
  clearUnsubscribeDoNotEmail: vi.fn(async () => []),
  flagsForEntity: vi.fn(async () => null as null | Record<string, unknown>),
  recordFlagChanges: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("@/lib/server/contact-flags", () => flags);
const audit = vi.hoisted(() => ({ writeAuditRow: vi.fn(async () => "audit-1") }));
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/db/query", () => ({ queryAsSystem: vi.fn(async () => []), queryOneAsSystem: vi.fn(async () => null), executeAsSystem: vi.fn(async () => 0) }));
const db = vi.hoisted(() => ({ calls: [] as Array<{ sql: string; values: unknown[] }>, suppressions: [] as Array<{ reason: string }>, settings: null as Record<string, unknown> | null }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakeTx(): any {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      db.calls.push({ sql, values });
      if (sql.includes(`from "CommunicationSuppressionEntry"`) && sql.includes("select")) return { rows: db.suppressions.map((row, index) => ({ id: `s${index}`, reason: row.reason, expiresAt: null })) };
      if (sql.includes(`insert into "CommunicationSuppressionEntry"`)) return { rows: [{ id: "sup-1" }] };
      if (sql.includes(`insert into "CommunicationRecipient"`)) return { rows: [{ id: "rec-1" }] };
      if (sql.includes(`select "postalAddress" from "CommunicationPreferenceSettings"`)) return { rows: db.settings ? [db.settings] : [] };
      if (sql.includes(`from "CommunicationPreferenceSettings"`)) return { rows: db.settings ? [db.settings] : [] };
      return { rows: [], rowCount: 0 };
    },
  };
}
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_c: unknown, work: (tx: unknown) => unknown) => work(fakeTx()) }));

beforeEach(() => {
  db.calls = [];
  db.suppressions = [];
  db.settings = null;
  for (const fn of Object.values(flags)) fn.mockClear();
  flags.doNotEmailFact.mockResolvedValue(false);
  flags.flagsForEntity.mockResolvedValue(null);
  audit.writeAuditRow.mockClear();
});

describe("the eligibility loader and the legacy check carry the Do not Email fact", () => {
  it("evaluateRecipientEligibility: DO_NOT_EMAIL for a flagged record; the record goes to the fact", async () => {
    const { evaluateRecipientEligibility } = await import("@/lib/server/comm-preferences");
    flags.doNotEmailFact.mockResolvedValueOnce(true);
    const decision = await evaluateRecipientEligibility({ scope: "TENANT", tenantId: "t1", address: "Asha@Example.com", purposeKey: "newsletter", entity: { entityType: "OPPORTUNITY", entityId: "o1" } }, fakeTx());
    expect(decision).toMatchObject({ allowed: false, code: "DO_NOT_EMAIL", category: "MARKETING" });
    const call = flags.doNotEmailFact.mock.calls[0] as unknown as [unknown, string, { recipient: { hash: string }; entity: unknown }];
    expect(call[1]).toBe("t1");
    expect(call[2].recipient.hash).toBe(recipientHash("asha@example.com"));
    expect(call[2].entity).toEqual({ entityType: "OPPORTUNITY", entityId: "o1" });
  });
  it("marketing is allowed without recorded consent; a suppression still refuses first", async () => {
    const { evaluateRecipientEligibility } = await import("@/lib/server/comm-preferences");
    expect(await evaluateRecipientEligibility({ scope: "TENANT", tenantId: "t1", address: "a@example.com", purposeKey: "newsletter" }, fakeTx())).toEqual({ allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" });
    db.suppressions = [{ reason: "HARD_BOUNCE" }];
    flags.doNotEmailFact.mockResolvedValueOnce(true);
    expect(await evaluateRecipientEligibility({ scope: "TENANT", tenantId: "t1", address: "a@example.com", purposeKey: "transactional" }, fakeTx())).toMatchObject({ allowed: false, code: "SUPPRESSED", detail: "HARD_BOUNCE" });
  });
  it("legacyPreferenceBlock (B10 enqueue and claim): DO_NOT_EMAIL / SUPPRESSED for every source; WhatsApp/SMS untouched", async () => {
    const { legacyPreferenceBlock } = await import("@/lib/server/comm-preferences");
    expect(await legacyPreferenceBlock("t1", "EMAIL", "a@example.com", "CASE_AUTO_ACK", { entityType: "LEAD", entityId: "l1" }, fakeTx())).toBeNull();
    flags.doNotEmailFact.mockResolvedValueOnce(true);
    expect(await legacyPreferenceBlock("t1", "EMAIL", "a@example.com", "CASE_AUTO_ACK", { entityType: "LEAD", entityId: "l1" }, fakeTx())).toBe("DO_NOT_EMAIL");
    db.suppressions = [{ reason: "COMPLAINT" }];
    expect(await legacyPreferenceBlock("t1", "EMAIL", "a@example.com", "MANUAL", null, fakeTx())).toBe("SUPPRESSED");
    expect(await legacyPreferenceBlock("t1", "SMS", "+919876543210", "MANUAL", null, fakeTx())).toBeNull();
  });
});

describe("legacy mirrors set Do not Email automatically (hard bounce, complaint, unsubscribe; not a manual suppression)", () => {
  for (const [legacyReason, source, expected] of [
    ["PROVIDER_HARD_BOUNCE", "LEGACY_PROVIDER_EVENT", "HARD_BOUNCE"],
    ["PROVIDER_BOUNCED", "LEGACY_PROVIDER_EVENT", "HARD_BOUNCE"], // only permanent bounces reach the mirror (providerEventSuppresses)
    ["PROVIDER_COMPLAINED", "LEGACY_PROVIDER_EVENT", "COMPLAINT"],
    ["PROVIDER_STOP", "LEGACY_PROVIDER_EVENT", "UNSUBSCRIBE"],
    ["UNSUBSCRIBE_LINK", "LEGACY_LINK", "LEGACY_LINK"],
    ["MANUAL", "LEGACY_ADMIN", null],
  ] as const) {
    it(`${source} ${legacyReason} -> ${expected ?? "no flag"}`, async () => {
      const { mirrorLegacySuppression } = await import("@/lib/server/comm-preferences");
      await mirrorLegacySuppression({ tenantId: "t1", address: "Asha@Example.com", legacyReason, source }, fakeTx());
      if (!expected) {
        expect(flags.setDoNotEmailForAddress).not.toHaveBeenCalled();
        return;
      }
      const call = flags.setDoNotEmailForAddress.mock.calls[0] as unknown as [unknown, string, { hash: string }, { source: string; sourceRef: string }];
      expect(call[1]).toBe("t1");
      expect(call[2].hash).toBe(recipientHash("asha@example.com"));
      expect(call[3]).toMatchObject({ source: expected, sourceRef: "suppression:sup-1" });
    });
  }
  it("the old consent API / link: an opt-out sets the channel's flag on the record's lead; a team member's opt-in clears it", async () => {
    const { mirrorLegacyConsent } = await import("@/lib/server/comm-preferences");
    flags.flagsForEntity.mockResolvedValue({ leadId: "l1", doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false });
    await mirrorLegacyConsent({ tenantId: "t1", entityType: "OPPORTUNITY", entityId: "o1", channel: "SMS", status: "OPTED_OUT", source: "LEGACY_LINK" }, fakeTx());
    expect(db.calls.find(call => call.sql.startsWith(`update "Lead" set "doNotSms"`))?.values).toEqual(["t1", "l1", true]);
    expect(flags.recordFlagChanges.mock.calls[0][3]).toMatchObject({ source: "LEGACY_LINK", actor: { kind: "RECIPIENT" }, via: { entityType: "OPPORTUNITY", entityId: "o1" } });
    flags.flagsForEntity.mockResolvedValue({ leadId: "l1", doNotEmail: true, doNotCall: false, doNotSms: false, doNotWhatsapp: false });
    await mirrorLegacyConsent({ tenantId: "t1", entityType: "LEAD", entityId: "l1", channel: "EMAIL", status: "OPTED_IN", lawfulBasis: "CONSENT", source: "LEGACY_ADMIN", actorUserId: "u1" }, fakeTx());
    expect(db.calls.find(call => call.sql.startsWith(`update "Lead" set "doNotEmail"`))?.values).toEqual(["t1", "l1", false]);
    // A recipient's own "opt-in" through an old link never clears a flag.
    db.calls = [];
    await mirrorLegacyConsent({ tenantId: "t1", entityType: "LEAD", entityId: "l1", channel: "EMAIL", status: "OPTED_IN", source: "LEGACY_LINK" }, fakeTx());
    expect(db.calls.some(call => call.sql.startsWith(`update "Lead"`))).toBe(false);
  });
});

describe("the workspace postal address (WP-J SendIntentDeps.postalAddress)", () => {
  it("cleanPostalAddress: lines trimmed, 5-500 characters, no markup or control characters", async () => {
    const { cleanPostalAddress } = await import("@/lib/server/comm-preferences");
    expect(cleanPostalAddress("  12 MG Road \r\n\r\n Pune 411001 ")).toBe("12 MG Road\nPune 411001");
    expect(cleanPostalAddress("")).toBeNull();
    expect(cleanPostalAddress(undefined)).toBeNull();
    expect(cleanPostalAddress("abc")).toBe("INVALID");
    expect(cleanPostalAddress("<b>12 MG Road</b>")).toBe("INVALID");
    expect(cleanPostalAddress("x".repeat(501))).toBe("INVALID");
    expect(cleanPostalAddress(42)).toBe("INVALID");
  });
  it("getWorkspacePostalAddress reads the setting (null until set)", async () => {
    const { getWorkspacePostalAddress } = await import("@/lib/server/comm-preferences");
    expect(await getWorkspacePostalAddress(fakeTx(), "t1")).toBeNull();
    db.settings = { postalAddress: " 12 MG Road, Pune " };
    expect(await getWorkspacePostalAddress(fakeTx(), "t1")).toBe("12 MG Road, Pune");
  });
  it("saving the settings stores the address (audited); a client that leaves it out keeps the stored one; a bad one is refused", async () => {
    const { updatePreferenceSettingsForTenant } = await import("@/lib/server/comm-preferences");
    const admin = { id: "u1", tenantId: "t1", isTenantAdmin: true };
    await updatePreferenceSettingsForTenant(admin, { postalAddress: "12 MG Road\nPune 411001" });
    let upsert = db.calls.find(call => call.sql.includes(`insert into "CommunicationPreferenceSettings"`))!;
    expect(upsert.values[7]).toBe("12 MG Road\nPune 411001");
    expect((audit.writeAuditRow.mock.calls[0] as unknown as [unknown, { after: { postalAddress: string } }])[1].after.postalAddress).toBe("12 MG Road\nPune 411001");
    db.calls = [];
    db.settings = { postalAddress: "Stored address 1" };
    await updatePreferenceSettingsForTenant(admin, { displayName: "Acme" });
    upsert = db.calls.find(call => call.sql.includes(`insert into "CommunicationPreferenceSettings"`))!;
    expect(upsert.values[7]).toBe("Stored address 1");
    await expect(updatePreferenceSettingsForTenant(admin, { postalAddress: "<x>" })).rejects.toMatchObject({ code: "POSTAL_ADDRESS_INVALID" });
  });
  it("WP-J's default dependency reads it (no longer a constant null)", async () => {
    const source = await import("node:fs").then(fs => fs.readFileSync("src/lib/server/comm-send-intent.ts", "utf8"));
    expect(source).toContain("postalAddress: (tx, tenantId) => getWorkspacePostalAddress(tx, tenantId)");
    expect(source).not.toContain("postalAddress: async () => null");
  });
});
