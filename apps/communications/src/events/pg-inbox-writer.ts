import type { Pool, PoolClient } from "pg";
import type { InboxInsertResult, InboxRow, InboxWriter } from "./inbox-writer";

// The real InboxWriter (WP-8 §4) on comm.provider_event_inbox (migration 0172), through the
// service's own pool, which logs in as comm_service (SELECT + INSERT on the inbox only; the table
// is append-only by trigger and FORCE row security, so UPDATE/DELETE are refused anyway).
//
// Contract (inbox-writer.ts):
// - one transaction per call, i.e. per SNS message: all of its rows or none;
// - `insert … on conflict do nothing` with NO conflict target, so both unique keys dedupe:
//   (source, "transportKey") for SQS redeliveries and (source, "eventFingerprint") for the same SES
//   event published again under a new SNS MessageId;
// - inserted = rows returned by `returning id`; duplicates = the rest;
// - resolves only after COMMIT; any other error (connection, CHECK constraint such as the simulator
//   rule, privilege) rolls back and rejects, so the intake keeps the SQS message (retry → DLQ);
// - "recordedAt" and "dbRole" are stamped by the table's trigger, never sent from here.

/** Columns written, in order (camelCase = the quoted column names of 0172). */
const COLUMNS = [
  "id",
  "source",
  "transportKey",
  "eventFingerprint",
  "providerAccount",
  "providerRegion",
  "configurationSet",
  "providerMessageId",
  "eventType",
  "bounceType",
  "occurredAt",
  "receivedAt",
  "recipientHash",
  "recipientDomain",
  "isSimulator",
  "tags",
  "redactedPayload",
  "schemaVersion",
] as const;

/** One SES event has at most 100 recipients (normalize.ts); keep a statement well below pg's 65 535 parameters. */
export const INBOX_MAX_ROWS_PER_CALL = 500;

function values(row: InboxRow): unknown[] {
  return [
    row.id,
    row.source,
    row.transportKey,
    row.eventFingerprint,
    row.providerAccount,
    row.providerRegion,
    row.configurationSet,
    row.providerMessageId,
    row.eventType,
    row.bounceType,
    row.occurredAt,
    row.receivedAt,
    row.recipientHash,
    row.recipientDomain,
    row.isSimulator,
    JSON.stringify(row.tags),
    JSON.stringify(row.redactedPayload),
    row.schemaVersion,
  ];
}

/** Builds the single multi-row statement (exported for the unit test). */
export function buildInboxInsert(rows: readonly InboxRow[]): { text: string; values: unknown[] } {
  const params: unknown[] = [];
  const tuples = rows.map(row => {
    const start = params.length;
    params.push(...values(row));
    const placeholders = COLUMNS.map((column, index) => {
      const n = `$${start + index + 1}`;
      return column === "tags" || column === "redactedPayload" ? `${n}::jsonb` : n;
    });
    return `(${placeholders.join(", ")})`;
  });
  const columns = COLUMNS.map(column => `"${column}"`).join(", ");
  return {
    text: `insert into comm.provider_event_inbox (${columns}) values ${tuples.join(", ")} on conflict do nothing returning id`,
    values: params,
  };
}

export function createPgInboxWriter(pool: Pick<Pool, "connect">): InboxWriter {
  return {
    async insert(rows: readonly InboxRow[]): Promise<InboxInsertResult> {
      if (rows.length === 0) return Object.freeze({ inserted: 0, duplicates: 0 });
      if (rows.length > INBOX_MAX_ROWS_PER_CALL) throw new Error("INBOX_TOO_MANY_ROWS");
      const statement = buildInboxInsert(rows);
      const client: PoolClient = await pool.connect();
      let broken = false;
      try {
        await client.query("begin");
        try {
          const result = await client.query<{ id: string }>(statement.text, statement.values);
          await client.query("commit");
          const inserted = result.rowCount ?? result.rows.length;
          return Object.freeze({ inserted, duplicates: rows.length - inserted });
        } catch (error) {
          try {
            await client.query("rollback");
          } catch {
            broken = true; // the connection is unusable; destroy it instead of returning it to the pool
          }
          throw error;
        }
      } catch (error) {
        broken ||= isConnectionError(error);
        throw error;
      } finally {
        client.release(broken);
      }
    },
  };
}

function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  // SQLSTATE class 08 (connection exception) or a Node socket error.
  return typeof code === "string" && (code.startsWith("08") || /^E[A-Z]+$/.test(code));
}
