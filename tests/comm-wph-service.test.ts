import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { explicitSecretKeyring, setSecretKeyringForProcess } from "@/lib/server/secret-keyring";

// P2 WP-H service rules on a fake transaction: idempotent one-click (all email + Do not Email on every lead
// with the address, owner decision 14 Dec 2026), the undo of the person's own unsubscribe (never lifting a
// bounce), the lawful-basis override (Tenant Admin only, statement stored append-only, audited), expired
// links only opting out, and audit rows without addresses. The SQL itself runs on PG16 in
// scripts/comm-wph-preferences-native-check.ts.
type Call = { sql: string; values: unknown[] };
type StateRow = { status: string; eventId: string; actorKind: string };
type LeadRow = { id: string; email: string; doNotEmail: boolean };
type HistoryRow = { leadId: string; flag: string; newValue: boolean; source: string; sourceRef: string | null; seq: number };
const db = vi.hoisted(() => ({
  calls: [] as Call[], state: new Map<string, StateRow>(), purpose: null as Record<string, unknown> | null, recipient: true,
  leads: [] as LeadRow[], history: [] as HistoryRow[], seq: 0, recipientHash: "",
}));
const audit = vi.hoisted(() => ({ writeAuditRow: vi.fn(async () => "audit-1") }));
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/db/query", () => ({
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => ({ name: "Acme Academy" })),
  executeAsSystem: vi.fn(async () => 0),
}));
// A fake transaction that models the rows the unsubscribe / undo flows touch: the recipient, its consent
// state (scope -> status, event, actor), the workspace's leads (email + Do not Email) and the flag history.
function fakeTx() {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      db.calls.push({ sql, values });
      if (sql.includes(`from "CommunicationRecipient" where "tenantId" = $1 and id = $2`)) {
        return { rows: db.recipient ? [{ id: values[1], address: "parent@example.com", addressHash: db.recipientHash, addressDomain: "example.com" }] : [] };
      }
      if (sql.includes(`select status, "eventId" from "CommunicationConsentState"`)) {
        const row = db.state.get("channel");
        return { rows: row ? [{ status: row.status, eventId: row.eventId }] : [] };
      }
      if (sql.includes(`select status from "CommunicationConsentState"`)) {
        const row = db.state.get(String(values[3]));
        return { rows: row ? [{ status: row.status }] : [] };
      }
      if (sql.includes(`select s."scopeKey", s."eventId", e."actorKind"`)) {
        return { rows: [...db.state].filter(([, row]) => row.status === "OPTED_OUT").map(([scopeKey, row]) => ({ scopeKey, eventId: row.eventId, actorKind: row.actorKind })) };
      }
      if (sql.includes(`insert into "CommunicationConsentEvent"`)) {
        db.state.set(String(values[7]), { status: String(values[8]), eventId: String(values[0]), actorKind: String(values[10]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes(`select "scopeKey", status, "occurredAt" from "CommunicationConsentState"`)) return { rows: [...db.state].map(([scopeKey, row]) => ({ scopeKey, status: row.status, occurredAt: new Date("2026-12-01T00:00:00Z") })) };
      if (sql.includes(`from "CommunicationConsentPurpose" where "tenantId" = $1 and id = $2 for update`)) return { rows: db.purpose ? [db.purpose] : [] };
      if (sql.includes(`lower(btrim(email)) = any`)) {
        const candidates = values[1] as string[];
        const onlyUnflagged = sql.includes(`"doNotEmail" = false`);
        const onlyFlagged = sql.includes(`"doNotEmail" = true`);
        return { rows: db.leads.filter(lead => candidates.includes(lead.email.trim().toLowerCase()) && (!onlyUnflagged || !lead.doNotEmail) && (!onlyFlagged || lead.doNotEmail)) };
      }
      if (sql.includes(`update "Lead" set "doNotEmail" = true`)) {
        for (const lead of db.leads) if ((values[1] as string[]).includes(lead.id)) lead.doNotEmail = true;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes(`update "Lead" set "doNotEmail" = false`)) {
        for (const lead of db.leads) if ((values[1] as string[]).includes(lead.id)) lead.doNotEmail = false;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes(`insert into "LeadContactFlagChange"`)) {
        const leadIds = values[9] as string[], flags = values[10] as string[], next = values[12] as boolean[];
        leadIds.forEach((leadId, index) => db.history.push({ leadId, flag: flags[index], newValue: next[index], source: String(values[1]), sourceRef: values[6] as string | null, seq: ++db.seq }));
        return { rows: [], rowCount: leadIds.length };
      }
      if (sql.includes(`from "LeadContactFlagChange" h`)) {
        const refs = values[1] as string[];
        const rows = db.leads.filter(lead => lead.doNotEmail).flatMap(lead => {
          const mine = db.history.filter(row => row.leadId === lead.id && row.flag === "doNotEmail");
          const latest = mine[mine.length - 1];
          return latest && ["UNSUBSCRIBE", "LEGACY_LINK"].includes(latest.source) && latest.newValue && refs.includes(String(latest.sourceRef)) ? [{ leadId: lead.id, sourceRef: latest.sourceRef }] : [];
        });
        return { rows };
      }
      if (sql.includes(`select id from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "doNotEmail" = true`)) {
        return { rows: db.leads.filter(lead => lead.doNotEmail && (values[1] as string[]).includes(lead.id)).map(lead => ({ id: lead.id })) };
      }
      if (sql.includes(`update "CommunicationSuppressionEntry"`)) return { rows: [], rowCount: 1 };
      if (sql.includes(`insert into "CommunicationRecipient"`)) return { rows: [{ id: "rec-1" }] };
      if (sql.includes(`insert into "CommunicationSuppressionEntry"`)) return { rows: [{ id: "sup-1" }] };
      return { rows: [], rowCount: 0 };
    },
  };
}
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_context: unknown, work: (tx: unknown) => unknown) => work(fakeTx()) }));

const keyring = explicitSecretKeyring({ current: "k202612", keys: { k202612: randomBytes(32) } });
setSecretKeyringForProcess(keyring);
afterAll(() => setSecretKeyringForProcess(null));

const tenantAdmin = { id: "user-1", tenantId: "tenant-a", isTenantAdmin: true };
const statement = "Course alumni from the last 12 months; documented in our DPIA 2026-11.";

beforeEach(async () => {
  db.calls = [];
  db.state.clear();
  db.purpose = null;
  db.recipient = true;
  db.history = [];
  db.seq = 0;
  // Two duplicate leads with the same normalised address (different case / spacing) and one other lead.
  db.leads = [{ id: "lead-1", email: "Parent@Example.com", doNotEmail: false }, { id: "lead-2", email: " parent@example.com ", doNotEmail: false }, { id: "lead-3", email: "other@example.com", doNotEmail: false }];
  const { recipientHash } = await import("@comm/contracts/recipient-hash");
  db.recipientHash = recipientHash("parent@example.com");
  audit.writeAuditRow.mockClear();
});

async function token(purposeKey: string | null = "newsletter", now = new Date()) {
  const { mintPreferenceToken } = await import("@/lib/server/comm-preference-token");
  return mintPreferenceToken({ tenantId: "tenant-a", recipientId: "rec-1", channel: "EMAIL", purposeKey, now }, keyring);
}
const eventInserts = () => db.calls.filter(call => call.sql.includes(`insert into "CommunicationConsentEvent"`));

// Owner decision 14 Dec 2026 (do-not-contact flags): unsubscribing is all-email, sets Do not Email on every
// lead with the same normalised address, and the page offers an undo for the person's own unsubscribe.
// These replace the earlier per-purpose expectations (purpose-scoped one-click, the purposes form).
describe("one-click unsubscribe (idempotent)", () => {
  it("first POST records one channel-wide OPTED_OUT and sets Do not Email on both duplicate leads; repeats change nothing", async () => {
    const { applyOneClickUnsubscribe } = await import("@/lib/server/comm-preferences");
    const t = await token("newsletter");
    expect(await applyOneClickUnsubscribe(t)).toEqual({ ok: true, changed: 3, leadsChanged: 2, expired: false });
    expect(await applyOneClickUnsubscribe(t)).toEqual({ ok: true, changed: 0, leadsChanged: 0, expired: false });
    expect(await applyOneClickUnsubscribe(t)).toEqual({ ok: true, changed: 0, leadsChanged: 0, expired: false });
    const inserts = eventInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values.slice(2, 12)).toEqual(["r:rec-1", "rec-1", null, null, "EMAIL", "channel", "OPTED_OUT", "ONE_CLICK", "RECIPIENT", null]);
    expect(db.leads.map(lead => [lead.id, lead.doNotEmail])).toEqual([["lead-1", true], ["lead-2", true], ["lead-3", false]]);
    expect(db.history.map(row => [row.leadId, row.source, row.sourceRef])).toEqual([["lead-1", "UNSUBSCRIBE", `consent:${inserts[0].values[0]}`], ["lead-2", "UNSUBSCRIBE", `consent:${inserts[0].values[0]}`]]);
    const historyInsert = db.calls.find(call => call.sql.includes(`insert into "LeadContactFlagChange"`))!;
    expect(historyInsert.values[2]).toBe("RECIPIENT");
    expect(db.calls.some(call => call.sql.includes("pg_advisory_xact_lock"))).toBe(true);
  });
  it("a lead added later with the address is flagged by a repeat POST too (idempotent per lead)", async () => {
    const { applyOneClickUnsubscribe } = await import("@/lib/server/comm-preferences");
    const t = await token(null);
    await applyOneClickUnsubscribe(t);
    db.leads.push({ id: "lead-4", email: "PARENT@example.com", doNotEmail: false });
    expect(await applyOneClickUnsubscribe(t)).toEqual({ ok: true, changed: 1, leadsChanged: 1, expired: false });
    expect(eventInserts()).toHaveLength(1);
  });
  it("an expired (but authentic) link still unsubscribes from all email", async () => {
    const { applyOneClickUnsubscribe } = await import("@/lib/server/comm-preferences");
    const old = await token(null, new Date(Date.now() - 400 * 86_400_000));
    expect(await applyOneClickUnsubscribe(old)).toMatchObject({ ok: true, expired: true, leadsChanged: 2 });
    expect(eventInserts()[0].values[7]).toBe("channel");
  });
  it("a tampered token or an unknown recipient changes nothing", async () => {
    const { applyOneClickUnsubscribe } = await import("@/lib/server/comm-preferences");
    const t = await token();
    expect(await applyOneClickUnsubscribe(t.slice(0, -2) + (t.endsWith("A") ? "BB" : "AA"))).toEqual({ ok: false });
    db.recipient = false;
    expect(await applyOneClickUnsubscribe(t)).toEqual({ ok: false });
    expect(eventInserts()).toHaveLength(0);
    expect(db.leads.every(lead => !lead.doNotEmail)).toBe(true);
  });
});

describe("preference page form: unsubscribe and undo", () => {
  it("unsubscribe = one-click; undo resets the person's own opt-out, lifts only an UNSUBSCRIBE suppression and clears the flags their unsubscribe set", async () => {
    const { applyPreferenceForm } = await import("@/lib/server/comm-preferences");
    const t = await token();
    expect(await applyPreferenceForm(t, { action: "unsubscribe" })).toMatchObject({ ok: true, leadsChanged: 2 });
    // A team member had already set Do not Email on lead-3 for another reason: undo never touches it.
    db.leads[2].doNotEmail = true;
    db.history.push({ leadId: "lead-3", flag: "doNotEmail", newValue: true, source: "USER", sourceRef: null, seq: ++db.seq });
    const undo = await applyPreferenceForm(t, { action: "undo" });
    expect(undo).toMatchObject({ ok: true, leadsChanged: 2 });
    expect(eventInserts().map(call => [call.values[7], call.values[8], call.values[9], call.values[10]])).toEqual([
      ["channel", "OPTED_OUT", "PREFERENCE_PAGE", "RECIPIENT"], ["channel", "RESET", "PREFERENCE_PAGE", "RECIPIENT"],
    ]);
    expect(db.leads.map(lead => [lead.id, lead.doNotEmail])).toEqual([["lead-1", false], ["lead-2", false], ["lead-3", true]]);
    expect(db.history.filter(row => row.source === "UNSUBSCRIBE_UNDO").map(row => row.leadId)).toEqual(["lead-1", "lead-2"]);
    const lift = db.calls.find(call => call.sql.includes(`update "CommunicationSuppressionEntry"`));
    expect(lift?.sql).toContain(`reason = 'UNSUBSCRIBE'`);
    expect(lift?.sql).not.toMatch(/HARD_BOUNCE|COMPLAINT|MANUAL/);
  });
  it("undo never undoes an opt-out somebody else recorded (a team member, a migration)", async () => {
    const { applyPreferenceForm } = await import("@/lib/server/comm-preferences");
    db.state.set("channel", { status: "OPTED_OUT", eventId: "evt-admin", actorKind: "USER" });
    expect(await applyPreferenceForm(await token(), { action: "undo" })).toEqual({ ok: true, changed: 0, expired: false });
    expect(eventInserts()).toHaveLength(0);
  });
  it("undo leaves a flag that changed after the unsubscribe (e.g. a hard bounce re-set it) alone", async () => {
    const { applyPreferenceForm } = await import("@/lib/server/comm-preferences");
    const t = await token();
    await applyPreferenceForm(t, { action: "unsubscribe" });
    db.history.push({ leadId: "lead-1", flag: "doNotEmail", newValue: true, source: "HARD_BOUNCE", sourceRef: "provider-event:x", seq: ++db.seq });
    await applyPreferenceForm(t, { action: "undo" });
    expect(db.leads.map(lead => [lead.id, lead.doNotEmail])).toEqual([["lead-1", true], ["lead-2", false], ["lead-3", false]]);
  });
  it("an expired link can only unsubscribe; the old purpose form is gone", async () => {
    const { applyPreferenceForm } = await import("@/lib/server/comm-preferences");
    const old = await token(null, new Date(Date.now() - 400 * 86_400_000));
    expect(await applyPreferenceForm(old, { action: "undo" })).toEqual({ ok: false });
    expect(await applyPreferenceForm(await token(), { action: "save", purposes: ["newsletter"] })).toEqual({ ok: false });
    expect(await applyPreferenceForm(old, { action: "unsubscribe_all" })).toMatchObject({ ok: true, expired: true });
  });
});

describe("lawful-basis override", () => {
  it("Tenant Admin only: a platform admin without tenant-admin rights is refused before any write", async () => {
    const { changePurposeBasisForTenant } = await import("@/lib/server/comm-preferences");
    await expect(changePurposeBasisForTenant({ id: "pa", tenantId: "tenant-a", isPlatformAdmin: true }, "p1", { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(changePurposeBasisForTenant({ id: "u", tenantId: "tenant-a" }, "p1", { consentMode: "OPT_OUT" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.calls).toHaveLength(0);
  });
  it("marketing to opt-out without a lawful basis is refused and writes nothing", async () => {
    db.purpose = { id: "p1", key: "newsletter", category: "MARKETING", consentMode: "OPT_IN", lawfulBasis: null };
    const { changePurposeBasisForTenant } = await import("@/lib/server/comm-preferences");
    await expect(changePurposeBasisForTenant(tenantAdmin, "p1", { consentMode: "OPT_OUT", statement })).rejects.toMatchObject({ code: "LAWFUL_BASIS_REQUIRED" });
    expect(db.calls.filter(call => /^\s*(update|insert)/i.test(call.sql))).toHaveLength(0);
    expect(audit.writeAuditRow).not.toHaveBeenCalled();
  });
  it("stores the statement append-only, keeps it on the purpose and audits before/after with the reason", async () => {
    db.purpose = { id: "p1", key: "newsletter", category: "MARKETING", consentMode: "OPT_IN", lawfulBasis: null };
    const { changePurposeBasisForTenant, PREFERENCE_AUDIT } = await import("@/lib/server/comm-preferences");
    const result = await changePurposeBasisForTenant(tenantAdmin, "p1", { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement });
    expect(result).toMatchObject({ key: "newsletter", consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST" });
    const update = db.calls.find(call => call.sql.includes(`update "CommunicationConsentPurpose"`))!;
    expect(update.values).toEqual(["tenant-a", "p1", "OPT_OUT", "LEGITIMATE_INTEREST", statement, "user-1"]);
    const history = db.calls.find(call => call.sql.includes(`insert into "CommunicationPurposeBasisChange"`))!;
    expect(history.values.slice(2)).toEqual(["p1", "newsletter", "MARKETING", "OPT_IN", "OPT_OUT", "LEGITIMATE_INTEREST", statement, "user-1"]);
    expect(audit.writeAuditRow).toHaveBeenCalledWith(tenantAdmin, expect.objectContaining({
      action: PREFERENCE_AUDIT.PURPOSE_BASIS_CHANGED, before: { consentMode: "OPT_IN", lawfulBasis: null }, after: { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST" },
      extraMetadata: expect.objectContaining({ statement, key: "newsletter" }),
    }), expect.anything());
  });
});

describe("admin suppression and consent records", () => {
  it("adding a suppression audits a masked address, domain and hash prefix, never the address", async () => {
    const { addSuppressionForTenant } = await import("@/lib/server/comm-preferences");
    const result = await addSuppressionForTenant(tenantAdmin, { address: "Parent.Secret@Example.com", note: "asked by phone" });
    expect(result).toMatchObject({ created: true, reason: "MANUAL" });
    expect(result.address).not.toContain("secret");
    const auditRow = JSON.stringify((audit.writeAuditRow.mock.calls[0] as unknown[])[1]);
    expect(auditRow).not.toMatch(/parent\.secret/i);
    expect(auditRow).toContain("example.com");
    await expect(addSuppressionForTenant(tenantAdmin, { address: "x@example.com", reason: "HARD_BOUNCE" })).rejects.toMatchObject({ code: "SUPPRESSION_REASON_INVALID" });
    await expect(addSuppressionForTenant(tenantAdmin, { address: "nope" })).rejects.toMatchObject({ code: "ADDRESS_INVALID" });
  });
  it("recorded consent needs evidence matching its source", async () => {
    const { recordConsentForTenant } = await import("@/lib/server/comm-preferences");
    await expect(recordConsentForTenant(tenantAdmin, { address: "a@example.com", status: "OPTED_IN", purposeKey: "newsletter", source: "IMPORT" })).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
    await expect(recordConsentForTenant(tenantAdmin, { address: "a@example.com", status: "OPTED_IN", purposeKey: "newsletter", source: "FORM", evidence: { note: "x" } })).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
    await expect(recordConsentForTenant(tenantAdmin, { address: "a@example.com", status: "OPTED_IN", purposeKey: "newsletter", source: "IMPORT", evidence: { importBatchId: "batch-7", secret: "x" } })).rejects.toMatchObject({ code: "CONSENT_INVALID" });
    const ok = await recordConsentForTenant(tenantAdmin, { address: "a@example.com", status: "OPTED_IN", purposeKey: "newsletter", source: "IMPORT", evidence: { importBatchId: "batch-7" } });
    expect(ok).toMatchObject({ scopeKey: "purpose:newsletter", status: "OPTED_IN", source: "IMPORT" });
    const insert = eventInserts()[0];
    expect(insert.values.slice(9, 13)).toEqual(["IMPORT", "USER", "user-1", "CONSENT"]);
    expect(JSON.parse(String(insert.values[14]))).toEqual({ importBatchId: "batch-7" });
  });
});
