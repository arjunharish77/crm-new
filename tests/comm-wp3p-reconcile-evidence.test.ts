import { describe, expect, it, vi } from "vitest";

// WP-3P finding F3 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): the daily credit reconciliation
// must not flag CAPTURE_WITHOUT_ACCEPTANCE for a message whose send ended UNKNOWN_ACCEPTANCE and whose hold a
// provider event (or a manual "treat as sent" decision) later resolved as accepted. Scripted connection; the
// native proof is scripts/comm-load-e2e.ts phase 4 (reconciliation clean).

vi.mock("@/lib/db/pool", () => ({ getPool: () => { throw new Error("not used"); } }));

import { findCreditMismatches } from "@/lib/server/comm-credit-reconcile";

type Row = Record<string, unknown>;
function scripted(options: { readable?: boolean; attemptRows: Row[]; evidenced: Array<{ tenantId: string; intentRef: string }> }) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes(`from "CommunicationCreditBucket" b`)) return { rows: [], rowCount: 0 };
      if (sql.includes(`from "CommunicationCreditReservation" r\n      left join alloc`)) return { rows: [], rowCount: 0 };
      if (sql.includes(`r.state = 'RESERVED' and r."createdAt"`)) return { rows: [], rowCount: 0 };
      if (sql.includes("has_schema_privilege(current_user, 'comm', 'USAGE')")) return { rows: [{ ok: options.readable ?? true }] };
      if (sql.includes("with acc as")) return { rows: options.attemptRows, rowCount: options.attemptRows.length };
      if (sql.includes("from unnest($1::text[], $2::text[]) as x")) {
        const asked = new Set((params[0] as string[]).map((t, i) => `${t}/${(params[1] as string[])[i]}`));
        return { rows: options.evidenced.filter(e => asked.has(`${e.tenantId}/${e.intentRef}`)) };
      }
      if (sql.includes("select count(*)::int as n from comm.attempt")) return { rows: [{ n: 3 }] };
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  return { client: client as never, calls };
}

const captured = (intentRef: string) => ({ tenantId: "t1", id: `r-${intentRef}`, intentRef, state: "CAPTURED", captured: "1", accepted: 0 });

describe("WP-3P F3: acceptance evidence other than an ACCEPTED attempt result", () => {
  it("does not flag a capture whose acceptance a provider event or a manual decision proved", async () => {
    const { client, calls } = scripted({
      attemptRows: [captured("event-resolved"), captured("manual-sent"), captured("no-evidence")],
      evidenced: [{ tenantId: "t1", intentRef: "event-resolved" }, { tenantId: "t1", intentRef: "manual-sent" }],
    });
    const result = await findCreditMismatches(client, { matchAfterSeconds: 0 });
    expect(result.findings).toEqual([expect.objectContaining({ kind: "CAPTURE_WITHOUT_ACCEPTANCE", intentRef: "no-evidence" })]);
    expect(result.acceptedByOtherEvidence).toBe(2);
    expect(result.attemptChecks).toBe("RAN");
    const evidence = calls.find(c => c.sql.includes("from unnest($1::text[], $2::text[]) as x"))!;
    // Only the CAPTURE_WITHOUT_ACCEPTANCE candidates are looked up, scoped by workspace.
    expect(evidence.params[0]).toEqual(["t1", "t1", "t1"]);
    expect(evidence.params[1]).toEqual(["event-resolved", "manual-sent", "no-evidence"]);
    expect(evidence.params[2]).toBe("MANUAL_TREATED_AS_SENT");
  });

  it("the evidence query requires an acceptance time and an event matched to THIS message with ITS provider id", async () => {
    const { client, calls } = scripted({ attemptRows: [captured("x")], evidenced: [] });
    await findCreditMismatches(client, { matchAfterSeconds: 0 });
    const sql = calls.find(c => c.sql.includes("from unnest($1::text[], $2::text[]) as x"))!.sql;
    expect(sql).toContain(`o."acceptedAt" is not null`);
    expect(sql).toContain(`i."providerMessageId" = o."providerMessageId"`);
    expect(sql).toContain(`p."matchedScope" = 'TENANT' and p."matchedId" = o.id`);
    expect(sql).toContain(`p.status in ('PROJECTED', 'IGNORED_SIMULATOR')`);
    expect(sql).toContain(`o.status = 'SENT' and o.error = $3`);
  });

  it("other kinds are never excused by evidence, and no lookup runs without captures", async () => {
    const { client, calls } = scripted({
      attemptRows: [
        { tenantId: "t1", id: "r1", intentRef: "a", state: "RELEASED", captured: "0", accepted: 1 },
        { tenantId: "t1", id: null, intentRef: "b", state: null, captured: null, accepted: 1 },
      ],
      evidenced: [{ tenantId: "t1", intentRef: "a" }, { tenantId: "t1", intentRef: "b" }],
    });
    const result = await findCreditMismatches(client, { matchAfterSeconds: 0 });
    expect(result.findings.map(f => f.kind)).toEqual(["RELEASED_BUT_ACCEPTED", "ACCEPTED_WITHOUT_CAPTURE"]);
    expect(result.acceptedByOtherEvidence).toBe(0);
    expect(calls.some(c => c.sql.includes("from unnest($1::text[], $2::text[]) as x"))).toBe(false);
  });

  it("without read access to the comm tables the attempt comparison is skipped (UNAVAILABLE)", async () => {
    const { client } = scripted({ readable: false, attemptRows: [captured("x")], evidenced: [] });
    const result = await findCreditMismatches(client);
    expect(result.attemptChecks).toBe("UNAVAILABLE");
    expect(result.findings).toEqual([]);
  });
});
