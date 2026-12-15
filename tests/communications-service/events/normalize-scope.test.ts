import { beforeAll, describe, expect, it } from "vitest";
import { normalizeSesEvent, type NormalizeContext } from "../../../apps/communications/src/events/normalize";
import { createSqsIntake } from "../../../apps/communications/src/events/sqs-intake";
import { silentLog } from "../helpers";
import { ACCOUNT, ALL_SES_TYPES, FakeInbox, FakeSqs, REGION, SETTINGS, certificatesFor, makeTestCertificate, notification, sesEvent, type TestSigner } from "./helpers";

// P2 WP-F: events from the workspaces' configuration sets are accepted and carry their scope; events
// from any set this platform did not create are refused (kept in SQS, then the DLQ).
const ctx = (): NormalizeContext => ({ snsMessageId: "00000000-0000-4000-8000-0000000000bb", account: ACCOUNT, region: REGION, receivedAt: new Date("2026-12-13T10:10:00.000Z") });
const withSet = (type: string, set: string, scopeTag = "T") =>
  sesEvent(type, { tags: { "ses:configuration-set": [set], crm_scope: [scopeTag], crm_intent: ["obx_0123456789abcdef"], crm_attempt: ["att_0123456789abcdef"], crm_env: ["production"] } });

function rowsOf(event: Record<string, unknown>) {
  const result = normalizeSesEvent(event, ctx());
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result.rows;
}
const codeOf = (event: Record<string, unknown>) => {
  const result = normalizeSesEvent(event, ctx());
  return result.ok ? "ok" : result.code;
};

describe("event normalization: configuration-set scope (WP-F)", () => {
  it("accepts every published type from a tenant -tx and -mkt set, scoped TENANT with the SES tenant's opaque id", () => {
    for (const type of ALL_SES_TYPES) {
      for (const [set, profile] of [["unnatify-prod-tenant-abcdefghijkl-tx", "TX"], ["unnatify-prod-tenant-abcdefghijkl-mkt", "MKT"]] as const) {
        const [row] = rowsOf(withSet(type, set));
        expect(row.configurationSet, `${type} ${set}`).toBe(set);
        expect(row.redactedPayload).toMatchObject({ scope: "TENANT", sesTenantRef: "abcdefghijkl", configurationProfile: profile, configurationSet: set });
        expect(row.tags.crm_scope).toBe("T");
      }
    }
  });

  it("platform sets stay PLATFORM (P1 behaviour unchanged apart from the added scope fields)", () => {
    for (const set of ["unnatify-prod-platform-auth", "unnatify-prod-platform-system", "unnatify-prod-platform-test"]) {
      const [row] = rowsOf(withSet("Delivery", set, "P"));
      expect(row.redactedPayload).toMatchObject({ scope: "PLATFORM", sesTenantRef: null, configurationProfile: null });
    }
  });

  it("refuses events from unknown sets: anything else, near-misses and a platform-looking tenant name", () => {
    for (const set of [
      "my-first-configuration-set",
      "unnatify-prod-tenant-abcdefghijkl", // the SES tenant name, not a set
      "unnatify-prod-tenant-abcdefghijkl-xx",
      "unnatify-prod-tenant-ABCDEFGHIJKL-tx",
      "unnatify-prod-tenant-abc-tx",
      "unnatify-dev-tenant-abcdefghijkl-tx",
      "unnatify-prod-platform-",
      "unnatify-platform",
      "other-tx",
    ]) {
      expect(codeOf(withSet("Delivery", set)), set).toBe("SES_EVENT_CONFIGURATION_SET_UNKNOWN");
    }
    // A malformed tag value is still a schema error, as in P1.
    expect(codeOf(withSet("Delivery", "bad name!"))).toBe("SES_EVENT_SCHEMA_INVALID");
  });

  it("an event without a configuration-set tag keeps the P1 behaviour (scope null)", () => {
    const [row] = rowsOf(sesEvent("Send", { tags: undefined }));
    expect(row.configurationSet).toBeNull();
    expect(row.redactedPayload).toMatchObject({ scope: null, sesTenantRef: null, configurationProfile: null });
  });

  it("the scope comes from the set SES stamped, never from the crm_scope tag (a disagreeing tag is kept for the projection to quarantine)", () => {
    const [row] = rowsOf(withSet("Delivery", "unnatify-prod-tenant-abcdefghijkl-tx", "P"));
    expect(row.redactedPayload).toMatchObject({ scope: "TENANT", sesTenantRef: "abcdefghijkl" });
    expect(row.tags.crm_scope).toBe("P");
  });
});

describe("SQS intake: tenant and unknown sets (WP-F)", () => {
  let signer: TestSigner;
  beforeAll(() => {
    signer = makeTestCertificate();
  });

  function setup() {
    const order: string[] = [];
    const sqs = new FakeSqs(order);
    const inbox = new FakeInbox(order);
    const { cache } = certificatesFor(signer);
    const { log } = silentLog();
    const intake = createSqsIntake({ sqs, inbox, certificates: cache, settings: SETTINGS, log, diagnostics: () => undefined, options: { errorBackoffMinMs: 1, errorBackoffMaxMs: 5 } });
    return { sqs, inbox, intake, order };
  }

  it("records a tenant-set event and deletes the message", async () => {
    const t = setup();
    t.sqs.enqueue(notification(JSON.stringify(withSet("Bounce", "unnatify-prod-tenant-abcdefghijkl-tx")), signer));
    const info = await t.intake.pollOnce();
    expect(info).toMatchObject({ ok: true, received: 1, deleted: 1, retained: 0 });
    expect(t.inbox.rows[0]).toMatchObject({ configurationSet: "unnatify-prod-tenant-abcdefghijkl-tx", redactedPayload: expect.objectContaining({ scope: "TENANT", sesTenantRef: "abcdefghijkl" }) });
  });

  it("keeps an unknown-set event in SQS (no insert, no delete: retried, then the DLQ)", async () => {
    const t = setup();
    t.sqs.enqueue(notification(JSON.stringify(withSet("Delivery", "someone-elses-set")), signer));
    const info = await t.intake.pollOnce();
    expect(info).toMatchObject({ ok: true, received: 1, deleted: 0, retained: 1 });
    expect(t.inbox.rows).toHaveLength(0);
    expect(t.order).toEqual([]);
  });
});
