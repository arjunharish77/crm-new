import { redactForLog } from "@/lib/log-redaction";
import type { Queryable } from "@/lib/db/query";

// BE-12 (product readiness audit): once any statement fails inside a Postgres transaction, the
// whole transaction is aborted. Catching the error in JavaScript does not undo that, and COMMIT on
// an aborted transaction is answered with ROLLBACK and no error -- so code that swallowed an error
// "successfully" saved nothing. Two tools:
//   - assertCommitted: withTransaction/runScoped call it on the COMMIT result and throw instead of
//     returning normally when the commit was really a rollback.
//   - bestEffort: runs a genuinely optional piece of work (an anomaly flag, a fallback message)
//     under a savepoint, so its failure rolls back only that piece and the transaction carries on.

export class TransactionRolledBackError extends Error {
  constructor() {
    super("TRANSACTION_ROLLED_BACK");
    this.name = "TransactionRolledBackError";
  }
}

export function assertCommitted(result: { command?: string } | null | undefined) {
  const command = result && typeof result.command === "string" ? result.command.toUpperCase() : null;
  if (command && command !== "COMMIT") throw new TransactionRolledBackError();
}

let savepointCounter = 0;

function pgCode(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: { error?: { code?: string } } } | null;
  return value?.code ?? value?.cause?.error?.code;
}

function reportBestEffortFailure(label: string, error: unknown) {
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level: "error",
    msg: "BEST_EFFORT_FAILED",
    label,
    error: redactForLog(error instanceof Error ? error.message : String(error)),
  }));
}

// Runs `fn` so that its failure can never abort the caller's transaction:
//   - no client: plain call, failure logged and swallowed;
//   - a client inside a transaction: `savepoint` → fn → `release`; on failure
//     `rollback to savepoint` (undoes only fn's statements), logged, returns undefined;
//   - a client that is not in a transaction (SAVEPOINT answers 25P01): plain call as above;
//   - a transaction that is ALREADY aborted (25P02): rethrown -- it is broken before we got here
//     and must fail loudly, not be hidden.
export async function bestEffort<T>(
  client: Queryable | undefined,
  label: string,
  fn: (client: Queryable | undefined) => Promise<T>,
): Promise<T | undefined> {
  if (!client) {
    try {
      return await fn(undefined);
    } catch (error) {
      reportBestEffortFailure(label, error);
      return undefined;
    }
  }
  savepointCounter = (savepointCounter + 1) % 1_000_000_000;
  const name = `best_effort_${savepointCounter}`;
  try {
    await client.query(`savepoint ${name}`);
  } catch (error) {
    if (pgCode(error) !== "25P01") throw error;
    try {
      return await fn(client);
    } catch (inner) {
      reportBestEffortFailure(label, inner);
      return undefined;
    }
  }
  try {
    const result = await fn(client);
    await client.query(`release savepoint ${name}`);
    return result;
  } catch (error) {
    await client.query(`rollback to savepoint ${name}`);
    await client.query(`release savepoint ${name}`);
    reportBestEffortFailure(label, error);
    return undefined;
  }
}
