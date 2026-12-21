import { beforeAll, describe, expect, it } from "vitest";
import { createSqsIntake, type PollInfo } from "../../../apps/communications/src/events/sqs-intake";
import { SETTINGS, FakeInbox, FakeSqs, certificatesFor, makeTestCertificate, notification, sesEvent, type TestSigner } from "./helpers";
import { silentLog } from "../helpers";

// Review fix (22 Dec 2026, finding 1): a comm-database outage must not walk SES events (bounces and
// complaints included) into the DLQ. After a database-type retention, intake stops receiving until the
// probe answers; the message keeps its receive count and is inserted once the database is back.

let signer: TestSigner;
beforeAll(() => {
  signer = makeTestCertificate();
});
const bounce = () => notification(JSON.stringify(sesEvent("Bounce", {})), signer);
const until = async (check: () => boolean, ms = 3000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 2));
  }
};

function build(probe?: () => Promise<boolean>) {
  const sqs = new FakeSqs();
  const inbox = new FakeInbox();
  const { cache } = certificatesFor(signer);
  const { log, lines } = silentLog();
  const polls: PollInfo[] = [];
  const intake = createSqsIntake({
    sqs, inbox, certificates: cache, settings: SETTINGS, log,
    onPoll: info => void polls.push(info),
    probe,
    options: { errorBackoffMinMs: 1, errorBackoffMaxMs: 5, holdMinMs: 1, probeMaxMs: 4, certificateHoldMaxMs: 4 },
  });
  return { sqs, inbox, intake, polls, lines };
}

describe("SQS intake: dependency hold (review fix, finding 1)", () => {
  it("a database-type retention makes the poll not-ok with dependency 'database'", async () => {
    const t = build();
    t.inbox.failNext = 1;
    t.sqs.enqueue(bounce());
    expect(await t.intake.pollOnce()).toMatchObject({ ok: false, received: 1, retained: 1, dependency: "database" });
  });

  it("while the database is down nothing is received, so the bounce never reaches the DLQ; it is inserted once the database is back", async () => {
    let up = false;
    let probes = 0;
    const t = build(async () => { probes += 1; return up; });
    t.inbox.failNext = 1_000;
    t.sqs.enqueue(bounce());
    const loop = t.intake.start();
    await until(() => probes >= 20);
    // One receive (the failed insert), then no more while holding: the receive count stays at 1.
    expect(t.sqs.receiveCalls).toBe(1);
    expect(t.sqs.stored[0].receives).toBe(1);
    expect(t.sqs.dlq).toHaveLength(0);
    expect(t.polls.some(info => !info.ok && info.dependency === "database" && info.received === 0)).toBe(true);
    expect(t.lines.some(line => line.includes("sqs_intake_paused"))).toBe(true);
    // The database comes back; the message becomes visible again and is inserted and deleted.
    t.inbox.failNext = 0;
    t.sqs.expireVisibility();
    up = true;
    await until(() => t.inbox.rows.length === 1);
    expect(t.sqs.pending()).toHaveLength(0);
    expect(t.sqs.dlq).toHaveLength(0);
    expect(t.lines.some(line => line.includes("sqs_intake_resumed"))).toBe(true);
    t.intake.stop();
    await loop;
  });

  it("an ordinary poll stays ok (no dependency) and an unrelated retention isn't a hold", async () => {
    const t = build(async () => true);
    t.sqs.enqueue(bounce());
    t.sqs.enqueue("not json");
    const info = await t.intake.pollOnce();
    expect(info.ok).toBe(true);
    expect(info.dependency).toBeUndefined();
    expect(info).toMatchObject({ received: 2, deleted: 1, retained: 1 });
  });
});
