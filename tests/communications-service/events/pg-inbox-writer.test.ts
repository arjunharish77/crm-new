import { describe, expect, it } from "vitest";
import { normalizeSesEvent } from "../../../apps/communications/src/events/normalize";
import { buildInboxInsert, createPgInboxWriter } from "../../../apps/communications/src/events/pg-inbox-writer";
import { ACCOUNT, REGION, sesEvent } from "./helpers";

// The pg InboxWriter's statement and transaction handling without a database (the database
// behaviour is proven in pg-inbox-writer-native.test.ts on a disposable PG16 as comm_service).

const rows = (() => {
  const result = normalizeSesEvent(sesEvent("Bounce", { destination: ["a@example.com", "b@example.org"] }), {
    snsMessageId: "00000000-0000-4000-8000-00000000abcd",
    account: ACCOUNT,
    region: REGION,
    receivedAt: new Date("2026-12-13T10:00:06Z"),
  });
  if (!result.ok) throw new Error(result.code);
  return result.rows;
})();

type Call = { text: string; values?: unknown[] };

function fakePool(behaviour: (call: Call) => { rowCount: number; rows: unknown[] } | Error) {
  const calls: Call[] = [];
  const releases: Array<boolean | undefined> = [];
  let connects = 0;
  const pool = {
    async connect() {
      connects += 1;
      return {
        async query(text: string, values?: unknown[]) {
          calls.push({ text, values });
          const result = behaviour({ text, values });
          if (result instanceof Error) throw result;
          return result;
        },
        release(destroy?: boolean) {
          releases.push(destroy);
        },
      };
    },
  };
  return { pool: pool as never, calls, releases, connects: () => connects };
}

describe("pg InboxWriter: statement", () => {
  it("is one multi-row insert with no conflict target, returning ids, jsonb casts for tags and payload", () => {
    const { text, values } = buildInboxInsert(rows);
    expect(text).toMatch(/^insert into comm\.provider_event_inbox \("id", "source", "transportKey", "eventFingerprint",/);
    expect(text).toMatch(/ on conflict do nothing returning id$/);
    expect(text).not.toMatch(/on conflict \(/);
    expect(text).not.toMatch(/recordedAt|dbRole/); // stamped by the trigger
    expect(text.match(/::jsonb/g)).toHaveLength(4); // tags + redactedPayload per row
    expect(values).toHaveLength(rows.length * 18);
    expect(values[0]).toBe(rows[0].id);
    expect(values[15]).toBe(JSON.stringify(rows[0].tags));
  });
});

describe("pg InboxWriter: transaction", () => {
  it("begin → insert → commit, counts duplicates, releases the client", async () => {
    const fake = fakePool(call => (call.text.startsWith("insert") ? { rowCount: 1, rows: [{ id: rows[0].id }] } : { rowCount: 0, rows: [] }));
    expect(await createPgInboxWriter(fake.pool).insert(rows)).toEqual({ inserted: 1, duplicates: 1 });
    expect(fake.calls.map(call => call.text.split(" ")[0])).toEqual(["begin", "insert", "commit"]);
    expect(fake.releases).toEqual([false]);
  });

  it("rolls back and rejects when the insert fails; nothing resolves before commit", async () => {
    const fake = fakePool(call => (call.text.startsWith("insert") ? Object.assign(new Error("check"), { code: "23514" }) : { rowCount: 0, rows: [] }));
    await expect(createPgInboxWriter(fake.pool).insert(rows)).rejects.toMatchObject({ code: "23514" });
    expect(fake.calls.map(call => call.text.split(" ")[0])).toEqual(["begin", "insert", "rollback"]);
    expect(fake.releases).toEqual([false]);
  });

  it("rejects when the commit fails", async () => {
    const fake = fakePool(call => (call.text === "commit" ? Object.assign(new Error("serialization"), { code: "40001" }) : { rowCount: 2, rows: [] }));
    await expect(createPgInboxWriter(fake.pool).insert(rows)).rejects.toMatchObject({ code: "40001" });
  });

  it("destroys the client when the connection broke", async () => {
    const fake = fakePool(call => (call.text === "begin" ? { rowCount: 0, rows: [] } : Object.assign(new Error("terminated"), { code: "57P01" })));
    await expect(createPgInboxWriter(fake.pool).insert(rows)).rejects.toThrow("terminated");
    expect(fake.releases).toEqual([true]); // rollback failed too
  });

  it("an empty call does not touch the database; an oversized call is refused", async () => {
    const fake = fakePool(() => ({ rowCount: 0, rows: [] }));
    expect(await createPgInboxWriter(fake.pool).insert([])).toEqual({ inserted: 0, duplicates: 0 });
    expect(fake.connects()).toBe(0);
    await expect(createPgInboxWriter(fake.pool).insert(Array.from({ length: 501 }, () => rows[0]))).rejects.toThrow("INBOX_TOO_MANY_ROWS");
  });
});
