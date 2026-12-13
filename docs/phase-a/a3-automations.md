# A3 — Automation engine (src/lib/repositories/automations-postgres.ts and friends)

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

> **Amended after owner decisions 3, 15 + 17 and 16 (2026-12-03):**
> - Only workspace admins publish automations or make them live (A3-11).
> - Each webhook step chooses **wait for the response** or **send in the background**, with the outbox built in phase A (A3-10a–c replace A3-10).
> - Automation events above the per-minute limit are **queued and run shortly after**, not skipped (A3-13 replaced).
>
> Migrations 0155 and 0156 are added. The effort rises from 4–5 to about 8–9 developer-days.

The automation engine (`src/lib/repositories/automations-postgres.ts`) is where a workspace's rules turn into writes, messages, commissions and outbound calls. The audit found it unsafe in five ways, all confirmed against the current code. Three extra bugs found while reading are noted in the tasks.

| Finding | What's wrong today | Fixed by |
|---|---|---|
| BE-12 (High) | Errors swallowed inside a transaction make Postgres throw the whole transaction away while the API says "saved". 8 such sites (listed in A3-2). | A3-1 (`bestEffort` savepoints + `withTransaction` throws if COMMIT was a ROLLBACK), A3-2 |
| BE-1 (Critical) | "Update field" steps write **any** column, with the name pasted into SQL (move leads to another workspace, run SQL). | A3-3 (allow-list, quoting, custom fields, audit row at run time), A3-4 (checked at publish), A3-5 (report on existing automations), A3-11 (only admins make automations live) |
| BE-4 (High) | Distribute, commission, points and badge steps never ran; runs still showed "Completed". | A3-6 (unhandled steps fail loudly; run history shows why), A3-7, A3-8 (commission recorded **once** per deal and partner), A3-9 |
| SEC-6 / BE-5 (High) | Webhook step: no SSRF guard, no timeout, follows redirects, errors count as success, runs inside the run's transaction; any automation editor can send every new lead to their own server. | A3-10a ("wait": `safeOutboundFetch`, 10 s, no redirects, made with **no transaction open**; a failure stops the run and keeps the earlier steps), A3-10b ("background": `WebhookOutbox`, 5 tries over about an hour, run history + admin notification; migration **0155**), A3-10c (builder choice + save-time checks), A3-11 (only workspace admins publish) |
| BE-3 (Critical) | Delayed steps can run twice; a step failing with a database error retries every minute forever. | A3-12 (atomic claim + lease, outcome written outside the failed transaction, lease recovery; migration **0154**) |
| BE-32 (Medium) | Above 1,000 events/min a workspace's automations are silently skipped. | A3-13 (the overflow is queued, shown as "Queued (rate limit)", and run in order, taking turns between workspaces; migration **0156**) |

A3-14 is a real-database smoke test covering all of it.

| Task | What | Effort |
|---|---|---|
| A3-1 | `bestEffort` savepoints + COMMIT guard | S (2 h) |
| A3-2 | Remove the 8 swallowed errors on transaction clients | S (4 h) |
| A3-3 | Update steps: allow-list, quoting, custom fields, audit (run time) | M (4 h) |
| A3-4 | Same check at live create / publish; builder field list | S (3 h) |
| A3-5 | Report on existing automations (script) | S (2 h) |
| A3-6 | Unhandled steps fail loudly; run history shows the error | S (2 h) |
| A3-7 | Distribute steps | M (4 h) |
| A3-8 | Commission step, once per deal and partner | M (4 h) |
| A3-9 | Points and badges steps | M (4 h) |
| A3-11 | **Amended (decision 3):** only workspace admins publish, create live, change a live workflow or switch one on | S (2 h) |
| A3-12 | Delayed steps: claim, lease, outcome outside the failed transaction (0154) | M (6 h) |
| A3-10a | **Replaces A3-10 (decisions 15 + 17):** "wait" webhook through `safeOutboundFetch`; segmented runner (commit before the call, keep earlier steps on failure); delayed-step checkpoints | L (1.5 d) |
| A3-10b | **New (decisions 15 + 17):** "background" webhook through `WebhookOutbox` (0155), retries, attempt log, run history, admin notification | M (1 d) |
| A3-10c | **New (decisions 15 + 17):** "When it runs" in the step dialog; save-time webhook checks | S (4 h) |
| A3-13 | **Replaced (decision 16):** queue the overflow (0156); backlog worker, fair across workspaces, in order | M–L (1–1.5 d) |
| A3-14 | Real-database smoke test (28 checks) | S (4 h) |

**Order:** A3-1 → A3-2 → A3-3 → A3-4 → A3-5 → A3-6 → A3-7 → A3-8 → A3-9 → A3-11 → A3-12 → **A6-2a** (from section A6, `safeOutboundFetch`) → A3-10a → A3-10b → A3-10c → A3-13 → A3-14.
- A3-10a comes after A3-12, because its segmented runner also drives A3-12's delayed-step resumes.
- A3-13 comes after A3-10a, because it runs queued events through the same runner.
- **A3-6 must not be deployed without A3-7…A3-9**: it makes the five unimplemented steps fail loudly until they are implemented.
- **A3-10a, A3-10b and A3-10c ship together.**

**Size:** about **8–9 developer-days** including the smoke test (was 4–5).

**Migrations:** 0154 (A3-12), **0155** (A3-10b, `WebhookOutbox` columns), **0156** (A3-13, `AutomationEventBacklog`).

What customers will notice after deploy:
- Commission, points, badge and distribute steps start doing real work going forward.
- Only **workspace admins** can publish automations or switch them on; others save drafts.
- Each webhook step has a **When it runs** choice:
  - **Wait for the response** (every existing step): a refused, failing or slow (>10 s) endpoint stops the run at that step, and what earlier steps did is kept;
  - **Send in the background**: the run carries on, the CRM retries for about an hour, and admins are told if it never gets through.
- Update steps on system columns or score fields fail at publish or run.
- Large imports show **Queued (rate limit)** runs that then run within minutes, in order.

Run `npx tsx scripts/automation-workflow-audit.ts` against production first (A3-5) to see which existing automations are affected.

## Conventions used in this section

- Repo root for every command: `/Users/arjunh/Documents/crm/crm`. Use `/usr/bin/grep`, not the shell's `grep`.
- Do the tasks in the order given in the section summary: later tasks build on the helpers made by earlier ones. A3-1 comes before everything; A3-3 before A3-4/A3-5; A3-6 before A3-7…A3-10c; A6-2a before A3-10a.
- Migrations: A3-12 needs 0154, A3-10b needs 0155 and A3-13 needs 0156.
- Line numbers below are from the code as read on 2026-12-03. Re-find by the quoted code if they've moved.
- Unit tests: `npx vitest run tests/<file>.test.ts`. Real-database checks: `npx tsx scripts/<name>-smoke.ts` (local Postgres, after `npm run db:migrate:local`).
- No git steps. The owner commits.

---

### Task A3-1: Transaction safety helpers — `bestEffort` savepoints and a COMMIT guard  (fixes: BE-12, part 1)

**Why:** When a statement fails inside a Postgres transaction, the whole transaction is aborted. Catching the error in JavaScript doesn't undo that, and `COMMIT` then quietly answers `ROLLBACK`. So today an API can return "saved" when nothing was saved. This task adds (a) a helper that runs a "nice to have" statement inside a savepoint so its failure can't poison the transaction, and (b) a check that makes `withTransaction` throw if `COMMIT` came back as `ROLLBACK`.

**Verified against code:** `src/lib/db/transaction.ts:12-31` just runs `commit` and returns. `src/lib/db/query.ts:39-55` (`runScoped`, used only when `ENFORCE_TENANT_RLS=true`) has the same pattern. node-postgres reports the command tag in `result.command`; for a `COMMIT` on an aborted transaction Postgres sends the tag `ROLLBACK` and no error. Finding is correct.

**Files:**
- Create: `src/lib/db/transaction-safety.ts`
- Modify: `src/lib/db/transaction.ts` (lines 12-31, `withTransaction`)
- Modify: `src/lib/db/query.ts` (lines 39-55, `runScoped`)
- Test: `tests/transaction-safety.test.ts` (new)

**Interfaces:**
- Produces:
  - `export class TransactionRolledBackError extends Error` — `message === "TRANSACTION_ROLLED_BACK"`.
  - `export function assertCommitted(result: { command?: string } | null | undefined): void`
  - `export async function bestEffort<T>(client: Queryable | undefined, label: string, fn: (client: Queryable | undefined) => Promise<T>): Promise<T | undefined>`
- Consumes: `Queryable` from `@/lib/db/query`.
- The helpers live in their own module (not `transaction.ts`) on purpose: many tests `vi.mock("@/lib/db/transaction")` with only `withTransaction`/`withAdvisoryLock`, and an import from that mocked module would break them.

- [ ] **Step 1: failing test** — create `tests/transaction-safety.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const poolMocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() };
  return { client, getPool: vi.fn(() => ({ connect: vi.fn(async () => client) })) };
});
vi.mock("@/lib/db/pool", () => ({ getPool: poolMocks.getPool, getRuntimePool: poolMocks.getPool }));

function pgError(code: string, message = "pg error") {
  return Object.assign(new Error(message), { code });
}

describe("assertCommitted", () => {
  it("accepts a COMMIT result and results without a command tag", async () => {
    const { assertCommitted } = await import("@/lib/db/transaction-safety");
    expect(() => assertCommitted({ command: "COMMIT" })).not.toThrow();
    expect(() => assertCommitted(undefined)).not.toThrow();
    expect(() => assertCommitted({} as any)).not.toThrow();
  });

  it("throws TRANSACTION_ROLLED_BACK when COMMIT was answered with ROLLBACK", async () => {
    const { assertCommitted, TransactionRolledBackError } = await import("@/lib/db/transaction-safety");
    expect(() => assertCommitted({ command: "ROLLBACK" })).toThrow(TransactionRolledBackError);
    expect(() => assertCommitted({ command: "ROLLBACK" })).toThrow("TRANSACTION_ROLLED_BACK");
  });
});

describe("withTransaction commit guard", () => {
  beforeEach(() => {
    poolMocks.client.query.mockReset();
    poolMocks.client.release.mockReset();
  });

  it("throws instead of returning when the transaction was silently rolled back", async () => {
    poolMocks.client.query.mockImplementation(async (sql: string) => ({ command: sql === "commit" ? "ROLLBACK" : "SELECT", rows: [] }));
    const { withTransaction } = await import("@/lib/db/transaction");
    await expect(withTransaction({ id: "u1", tenantId: "t1" } as any, async () => "saved")).rejects.toThrow("TRANSACTION_ROLLED_BACK");
    expect(poolMocks.client.release).toHaveBeenCalledTimes(1);
  });

  it("returns the callback's result when COMMIT succeeds", async () => {
    poolMocks.client.query.mockImplementation(async (sql: string) => ({ command: sql === "commit" ? "COMMIT" : "SELECT", rows: [] }));
    const { withTransaction } = await import("@/lib/db/transaction");
    await expect(withTransaction({ id: "u1", tenantId: "t1" } as any, async () => "saved")).resolves.toBe("saved");
  });
});

describe("bestEffort", () => {
  it("without a client: runs the work and swallows (and logs) its failure", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(bestEffort(undefined, "test", async () => { throw new Error("boom"); })).resolves.toBeUndefined();
    await expect(bestEffort(undefined, "test", async () => 42)).resolves.toBe(42);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("inside a transaction: wraps the work in a savepoint and rolls back only that part on failure", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = { query: vi.fn(async () => ({ rows: [], command: "SAVEPOINT" })) };
    const result = await bestEffort(client as any, "audit_flag", async (c) => {
      expect(c).toBe(client);
      throw pgError("23503", "fk violation");
    });
    expect(result).toBeUndefined();
    const statements = client.query.mock.calls.map((call: any[]) => String(call[0]));
    expect(statements[0]).toMatch(/^savepoint best_effort_\d+$/);
    expect(statements[1]).toMatch(/^rollback to savepoint best_effort_\d+$/);
    expect(statements[2]).toMatch(/^release savepoint best_effort_\d+$/);
    errorSpy.mockRestore();
  });

  it("inside a transaction: releases the savepoint and returns the value on success", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    await expect(bestEffort(client as any, "ok", async () => "done")).resolves.toBe("done");
    const statements = client.query.mock.calls.map((call: any[]) => String(call[0]));
    expect(statements).toHaveLength(2);
    expect(statements[1]).toMatch(/^release savepoint best_effort_\d+$/);
  });

  it("a client that is not in a transaction (25P01) just runs the work", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async (sql: string) => { if (sql.startsWith("savepoint")) throw pgError("25P01"); return { rows: [] }; }) };
    await expect(bestEffort(client as any, "autocommit", async () => "ran")).resolves.toBe("ran");
  });

  it("an already-aborted transaction (25P02) is not hidden: the error propagates", async () => {
    const { bestEffort } = await import("@/lib/db/transaction-safety");
    const client = { query: vi.fn(async () => { throw pgError("25P02", "current transaction is aborted"); }) };
    await expect(bestEffort(client as any, "aborted", async () => "never")).rejects.toThrow("current transaction is aborted");
  });
});
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/transaction-safety.test.ts` → fails with `Failed to resolve import "@/lib/db/transaction-safety"` (and the withTransaction guard test would resolve `"saved"` instead of rejecting).

- [ ] **Step 3: implementation**

Create `src/lib/db/transaction-safety.ts`:

```ts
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
    error: error instanceof Error ? error.message : String(error),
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
```

Modify `src/lib/db/transaction.ts` — add the import and check the commit result:

```ts
import type { PoolClient } from "pg";
import type { AppUserContext } from "@/lib/db/context";
import { getPool } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
```

and inside `withTransaction` replace

```ts
    const result = await fn(client);
    await client.query("commit");
    return result;
```

with

```ts
    const result = await fn(client);
    // BE-12: COMMIT on an aborted transaction answers ROLLBACK without an error. Throw so the
    // caller (and the API) never reports success for work that was thrown away.
    assertCommitted(await client.query("commit"));
    return result;
```

(The existing `catch` then runs `rollback` — harmless, Postgres only warns "no transaction in progress" — and rethrows.)

Modify `src/lib/db/query.ts` — add `import { assertCommitted } from "@/lib/db/transaction-safety";` next to the other imports, and in `runScoped` replace `await client.query("commit");` with `assertCommitted(await client.query("commit"));`.

`transaction-safety.ts` imports only a *type* from `query.ts`, so there is no runtime import cycle.

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/transaction-safety.test.ts` → all 9 tests pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .                      # no errors
npx vitest run tests/automations-postgres.test.ts tests/distribution-engine-postgres.test.ts tests/lead-atomic-writes.test.ts   # still green (they mock transaction.ts or pass a fake client)
npm run test                               # green; a test that fakes a client whose query("commit") returns {command:"ROLLBACK"} would now fail — none is expected; if one does, it was asserting the buggy behaviour, fix the fake
```

What workspaces notice: nothing when things work. When a transaction was silently thrown away, the request now fails with a 500 (`TRANSACTION_ROLLED_BACK` in the server log) instead of a false "saved". A3-2 removes the known causes.

---
### Task A3-2: Remove every swallowed error that runs on a transaction's client  (fixes: BE-12, part 2)

> **Coordinator note:** this task also edits `forms-postgres.ts` (rows 6–7) and `communications.ts` (row 8). Do it before section A2 (forms) and before A4-1/A4-3 (communications), so those tasks start from the fixed lines.

**Why:** These are the places that catch an error from a statement that ran on a transaction's connection. Each one can turn a failed "nice to have" write into a silently thrown-away save. With A3-1's guard they would now surface as 500s, so each is fixed at the source: either the error is allowed to fail the operation (audit rows for automation changes) or the work runs under `bestEffort` (genuinely optional work).

**How the list was built (re-run it before starting; it must print exactly the sites below):**

```
cd /Users/arjunh/Documents/crm/crm
find src -name "*.ts" -o -name "*.tsx" | while read f; do perl -0777 -ne 'while (/(?:await|void|return)\s+([^;]{0,1500}?)\.catch\(/g) { my $s=$1; my $pos=pos(); if ($s =~ /[,(]\s*(client|tx|trx|txClient|options\.client|input\.client|db)\s*[,)]/s) { my $pre=substr($_,0,$pos); my $line=($pre =~ tr/\n//)+1; my $first=(split /\n/, $s)[0]; print "$ARGV:$line: $first\n"; } }' "$f"; done
```

Output on 2026-12-03 and what to do with each:

| # | Site | Inside a transaction? | Action |
|---|------|----------------------|--------|
| 1 | `src/lib/repositories/automations-postgres.ts:1237` `createAuditLog(... "CREATE", "AUTOMATION" ..., client).catch(() => undefined)` | yes (`createAutomationForTenant`) | remove `.catch` — the audit row must be written or the create fails |
| 2 | `automations-postgres.ts:1298` `createAuditLog(... "PUBLISH" ..., client).catch(...)` | yes (`publishAutomationForTenant`) | remove `.catch` |
| 3 | `automations-postgres.ts:1363` `createAuditLog(... "UPDATE" ..., client).catch(...)` | yes (`updateAutomationForTenant`) | remove `.catch` |
| 4 | `automations-postgres.ts:809-813` `queueCommunicationForTenant(user, {...case ack...}, client).catch(() => undefined)` | yes (every live automation run) | `bestEffort(client, "case_automation_message", ...)` |
| 5 | `src/lib/repositories/leads-postgres.ts:251` `flagAuditLogIfAnomalous(id, user.id, action, client).catch(() => undefined)` | yes (every lead/opportunity write that audits with a client) | only the limiter call is guarded; the flag `update` runs under `bestEffort` |
| 6 | `src/lib/repositories/forms-postgres.ts:139-145` `createFormAuditLog` → `execute(insert AuditLog, ..., client).catch(() => undefined)` | yes (public form submission, `withTransaction` at :574) | `bestEffort(client, "form_audit_log", ...)` (decision: a form submission must not be lost because its audit row failed) |
| 7 | `forms-postgres.ts:648` `resolveLeadStatusForWrite(tenantId, status, null, client).catch(() => null)` | yes | `(await bestEffort(client, "form_status_resolve", ...)) ?? null` |
| 8 | `src/lib/server/communications.ts:912-929` fallback re-queue `queueCommunicationForTenant(user, {...fallback...}, client).catch(() => undefined)` | yes when the caller passed its client (automations do) | `bestEffort(client, "communication_fallback", ...)` |
| — | `communications.ts:1151` `work(activities, client).catch(...)` inside `logMessageActivity` | only reached when `savepoint` failed (not in a transaction) | already correct — leave |
| — | `forms-postgres.ts:872` `updateReturning(...).catch(e => { if ACTIVITY_NOT_FOUND return null; throw e })` | the swallowed error is thrown by JS after a 0-row update, not by Postgres | not a BE-12 site — leave |

Not in scope (no transaction client is passed, so the work runs on its own connection and can't poison a transaction): `automations-postgres.ts:500, 502, 750, 794, 830, 886, 1386, 1402, 1414`. They have a different problem (work outside the automation's transaction, BE-2 pattern) — see "Risks / notes".

**Files:**
- Modify: `src/lib/repositories/automations-postgres.ts` (lines 798-815, 1237, 1298, 1363; imports lines 1-7)
- Modify: `src/lib/repositories/leads-postgres.ts` (lines 214-268: `createAuditLog`, `flagAuditLogIfAnomalous`)
- Modify: `src/lib/repositories/forms-postgres.ts` (lines 129-146, 646-651; imports lines 1-12)
- Modify: `src/lib/server/communications.ts` (lines 912-929; imports)
- Test: `tests/audit-log-impersonation.test.ts` (extend), `tests/automations-postgres.test.ts` (extend)

**Interfaces:** Consumes `bestEffort` from `@/lib/db/transaction-safety` (A3-1). Produces nothing new. `flagAuditLogIfAnomalous` keeps its signature but no longer throws.

- [ ] **Step 1: failing tests**

Append to `tests/audit-log-impersonation.test.ts` (inside the file, after the existing `describe("createAuditLog anomaly flagging", ...)` block):

```ts
describe("createAuditLog inside a transaction (BE-12)", () => {
  const user = { id: "user-1", tenantId: "tenant-a" };

  it("runs the anomaly flag under a savepoint, so a failing flag can't abort the caller's transaction", async () => {
    rateLimitMocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 600 });
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    dbMocks.execute
      .mockResolvedValueOnce(1) // the AuditLog insert
      .mockRejectedValueOnce(Object.assign(new Error("flag update failed"), { code: "XX000" })); // the flag update
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(createAuditLog(user, "DELETE", "LEAD", "lead-1", null, null, null, client as any)).resolves.toBeUndefined();

    const statements = client.query.mock.calls.map((call: any[]) => String(call[0]));
    expect(statements.some((sql) => /^savepoint best_effort_\d+$/.test(sql))).toBe(true);
    expect(statements.some((sql) => /^rollback to savepoint best_effort_\d+$/.test(sql))).toBe(true);
    errorSpy.mockRestore();
  });

  it("a rate limiter outage never fails or flags the write", async () => {
    rateLimitMocks.checkRateLimit.mockRejectedValueOnce(new Error("redis down"));
    await expect(createAuditLog(user, "DELETE", "LEAD", "lead-1", null, null, null)).resolves.toBeUndefined();
    expect(dbMocks.execute).toHaveBeenCalledTimes(1); // only the insert
  });
});
```

Append to `tests/automations-postgres.test.ts`, inside the top-level `describe`:

```ts
  it("publishing fails (instead of reporting success) when its audit row can't be written (BE-12)", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("for update")) return { id: "automation-1", tenantId: "tenant-1", name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] }, draft: { name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] } }, publishedVersion: 1 };
      if (text.includes('update "AutomationV2"')) return { id: "automation-1", publishedVersion: 2 };
      return null;
    });
    executeMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('insert into "AuditLog"')) throw new Error("audit insert failed");
      return 1;
    });

    const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
    await expect(publishAutomationForTenant({ id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any, "automation-1")).rejects.toThrow("audit insert failed");
  });
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/audit-log-impersonation.test.ts tests/automations-postgres.test.ts`
→ the savepoint test fails (`statements` has no `savepoint ...`; today the flag update is called with `.catch`, no savepoint), the limiter-outage test may pass already (it's a guard against regressions), and the publish test fails with "promise resolved ... instead of rejecting".

- [ ] **Step 3: implementation**

1. `src/lib/repositories/automations-postgres.ts`
   - Add to the imports: `import { bestEffort } from "@/lib/db/transaction-safety";`
   - Line 1237: `await createAuditLog(user, "CREATE", "AUTOMATION", row.id, null, row, null, client);`
   - Line 1298: `await createAuditLog(user, "PUBLISH", "AUTOMATION", id, definitionOf(existing), definition, { version }, client);`
   - Line 1363: `await createAuditLog(user, "UPDATE", "AUTOMATION", row.id, existing, row, Object.keys(diff).length ? diff : null, client);`
   - Lines 808-813 (case acknowledgement/response) become:

```ts
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    // Best effort: a failed acknowledgement never fails the case automation, and runs under a
    // savepoint so its failure can't abort the run's transaction (BE-12).
    await bestEffort(client, "case_automation_message", (c) => queueCommunicationForTenant(user, {
      channel, recipient, subject: `Case #${caseRow.caseNumber}: ${caseRow.subject}`, body,
      sourceType: type === "send_case_acknowledgement" ? "CASE_AUTO_ACK" : "CASE_AUTOMATION_RESPONSE",
      sourceId: entityId, entityType: "CASE", entityId,
    }, c));
    return;
```

2. `src/lib/repositories/leads-postgres.ts`
   - Add `import { bestEffort } from "@/lib/db/transaction-safety";`
   - In `createAuditLog`, replace `await flagAuditLogIfAnomalous(id, user.id, action, client).catch(() => undefined);` with `await flagAuditLogIfAnomalous(id, user.id, action, client);`
   - Replace `flagAuditLogIfAnomalous` with:

```ts
async function flagAuditLogIfAnomalous(auditLogId: string, userId: string, action: string, client?: Queryable) {
  let allowed = true;
  try {
    allowed = (await checkRateLimit({
      key: `audit-anomaly:${userId}:${action}`,
      limit: ANOMALY_ACTION_LIMIT,
      windowSeconds: ANOMALY_WINDOW_SECONDS,
    })).allowed;
  } catch {
    // The limiter being unavailable never blocks or flags a write.
    return;
  }
  if (allowed) return;
  // BE-12: the flag is optional; under a savepoint its failure can't abort the caller's transaction.
  await bestEffort(client, "audit_anomaly_flag", (c) => execute(`update "AuditLog" set flagged = true, "flagReason" = $1 where id = $2`, [
    `More than ${ANOMALY_ACTION_LIMIT} "${action}" actions by this user within ${ANOMALY_WINDOW_SECONDS / 60} minutes`,
    auditLogId,
  ], c));
}
```

3. `src/lib/repositories/forms-postgres.ts`
   - Add `import { bestEffort } from "@/lib/db/transaction-safety";`
   - `createFormAuditLog` body becomes:

```ts
  if (!actorId) return;
  // A public submission is never lost because its audit row failed; the savepoint keeps the
  // submission's transaction alive if it does (BE-12).
  await bestEffort(client, "form_audit_log", (c) => execute(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, $4, $5, $6, null, $7, null, $8, $9)`,
    [randomUUID(), tenantId, actorId, action, entityType, entityId, after, { source: "FORM" }, new Date().toISOString()],
    c,
  ));
```

   - Line 648 becomes:

```ts
        const resolved = (await bestEffort(client, "form_status_resolve", (c) => resolveLeadStatusForWrite(tenantId, updatePayload.status, null, c))) ?? null;
```

4. `src/lib/server/communications.ts`
   - Add `import { bestEffort } from "@/lib/db/transaction-safety";`
   - Lines 912-929 become:

```ts
    if (input.fallback && input.fallback.immediate !== false) {
      const fallback = input.fallback;
      await bestEffort(client, "communication_fallback", (c) => queueCommunicationForTenant(
        user,
        {
          channel: fallback.channel,
          recipient: fallback.recipient,
          subject: fallback.subject ?? null,
          body: fallback.body,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          entityType: input.entityType,
          entityId: input.entityId,
          payload: { fallbackFromOutboxId: row.id, fallbackReason: fatigueReason || "SUPPRESSED" },
        },
        c,
      ));
    }
```

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/audit-log-impersonation.test.ts tests/automations-postgres.test.ts tests/forms-postgres.test.ts` → all pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .        # no errors
npm run lint:crm             # no new warnings
npm run test                 # green
# Re-run the perl search from the top of this task: only communications.ts:1151 and forms-postgres.ts:872 remain.
npx tsx scripts/automation-drafts-smoke.ts   # "automation-drafts-smoke: N checks passed"
```

What workspaces notice: nothing in normal use. If an automation's audit row can't be written, create/publish/update now shows an error instead of a false "Published".

---
### Task A3-3: Update steps may only write allowed fields — run-time enforcement  (fixes: BE-1, run-time half)

**Why:** "Update lead/opportunity/field" steps take the column name straight from the step's settings and paste it into SQL. Anyone who can edit automations can set `tenantId`, `deletedAt`, `id`, … on every new lead, or break out of the quoted name and run their own SQL. This task makes the engine refuse any column that isn't on an allow-list, quotes column names properly, writes custom fields through the custom-field repository (they were never written at all — the builder offers them but the engine tried to write a column of that name and failed), and leaves an audit row for each automation update.

**Verified against code:** confirmed. `normalizePatchField` (`automations-postgres.ts:283-285`) only strips a prefix; `updateTable` (`:287-303`) builds `"${column}" = $n` from patch keys; `update_field`/`update_lead`/`update_opportunity` (`:319-331`), `update_activity` (`:333-342`) and `clear_field` (`:344-355`) pass node-supplied names in. Two extra bugs found while reading: (1) the builder offers custom fields and `predictiveScore.*` for update steps (`use-automation-builder.tsx:1032-1040`, `builder-shared.tsx:70-100`) but the engine can't write either (no such columns) — such steps always fail today; (2) `update_field` on an activity/task trigger used the *activity's* id as the lead id (`:322`).

**Scope decision (right-sized for phase A):** allow-list + quoting + custom fields + audit row, all inside the automation's own transaction. **Not** routed through `updateLeadForTenant`/`updateOpportunityForTenant`: those open their own transaction on another connection (can't see the run's uncommitted changes and can deadlock with it — the BE-2 pattern), fire `LEAD_UPDATED` automations again, and apply the *acting user's* field permissions, which for worker-resumed runs is a stand-in user. Listed as a follow-up.

**The allow-list** (same fields the import updater already allows, `src/lib/server/crm.ts:1671-1677`, plus `score` for leads because the builder offers it and `increment_score` already writes it):

| Table | A step may set | The engine also writes itself |
|---|---|---|
| Lead | name, email, phone, company, source, status, ownerId, score + the tenant's lead custom fields | tags, updatedAt |
| Opportunity | title, amount, expectedCloseDate, priority, stageId, ownerId + opportunity custom fields | updatedAt |
| Activity | outcome, notes, dueAt, completedAt + activity custom fields | updatedAt |
| Task | (only via `update_task`, already filtered at `:638`) title, description, status, priority, ownerId, dueAt, reminderAt | completedAt, completedBy, updatedAt |

**Files:**
- Create: `src/lib/server/automation-writable-fields.ts`
- Modify: `src/lib/repositories/automations-postgres.ts` — imports (1-7), `normalizePatchField`/`updateTable` (283-303), `update_*` branches (319-355)
- Test: `tests/automation-writable-fields.test.ts` (new), `tests/automations-postgres.test.ts` (extend)

**Interfaces:**
- Produces (in `automation-writable-fields.ts`):
  - `export type AutomationRecordTable = "Lead" | "Opportunity" | "Activity"`
  - `export type AutomationWritableTable = AutomationRecordTable | "Task"`
  - `export const AUTOMATION_STEP_WRITABLE_FIELDS: Record<AutomationRecordTable, readonly string[]>`
  - `export class AutomationFieldNotWritableError extends Error` — `message` is `` `AUTOMATION_FIELD_NOT_WRITABLE:${table}.${field}` ``, with `.table` and `.field`
  - `export function normalizeAutomationField(field: string): string`
  - `export function isStepWritableStandardField(table: AutomationRecordTable, field: string): boolean`
  - `export function assertEngineWritableColumn(table: AutomationWritableTable, column: string): void`
  - `export function quoteIdent(name: string): string`
- Consumes: `saveCustomFieldValues(tenantId, object, recordId, entityTypeId, values, client)` from `src/lib/repositories/custom-field-values-postgres.ts:72` (returns the keys it saved; ignores unknown keys — we treat "not saved" as "not writable").
- Changes: `updateTable(...)` now returns `Promise<number>` (rows updated) and throws `AutomationFieldNotWritableError`.
- Produces (in `automations-postgres.ts`): `export async function resolveAutomationActor(user: TenantUser, automationId: string | null, client?: Queryable): Promise<TenantUser>` — the real user to attribute an automation's audit/ledger rows to (see the code comment). In unit tests `queryOneMock` returns `null` for it, which keeps the acting user.

- [ ] **Step 1: failing tests**

Create `tests/automation-writable-fields.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  AUTOMATION_STEP_WRITABLE_FIELDS,
  AutomationFieldNotWritableError,
  assertEngineWritableColumn,
  isStepWritableStandardField,
  normalizeAutomationField,
  quoteIdent,
} from "@/lib/server/automation-writable-fields";

describe("automation writable fields", () => {
  it("lets steps set the fields the record forms and imports allow", () => {
    expect(AUTOMATION_STEP_WRITABLE_FIELDS.Lead).toEqual(["name", "email", "phone", "company", "source", "status", "ownerId", "score"]);
    expect(isStepWritableStandardField("Opportunity", "stageId")).toBe(true);
    expect(isStepWritableStandardField("Activity", "outcome")).toBe(true);
  });

  it("never lets a step set system columns", () => {
    for (const column of ["id", "tenantId", "deletedAt", "mergedIntoId", "createdBy", "objectId", "updatedAt", "tags"]) {
      expect(isStepWritableStandardField("Lead", column)).toBe(false);
    }
    expect(isStepWritableStandardField("Activity", "typeId")).toBe(false);
  });

  it("lets the engine write its own columns but nothing else", () => {
    expect(() => assertEngineWritableColumn("Lead", "tags")).not.toThrow();
    expect(() => assertEngineWritableColumn("Task", "completedBy")).not.toThrow();
    expect(() => assertEngineWritableColumn("Lead", "tenantId")).toThrow(AutomationFieldNotWritableError);
    expect(() => assertEngineWritableColumn("Lead", 'status" = (select 1), "name')).toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.status\" = (select 1), \"name");
  });

  it("strips the record prefix the builder uses", () => {
    expect(normalizeAutomationField("lead.status")).toBe("status");
    expect(normalizeAutomationField("opportunity.amount")).toBe("amount");
    expect(normalizeAutomationField("activity.notes")).toBe("notes");
    expect(normalizeAutomationField("  intake_term ")).toBe("intake_term");
  });

  it("quotes identifiers so a double quote can't end the name", () => {
    expect(quoteIdent("ownerId")).toBe('"ownerId"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
});
```

Append to `tests/automations-postgres.test.ts`, inside the top-level `describe` (add the helper consts at the top of this new nested block):

```ts
  describe("update steps only write allowed fields (BE-1)", () => {
    const updateAutomation = (updates: Array<Record<string, unknown>>, options: { type?: string; triggerType?: string } = {}) => ({
      id: "automation-1",
      name: "Update",
      trigger: { type: options.triggerType ?? "LEAD_CREATED" },
      isActive: true,
      workflow: {
        nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "update", data: { type: options.type ?? "update_lead", updates } }],
        edges: [{ source: "trigger", target: "update" }],
      },
    });
    const routeQueries = (automation: any, customFields: any[] = []) => {
      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "AutomationV2"')) return [automation];
        if (text.includes('from "FieldDefinition"')) return customFields;
        return [];
      });
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.includes('as "typeId"')) return { id: "lead-1", typeId: null };
        return null;
      });
      executeMock.mockResolvedValue(1);
    };
    const run = async (eventType = "LEAD_CREATED", entityType = "LEAD", entityId = "lead-1", record: Record<string, unknown> = { id: "lead-1" }) => {
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      return runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, eventType, entityType, entityId, record);
    };
    const statements = (prefix: string) => executeMock.mock.calls.filter((call) => String(call[0]).startsWith(prefix));

    it("refuses a system column such as tenantId and writes nothing to the lead", async () => {
      routeQueries(updateAutomation([{ field: "tenantId", value: "other-tenant" }]));
      const result = await run();
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId" });
      expect(statements('update "Lead"')).toHaveLength(0);
    });

    it("refuses a field name that tries to break out of the quoted identifier", async () => {
      routeQueries(updateAutomation([{ field: 'status" = (select current_user), "name', value: "x" }]));
      const result = await run();
      expect(result[0].status).toBe("FAILED");
      expect(String(result[0].error)).toMatch(/^AUTOMATION_FIELD_NOT_WRITABLE:Lead\./);
      expect(statements('update "Lead"')).toHaveLength(0);
    });

    it("writes allowed fields with quoted names, custom fields through CustomFieldValue, and an audit row", async () => {
      routeQueries(
        updateAutomation([{ field: "lead.company", value: "Acme School" }, { field: "intake_term", value: "Fall 2027" }]),
        [{ id: "fd-1", key: "intake_term", label: "Intake term", type: "TEXT", options: null, entityTypeId: null, isRequired: false, order: 0 }],
      );
      const result = await run();
      expect(result[0].status).toBe("COMPLETED");
      const [leadSql, leadValues] = statements('update "Lead"')[0];
      expect(leadSql).toContain('"company" = $1');
      expect(leadValues[0]).toBe("Acme School");
      expect(statements('insert into "CustomFieldValue"')).toHaveLength(1);
      const audit = statements('insert into "AuditLog"').find((call) => call[1][3] === "AUTOMATION_UPDATE");
      expect(audit).toBeDefined();
      expect(audit![1][8]).toMatchObject({ source: "AUTOMATION", automationId: "automation-1", triggeredBy: "user-1", fields: { company: "Acme School", intake_term: "Fall 2027" } });
    });

    it("refuses a field that is neither an allowed field nor a custom field of the record", async () => {
      routeQueries(updateAutomation([{ field: "predictiveScore.scoreBand", value: "HOT" }]));
      const result = await run();
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_FIELD_NOT_WRITABLE:Lead.predictiveScore.scoreBand" });
    });

    it("update_field on an activity trigger updates the activity's lead, not a lead with the activity's id", async () => {
      // No LeadStatusDefinition rows (queryMock returns []) -> resolveLeadStatusForWrite keeps "CONTACTED".
      routeQueries(updateAutomation([{ field: "status", value: "CONTACTED" }], { type: "update_field", triggerType: "ACTIVITY_CREATED" }));
      await run("ACTIVITY_CREATED", "ACTIVITY", "activity-9", { id: "activity-9", leadId: "lead-1" });
      const [, values] = statements('update "Lead"')[0];
      expect(values).toContain("lead-1");
      expect(values).not.toContain("activity-9");
    });
  });
```

> Note for the executor: `resolveLeadStatusForWrite` (`src/lib/repositories/lead-statuses-postgres.ts:81-96`) returns the requested text unchanged when the tenant has no `LeadStatusDefinition` rows, which is what `queryMock` returning `[]` gives the last test.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automation-writable-fields.test.ts tests/automations-postgres.test.ts`
→ the new file fails with `Failed to resolve import "@/lib/server/automation-writable-fields"`; in the automations file the tenantId test gets `status: "COMPLETED"` (today the update runs), the breakout test fails the same way, the custom-field test fails (Postgres-style `"intake_term" = $2` was put in the lead update; no `CustomFieldValue` insert), the predictiveScore test gets `COMPLETED`, and the activity test finds `activity-9` in the values.

- [ ] **Step 3: implementation**

Create `src/lib/server/automation-writable-fields.ts`:

```ts
// BE-1 (product readiness audit): which columns an automation may write. A step's settings name
// the fields to change; before this list existed those names were pasted into SQL as column
// names, so a step could set tenantId/deletedAt/id or break out of the quoted name.
//
// AUTOMATION_STEP_WRITABLE_FIELDS: what a step's configuration may name -- the same fields the
// import updater allows (crm.ts updateImportedRecord) plus lead score. Anything else a step names
// must be one of the tenant's custom fields for that record, written via CustomFieldValue.
// ENGINE_WRITABLE_COLUMNS: additionally the columns specific steps own (tags for tag_lead,
// completedAt/completedBy for complete_task, updatedAt everywhere).

export type AutomationRecordTable = "Lead" | "Opportunity" | "Activity";
export type AutomationWritableTable = AutomationRecordTable | "Task";

export const AUTOMATION_STEP_WRITABLE_FIELDS: Record<AutomationRecordTable, readonly string[]> = {
  Lead: ["name", "email", "phone", "company", "source", "status", "ownerId", "score"],
  Opportunity: ["title", "amount", "expectedCloseDate", "priority", "stageId", "ownerId"],
  Activity: ["outcome", "notes", "dueAt", "completedAt"],
};

const TASK_COLUMNS = ["title", "description", "status", "priority", "ownerId", "dueAt", "reminderAt", "completedAt", "completedBy"];

const ENGINE_WRITABLE_COLUMNS: Record<AutomationWritableTable, ReadonlySet<string>> = {
  Lead: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Lead, "tags", "updatedAt"]),
  Opportunity: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Opportunity, "updatedAt"]),
  Activity: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Activity, "updatedAt"]),
  Task: new Set([...TASK_COLUMNS, "updatedAt"]),
};

export class AutomationFieldNotWritableError extends Error {
  readonly table: string;
  readonly field: string;
  constructor(table: string, field: string) {
    super(`AUTOMATION_FIELD_NOT_WRITABLE:${table}.${field}`);
    this.name = "AutomationFieldNotWritableError";
    this.table = table;
    this.field = field;
  }
}

export function normalizeAutomationField(field: string) {
  return String(field ?? "").trim().replace(/^(lead|opportunity|activity)\./, "");
}

export function isStepWritableStandardField(table: AutomationRecordTable, field: string) {
  return AUTOMATION_STEP_WRITABLE_FIELDS[table].includes(field);
}

export function assertEngineWritableColumn(table: AutomationWritableTable, column: string) {
  if (!ENGINE_WRITABLE_COLUMNS[table].has(column)) throw new AutomationFieldNotWritableError(table, column);
}

// Defence in depth: every name is already allow-listed, but a quoted identifier must never be
// able to end early.
export function quoteIdent(name: string) {
  return `"${String(name).replaceAll('"', '""')}"`;
}
```

In `src/lib/repositories/automations-postgres.ts`:

1. Imports — add:

```ts
import { saveCustomFieldValues, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import {
  AutomationFieldNotWritableError,
  assertEngineWritableColumn,
  isStepWritableStandardField,
  normalizeAutomationField,
  quoteIdent,
  type AutomationRecordTable,
  type AutomationWritableTable,
} from "@/lib/server/automation-writable-fields";
```

(`custom-field-values-postgres.ts` imports only `@/lib/db/query` and `crypto` — no cycle.)

2. Replace `normalizePatchField` and `updateTable` (lines 283-303) with:

```ts
async function updateTable(table: AutomationWritableTable, tenantId: string | null, id: string, patch: Record<string, unknown>, client?: Queryable) {
  // Lead status is one of the tenant's statuses (UI/UX plan decision 6), matched by key or label.
  // An unknown one fails this step (LEAD_STATUS_UNKNOWN) instead of storing a stray value.
  if (table === "Lead" && patch.status !== undefined) {
    patch = { ...patch, status: await resolveLeadStatusForWrite(tenantId, patch.status, null, client) };
  }
  const columns = Object.keys(patch).filter((key) => patch[key] !== undefined);
  if (!columns.length) return 0;
  // BE-1: only allow-listed columns, and quoted so a name can never end early.
  for (const column of columns) assertEngineWritableColumn(table, column);
  const values = columns.map((column) => patch[column]);
  const assignments = columns.map((column, index) => `${quoteIdent(column)} = $${index + 1}`).join(", ");
  const tenantSql = tenantId ? `"tenantId" = $${columns.length + 2}` : '"tenantId" is null';
  return execute(
    `update ${quoteIdent(table)} set ${assignments} where id = $${columns.length + 1} and ${tenantSql}`,
    tenantId ? [...values, id, tenantId] : [...values, id],
    client,
  );
}

const CUSTOM_FIELD_OBJECT: Record<AutomationRecordTable, CustomFieldObject> = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY" };
const RECORD_TYPE_COLUMN: Record<AutomationRecordTable, string | null> = { Lead: null, Opportunity: '"opportunityTypeId"', Activity: '"typeId"' };

// An update step's field changes (BE-1): allow-listed standard fields go into the record's row,
// anything else must be a custom field of that record (CustomFieldValue), and the change is
// audited -- all on the run's own transaction client.
async function applyAutomationFieldUpdates(
  user: TenantUser,
  table: AutomationRecordTable,
  targetId: string,
  updates: Array<Record<string, unknown>>,
  automationId: string | null,
  client?: Queryable,
) {
  const standard: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const update of updates) {
    const field = normalizeAutomationField(String(update.field ?? ""));
    if (!field) continue;
    const value = update.value ?? null;
    if (isStepWritableStandardField(table, field)) standard[field] = value;
    else custom[field] = value;
  }
  if (!Object.keys(standard).length && !Object.keys(custom).length) return;
  const customKeys = Object.keys(custom);
  if (customKeys.length) {
    if (!user.tenantId) throw new AutomationFieldNotWritableError(table, customKeys[0]);
    const row = await queryOne<{ id: string; typeId: string | null }>(
      `select id, ${RECORD_TYPE_COLUMN[table] ?? "null"} as "typeId" from ${quoteIdent(table)} where id = $1 and "tenantId" = $2 limit 1`,
      [targetId, user.tenantId],
      client,
    );
    if (!row) return; // the record is gone (deleted or merged): nothing to update
    const saved = await saveCustomFieldValues(user.tenantId, CUSTOM_FIELD_OBJECT[table], targetId, row.typeId, custom, client);
    const notWritable = customKeys.find((key) => !saved.includes(key));
    if (notWritable) throw new AutomationFieldNotWritableError(table, notWritable);
  }
  await updateTable(table, user.tenantId, targetId, { ...standard, updatedAt: new Date().toISOString() }, client);
  const actor = await resolveAutomationActor(user, automationId, client);
  await createAuditLog(actor, "AUTOMATION_UPDATE", table.toUpperCase(), targetId, null, null, { source: "AUTOMATION", automationId, triggeredBy: user.id, fields: { ...standard, ...custom } }, client);
}

// The user an automation's own audit/ledger rows are attributed to. Runs started without a real
// user -- public form submissions ("public-form"), provider webhooks and SLA timers ("system"),
// worker fallbacks ("automation-worker") -- would break the foreign keys to "User" on AuditLog,
// CommissionLedger and GamificationPointsLedger. Falls back to the automation's author, then to
// the workspace's first user. Exported for A3-8/A3-9.
export async function resolveAutomationActor(user: TenantUser, automationId: string | null, client?: Queryable): Promise<TenantUser> {
  if (!user.tenantId) return user;
  const row = await queryOne<{ id: string | null }>(
    `select coalesce(
       (select id from "User" where id = $1 and "tenantId" = $3),
       (select a."createdBy" from "AutomationV2" a join "User" u on u.id = a."createdBy" where a.id = $2 and a."tenantId" = $3),
       (select id from "User" where "tenantId" = $3 order by "createdAt" asc limit 1)
     ) as id`,
    [user.id, automationId, user.tenantId],
    client,
  );
  return row?.id && row.id !== user.id ? { ...user, id: row.id } : user;
}
```

> Ordering note: custom keys are validated before anything is written, so a refused field writes nothing (the run's transaction rolls back anyway, this just keeps the intent obvious).

3. Replace the three update branches (lines 319-355) with:

```ts
  if (type === "update_field" || type === "update_lead" || type === "update_opportunity") {
    const updates = Array.isArray(nodeData.updates) ? nodeData.updates as Array<Record<string, unknown>> : nodeData.field ? [{ field: nodeData.field, value: nodeData.value }] : [];
    const table: AutomationRecordTable = type === "update_opportunity" ? "Opportunity" : type === "update_lead" ? "Lead" : entityType === "OPPORTUNITY" ? "Opportunity" : "Lead";
    // The lead of a non-lead record (an opportunity's, an activity's or a task's lead).
    const targetId = table === "Lead"
      ? entityType === "LEAD" ? entityId : String(record.leadId ?? "")
      : entityId;
    if (!targetId) return;
    await applyAutomationFieldUpdates(user, table, targetId, updates, automationId, client);
    return;
  }

  if (type === "update_activity") {
    const updates = Array.isArray(nodeData.updates) ? nodeData.updates as Array<Record<string, unknown>> : nodeData.field ? [{ field: nodeData.field, value: nodeData.value }] : [];
    await applyAutomationFieldUpdates(user, "Activity", entityId, updates, automationId, client);
    return;
  }

  if (type === "clear_field") {
    const field = String(nodeData.field ?? "");
    if (!field) return;
    const table: AutomationRecordTable = field.startsWith("opportunity.") ? "Opportunity" : field.startsWith("activity.") ? "Activity" : "Lead";
    const targetId = table === "Opportunity"
      ? entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "")
      : table === "Activity"
        ? entityType === "ACTIVITY" ? entityId : String(record.activityId ?? "")
        : entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (targetId) await applyAutomationFieldUpdates(user, table, targetId, [{ field, value: null }], automationId, client);
    return;
  }
```

4. `createAuditLog` (local, line 61) is unchanged; the action string `AUTOMATION_UPDATE` keeps these rows apart from people's own `UPDATE`s.

5. Search the file for any other caller of the removed `normalizePatchField`: `/usr/bin/grep -n "normalizePatchField" src/lib/repositories/automations-postgres.ts` must print nothing.

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automation-writable-fields.test.ts tests/automations-postgres.test.ts` → all pass (including the older tag_lead / queue tests, which only write `tags`/`updatedAt`/`Notification`).

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npx vitest run tests/system-activities.test.ts tests/automations-postgres.test.ts tests/automation-writable-fields.test.ts
npx tsx scripts/automation-drafts-smoke.ts     # still passes
```

What workspaces notice: an automation that changes a field outside the list (e.g. `tenantId`, `predictiveScore.*`) now fails its run with "AUTOMATION_FIELD_NOT_WRITABLE:Lead.<field>" in run history instead of changing it (or failing with a Postgres error). Update steps that set custom fields start working. Each automation change shows in the audit log as `AUTOMATION_UPDATE`. A3-5 reports which existing automations are affected before you deploy.

---
### Task A3-4: Refuse not-writable fields when an automation is saved live or published  (fixes: BE-1, save-time half)

**Why:** A3-3 stops a bad field at run time, but the person building the automation should hear about it when they publish, not discover failed runs later. This adds the same check to create (live), update (when the workflow changes) and publish, shows a plain message, and stops the builder from offering score-model fields for update steps.

**Verified against code:** saving/publishing checks only the step *type* (`assertWorkflowStepsSupported`, `automations-postgres.ts:1158-1166`, called at `:1212`, `:1287`, `:1334`). Draft autosave (`saveAutomationDraftForTenant`, `:1244-1258`) checks nothing by design (a draft is work in progress) — keep it that way.

**Files:**
- Modify: `src/lib/repositories/automations-postgres.ts` — new `assertWorkflowFieldsWritable` next to `assertWorkflowStepsSupported` (after line 1166); calls in `createAutomationForTenant` (after line 1212), `publishAutomationForTenant` (after line 1287), `updateAutomationForTenant` (after line 1334)
- Modify: `src/lib/server/automation-route-errors.ts` (whole file, 19 lines)
- Modify: `src/app/api/automation-v2/route.ts` (POST catch, lines 26-34)
- Modify: `src/app/api/automation-v2/[id]/route.ts` (PATCH catch, lines 40-50)
- Modify: `src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx` (lines 1032-1040, `fieldOptionsForNode`)
- Test: `tests/automations-postgres.test.ts` (extend), `tests/automation-route-errors.test.ts` (new)

**Interfaces:**
- Produces: `export async function assertWorkflowFieldsWritable(tenantId: string | null, workflow: unknown, client?: Queryable): Promise<void>` — throws `AutomationFieldNotWritableError` (A3-3).
- Produces: `automationRouteError` maps `AUTOMATION_FIELD_NOT_WRITABLE:<Table>.<field>` → HTTP 400 `{ code: "USER_MESSAGE", message: "An update step changes \"<field>\", which automations can't change. Choose another field, then save again." }`.

- [ ] **Step 1: failing tests**

Append to `tests/automations-postgres.test.ts` (inside the top-level `describe`):

```ts
  describe("publishing checks update-step fields (BE-1)", () => {
    const draftWith = (nodes: any[]) => ({ name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes, edges: [] } });
    const routePublish = (draft: any, customFieldRows: any[] = []) => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("for update")) return { id: "automation-1", tenantId: "tenant-1", ...draft, draft, publishedVersion: 1 };
        if (text.includes('update "AutomationV2"')) return { id: "automation-1", publishedVersion: 2 };
        return null;
      });
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "FieldDefinition"') ? customFieldRows : []));
      executeMock.mockResolvedValue(1);
    };
    const admin = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any;

    it("refuses to publish an update step that sets a system column", async () => {
      routePublish(draftWith([{ id: "u", data: { type: "update_lead", updates: [{ field: "tenantId", value: "x" }] } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId");
    });

    it("refuses a clear_field step on a field automations can't change", async () => {
      routePublish(draftWith([{ id: "c", data: { type: "clear_field", field: "opportunity.deletedAt" } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Opportunity.deletedAt");
    });

    it("publishes standard fields and the tenant's own custom fields", async () => {
      routePublish(
        draftWith([{ id: "u", data: { type: "update_lead", updates: [{ field: "status", value: "CONTACTED" }, { field: "lead.intake_term", value: "Fall" }] } }]),
        [{ object: "lead", key: "intake_term" }],
      );
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toMatchObject({ publishedVersion: 2 });
    });

    it("an update_field step (lead or opportunity, decided at run time) may use a field of either", async () => {
      routePublish(draftWith([{ id: "u", data: { type: "update_field", field: "amount", value: 10 } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toBeDefined();
    });

    it("a builder draft can still be created with an unfinished step; a live create is checked", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('insert into "AutomationV2"') ? { id: "automation-9", name: "N", trigger: {}, workflow: {} } : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      const workflow = { nodes: [{ id: "u", data: { type: "update_lead", updates: [{ field: "id", value: "x" }] } }], edges: [] };
      await expect(createAutomationForTenant(admin, { name: "N", asDraft: true, workflow })).resolves.toBeDefined();
      await expect(createAutomationForTenant(admin, { name: "N", workflow })).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.id");
    });
  });
```

Create `tests/automation-route-errors.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { automationRouteError } from "@/lib/server/automation-route-errors";
import { AutomationFieldNotWritableError } from "@/lib/server/automation-writable-fields";

describe("automationRouteError", () => {
  it("explains a not-writable field in plain words", async () => {
    const response = automationRouteError(new AutomationFieldNotWritableError("Lead", "tenantId"), "Failed");
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("USER_MESSAGE");
    expect(body.message).toBe('An update step changes "tenantId", which automations can\'t change. Choose another field, then save again.');
  });
});
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automations-postgres.test.ts tests/automation-route-errors.test.ts`
→ the two "refuses" tests resolve instead of rejecting; the live-create test resolves; the route test gets status 500 (falls to `serverError`).

- [ ] **Step 3: implementation**

In `src/lib/repositories/automations-postgres.ts`, after `assertWorkflowStepsSupported` (line 1166), add:

```ts
// BE-1: the fields an update/clear step names must be ones automations may write -- an
// allow-listed standard field or one of the tenant's active custom fields for that record.
// Checked when a workflow goes live (create without asDraft, update of the workflow, publish);
// draft autosave stays unchecked because a draft is work in progress.
const UPDATE_STEP_TABLES: Record<string, AutomationRecordTable[]> = {
  update_lead: ["Lead"],
  update_opportunity: ["Opportunity"],
  update_activity: ["Activity"],
  // Lead or opportunity, whichever record the run is about.
  update_field: ["Lead", "Opportunity"],
};

export async function assertWorkflowFieldsWritable(tenantId: string | null, workflow: unknown, client?: Queryable) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  const checks: Array<{ tables: AutomationRecordTable[]; field: string }> = [];
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    const type = String(data.type ?? "");
    if (UPDATE_STEP_TABLES[type]) {
      const updates = Array.isArray(data.updates) ? data.updates as Array<Record<string, unknown>> : data.field ? [{ field: data.field }] : [];
      for (const update of updates) {
        const field = normalizeAutomationField(String(update.field ?? ""));
        if (field) checks.push({ tables: UPDATE_STEP_TABLES[type], field });
      }
    } else if (type === "clear_field" && data.field) {
      const raw = String(data.field);
      const table: AutomationRecordTable = raw.startsWith("opportunity.") ? "Opportunity" : raw.startsWith("activity.") ? "Activity" : "Lead";
      checks.push({ tables: [table], field: normalizeAutomationField(raw) });
    }
  }
  const needsCustom = checks.filter((check) => !check.tables.some((table) => isStepWritableStandardField(table, check.field)));
  if (!needsCustom.length) return;
  const customKeys = new Map<AutomationRecordTable, Set<string>>([["Lead", new Set()], ["Opportunity", new Set()], ["Activity", new Set()]]);
  if (tenantId) {
    const rows = await query<{ object: string; key: string }>(
      `select od.name as object, fd.key
         from "FieldDefinition" fd
         join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true`,
      [tenantId],
      client,
    );
    const tableFor: Record<string, AutomationRecordTable> = { lead: "Lead", opportunity: "Opportunity", activity: "Activity" };
    for (const row of rows ?? []) if (tableFor[row.object]) customKeys.get(tableFor[row.object])!.add(row.key);
  }
  for (const check of needsCustom) {
    if (!check.tables.some((table) => customKeys.get(table)!.has(check.field))) throw new AutomationFieldNotWritableError(check.tables[0], check.field);
  }
}
```

Calls:
- `createAutomationForTenant`, after `assertWorkflowStepsSupported(definition.workflow);` (line 1212): `if (!asDraft) await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);`
- `publishAutomationForTenant`, after `assertWorkflowStepsSupported(definition.workflow);` (line 1287): `await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);`
- `updateAutomationForTenant`, replace line 1334 with:

```ts
    if (payload.workflow !== undefined) {
      assertWorkflowStepsSupported(payload.workflow);
      await assertWorkflowFieldsWritable(user.tenantId, payload.workflow, client);
    }
```

Replace `src/lib/server/automation-route-errors.ts` with:

```ts
import { NextResponse } from "next/server";
import { badRequest, forbidden, notFound, serverError, unauthorized, userMessage } from "@/lib/server/http";

const FIELD_NOT_WRITABLE = "AUTOMATION_FIELD_NOT_WRITABLE:";

// Shared error mapping for the automation create, update, draft, publish and version routes (decision 29).
export function automationRouteError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (message.startsWith("FEATURE_DISABLED")) return badRequest("Automations is not enabled for this workspace");
  if (message === "AUTOMATION_NOT_FOUND") return notFound("Automation not found");
  if (message === "AUTOMATION_VERSION_NOT_FOUND") return notFound("That version doesn't exist");
  if (message === "AUTOMATION_ARCHIVED") return NextResponse.json({ message: "This automation is archived. Restore it to make changes." }, { status: 409 });
  if (message === "AUTOMATION_NOTHING_TO_PUBLISH") return NextResponse.json({ message: "There are no unpublished changes." }, { status: 409 });
  if (message === "AUTOMATION_NAME_REQUIRED") return badRequest("Give the automation a name before publishing");
  if (message === "AUTOMATION_TRIGGER_REQUIRED") return badRequest("Choose what starts the automation before publishing");
  if (message === "AUTOMATION_WORKFLOW_INVALID") return badRequest("The workflow can't be read; reload the builder and try again");
  if (message === "AUTOMATION_STEP_UNSUPPORTED") return userMessage("The workflow has a step this version of the CRM doesn't know. Remove it and publish again.");
  if (message.startsWith(FIELD_NOT_WRITABLE)) {
    const field = (error as { field?: string }).field ?? message.slice(FIELD_NOT_WRITABLE.length).split(".").slice(1).join(".");
    return userMessage(`An update step changes "${field}", which automations can't change. Choose another field, then save again.`);
  }
  return serverError(fallback, error);
}

// For the older create/update routes that map their own errors: true when automationRouteError
// has a specific answer for this error that those routes don't.
export function isAutomationValidationError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return message.startsWith(FIELD_NOT_WRITABLE);
}
```

In `src/app/api/automation-v2/route.ts` (POST) and `src/app/api/automation-v2/[id]/route.ts` (PATCH): add `import { automationRouteError, isAutomationValidationError } from "@/lib/server/automation-route-errors";` and, as the first line of each `catch` block:

```ts
    if (isAutomationValidationError(error)) return automationRouteError(error, "Failed to save automation");
```

In `src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx`, replace lines 1032-1040 with:

```ts
    // Update/clear steps can only change fields automations may write (BE-1): the score-model
    // values are computed, and an activity's type is the CRM's to set.
    const writableOnly = (fields: any[]) => fields.filter((field) => !String(field.key).startsWith("predictiveScore.") && field.key !== "typeId");
    const fieldOptionsForNode = selectedNode?.data?.type === "update_opportunity"
            ? writableOnly(opportunityConditionFields.map((field) => ({ ...field, key: field.key.replace(/^opportunity\./, "") })))
        : selectedNode?.data?.type === "update_activity"
            ? writableOnly(activityConditionFields.map((field) => ({ ...field, key: field.key.replace(/^activity\./, "") })))
        : selectedNode?.data?.type === "update_task"
            ? taskConditionFields.map((field) => ({ ...field, key: field.key.replace(/^task\./, "") }))
        : selectedNode?.data?.type === "condition" || selectedNode?.data?.type === "compare" || selectedNode?.data?.type === "multi_if_else"
            ? allConditionFields
                : writableOnly(leadConditionFields.map((field) => ({ ...field, key: field.key.replace(/^lead\./, "") })));
```

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automations-postgres.test.ts tests/automation-route-errors.test.ts` → pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
npx tsx scripts/automation-drafts-smoke.ts   # passes (its workflows only use notify_user)
```

Manual check (optional, dev server already running for you): in the builder, an "Update lead" step's field list no longer shows "Score Band"/"Conversion Probability"…; publishing a workflow whose update step names `tenantId` (via the API) shows the message above.

What workspaces notice: publishing (or saving a live automation via the API/journeys) with a field automations can't change is refused with a clear message. Run A3-5 first to know whether any existing automation will hit this the next time someone publishes it.

---
### Task A3-5: Report (and optionally switch off) existing automations the new rules affect  (fixes: BE-1, BE-4, SEC-6 — data check)

**Why:** After this section ships, some existing automations behave differently: steps with not-writable fields or unknown step types fail their runs; webhook steps to internal/unsafe addresses fail; and the five steps that silently did nothing (distribute, commission, points, badges) start doing real work — for a partner programme that means commission rows appear. The owner should see that list for each customer before deploying.

**Default chosen:** report only. Switching automations off is opt-in (`--deactivate-invalid`) because with 2–3 customers the owner can read the report and decide; the run-time checks (A3-3, A3-6, A3-10a) already stop any harmful write. Confirmed by owner decision 13.

**Files:**
- Create: `src/lib/server/automation-workflow-audit.ts`
- Create: `scripts/automation-workflow-audit.ts` (deliberately **not** named `*-smoke.ts`, so CI doesn't run it)
- Test: `tests/automation-workflow-audit.test.ts` (new)

**Interfaces:**
- Consumes: `AUTOMATION_NODE_TYPES`, `assertWorkflowFieldsWritable` (A3-4) from `@/lib/repositories/automations-postgres`; `assertSafeOutboundUrl` from `@/lib/server/outbound-request-guard`.
- Produces:
  - `export type WorkflowProblemKind = "UNKNOWN_STEP" | "FIELD_NOT_WRITABLE" | "UNSAFE_WEBHOOK_URL" | "OUTBOUND_STEP" | "STEP_STARTS_WORKING"`
  - `export type WorkflowProblem = { nodeId: string; label: string; kind: WorkflowProblemKind; detail: string }`
  - `export async function auditAutomationWorkflow(tenantId: string, workflow: unknown): Promise<WorkflowProblem[]>`
  - `export function isBlockingProblem(problem: WorkflowProblem): boolean` — true for UNKNOWN_STEP, FIELD_NOT_WRITABLE, UNSAFE_WEBHOOK_URL (these runs will fail after deploy).

- [ ] **Step 1: failing test** — create `tests/automation-workflow-audit.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";

const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: vi.fn(async () => 1),
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => null),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));

const node = (id: string, data: Record<string, unknown>) => ({ id, data });

describe("auditAutomationWorkflow", () => {
  it("lists every kind of problem, one entry per step", async () => {
    const { auditAutomationWorkflow, isBlockingProblem } = await import("@/lib/server/automation-workflow-audit");
    const problems = await auditAutomationWorkflow("tenant-1", {
      nodes: [
        node("t", { type: "trigger" }),
        node("a", { type: "update_lead", label: "Move workspace", updates: [{ field: "tenantId", value: "x" }] }),
        node("b", { type: "mystery_step" }),
        node("c", { type: "webhook", url: "http://169.254.169.254/latest", method: "POST" }),
        node("d", { type: "webhook", url: "https://hooks.example.com/in", method: "POST" }),
        node("e", { type: "calculate_commission", label: "Commission" }),
        node("f", { type: "notify_user" }),
      ],
      edges: [],
    });
    expect(problems.map((p) => [p.nodeId, p.kind])).toEqual([
      ["a", "FIELD_NOT_WRITABLE"],
      ["b", "UNKNOWN_STEP"],
      ["c", "UNSAFE_WEBHOOK_URL"],
      ["c", "OUTBOUND_STEP"],
      ["d", "OUTBOUND_STEP"],
      ["e", "STEP_STARTS_WORKING"],
    ]);
    expect(problems.filter(isBlockingProblem).map((p) => p.nodeId)).toEqual(["a", "b", "c"]);
    expect(problems[0].detail).toBe("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId");
    expect(problems[4].detail).toBe("POST https://hooks.example.com/in");
  });

  it("returns nothing for a clean workflow or a missing one", async () => {
    const { auditAutomationWorkflow } = await import("@/lib/server/automation-workflow-audit");
    expect(await auditAutomationWorkflow("tenant-1", { nodes: [node("n", { type: "notify_user" })] })).toEqual([]);
    expect(await auditAutomationWorkflow("tenant-1", null)).toEqual([]);
  });
});
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automation-workflow-audit.test.ts` → `Failed to resolve import "@/lib/server/automation-workflow-audit"`.

- [ ] **Step 3: implementation**

Create `src/lib/server/automation-workflow-audit.ts`:

```ts
import { AUTOMATION_NODE_TYPES, assertWorkflowFieldsWritable } from "@/lib/repositories/automations-postgres";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";

// Phase-A automation engine changes (BE-1, BE-4, SEC-6): what changes for an existing workflow.
// Blocking problems make its runs fail from now on; the others are for the owner to know about.
export type WorkflowProblemKind = "UNKNOWN_STEP" | "FIELD_NOT_WRITABLE" | "UNSAFE_WEBHOOK_URL" | "OUTBOUND_STEP" | "STEP_STARTS_WORKING";
export type WorkflowProblem = { nodeId: string; label: string; kind: WorkflowProblemKind; detail: string };

// Steps the builder offered that never ran before (BE-4); they do real work after this release.
const STEPS_THAT_START_WORKING = new Set(["distribute_lead", "distribute_opportunity", "calculate_commission", "award_points", "evaluate_badges"]);
const BLOCKING: ReadonlySet<WorkflowProblemKind> = new Set(["UNKNOWN_STEP", "FIELD_NOT_WRITABLE", "UNSAFE_WEBHOOK_URL"]);

export function isBlockingProblem(problem: WorkflowProblem) {
  return BLOCKING.has(problem.kind);
}

export async function auditAutomationWorkflow(tenantId: string, workflow: unknown): Promise<WorkflowProblem[]> {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  const problems: WorkflowProblem[] = [];
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    const type = data.type;
    if (type === undefined || type === null || type === "") continue;
    const nodeId = String(node?.id ?? "");
    const label = String(data.label ?? type);
    const add = (kind: WorkflowProblemKind, detail: string) => problems.push({ nodeId, label, kind, detail });
    if (typeof type !== "string" || !AUTOMATION_NODE_TYPES.has(type)) {
      add("UNKNOWN_STEP", String(type));
      continue;
    }
    try {
      await assertWorkflowFieldsWritable(tenantId, { nodes: [node] });
    } catch (error) {
      add("FIELD_NOT_WRITABLE", error instanceof Error ? error.message : String(error));
    }
    if (type === "webhook") {
      const url = String(data.url ?? "");
      const method = String(data.method ?? "POST").toUpperCase();
      if (url) {
        try {
          await assertSafeOutboundUrl(url);
        } catch (error) {
          add("UNSAFE_WEBHOOK_URL", `${url}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      add("OUTBOUND_STEP", `${method} ${url}`);
    }
    if (type === "call_app_action") add("OUTBOUND_STEP", `app ${String(data.appId ?? "?")} action ${String(data.actionKey ?? "?")}`);
    if (STEPS_THAT_START_WORKING.has(type)) add("STEP_STARTS_WORKING", type);
  }
  return problems;
}
```

Create `scripts/automation-workflow-audit.ts`:

```ts
/**
 * Phase-A automation engine changes: which existing automations they affect, in every workspace.
 *   - blocking: a step with a field automations can't write, an unknown step, or a webhook to an
 *     internal/unsafe address -- runs of these fail from the release on;
 *   - notes: webhook / app-action steps (only admins or Integrations "full" may publish them now)
 *     and distribute/commission/points/badge steps, which never ran before and now do.
 * Read-only unless --deactivate-invalid is given: then every LIVE automation with a blocking
 * problem in its live workflow is switched off, with an audit row.
 * Run: npx tsx scripts/automation-workflow-audit.ts [--deactivate-invalid]
 */
import { randomUUID } from "crypto";
import { closePool, getPool } from "../src/lib/db/pool";
import { auditAutomationWorkflow, isBlockingProblem } from "../src/lib/server/automation-workflow-audit";

async function main() {
  const deactivate = process.argv.includes("--deactivate-invalid");
  const pool = getPool();
  const { rows } = await pool.query(
    `select a.id, a."tenantId", t.name as "tenantName", a.name, a."isActive", a."publishedVersion", a.workflow, a.draft, a."createdBy"
       from "AutomationV2" a join "Tenant" t on t.id = a."tenantId"
      where a."deletedAt" is null
      order by t.name, a.name`,
  );
  let blocking = 0;
  let notes = 0;
  let switchedOff = 0;
  console.log("workspace | automation | id | on/off | live/draft | step id | step | problem | detail");
  for (const row of rows) {
    for (const [which, workflow] of [["live", row.workflow], ["draft", row.draft?.workflow]] as const) {
      if (!workflow) continue;
      const problems = await auditAutomationWorkflow(row.tenantId, workflow);
      for (const problem of problems) {
        console.log([row.tenantName, row.name, row.id, row.isActive ? "ON" : "OFF", which, problem.nodeId, problem.label, problem.kind, problem.detail].join(" | "));
        if (isBlockingProblem(problem)) blocking += 1;
        else notes += 1;
      }
      if (deactivate && which === "live" && row.isActive && problems.some(isBlockingProblem)) {
        const actor = row.createdBy ?? (await pool.query(`select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`, [row.tenantId])).rows[0]?.id;
        await pool.query(`update "AutomationV2" set "isActive" = false, "updatedAt" = now() where id = $1`, [row.id]);
        if (actor) {
          await pool.query(
            `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
             values ($1, $2, $3, 'DEACTIVATE', 'AUTOMATION', $4, null, null, $5, $6, now())`,
            [randomUUID(), row.tenantId, actor, row.id, { isActive: { before: true, after: false } }, { source: "automation-workflow-audit", reason: "Steps that can no longer run" }],
          );
        }
        switchedOff += 1;
      }
    }
  }
  console.log(`automation-workflow-audit: ${rows.length} automations checked, ${blocking} blocking problems, ${notes} notes${deactivate ? `, ${switchedOff} automations switched off` : ""}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await closePool(); process.exit(process.exitCode ?? 0); });
```

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automation-workflow-audit.test.ts` → 2 tests pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npx tsx scripts/automation-workflow-audit.ts
# expected on a local database: a header line, zero or more problem lines, then
# "automation-workflow-audit: <N> automations checked, <B> blocking problems, <M> notes"; exit code 0; no rows changed
```

Owner action before deploying the section (production, read-only): run the same command against the production database (from the app container, with its `DATABASE_URL`) and read the list. Don't run it with `--deactivate-invalid`: owner decision 13 says report only.

---
### Task A3-6: Unknown or unhandled steps fail the run loudly, and run history says why  (fixes: BE-4, part 1)

**Why:** Today a step the engine has no code for "runs" as Completed and does nothing — that's how commission, points, badges and distribution steps stayed broken unnoticed. After this task an unhandled step fails the run with `AUTOMATION_STEP_NOT_IMPLEMENTED:<type>`, the failing step is marked in the run's step log, and the run history shows the reason (it currently shows only "FAILED").

**Verified against code:** `executeAutomationAction` (`automations-postgres.ts:305-919`) ends without a catch-all, so any unmatched type returns normally. Three branches also fall through instead of returning when their config is incomplete: `add_to_list`/`remove_from_list` without `listId` (`:495`), `webhook` without `url` (`:861`) and with a url (no `return` after the fetch), `call_app_action` without app/action (`:875`). `AUTOMATION_NODE_TYPES` (`:1147-1156`) includes `distribute_lead`, `distribute_opportunity`, `calculate_commission`, `award_points`, `evaluate_badges`, none of which has a branch. A failing run's step log is empty, because the log is only returned on success (`:1524`, `:1596`, `:1697`). The builder's run history (`builder-sidebar.tsx:282-307`) never shows `error`. Finding confirmed.

**Files:**
- Modify: `src/lib/repositories/automations-postgres.ts` — `executeAutomationAction` start (316-317) and end (861-919), `executeAutomationWorkflow` action call (1099-1104), the three `catch` blocks that write FAILED executions (1535-1544, 1607-1616, 1712-1722 — the last is rewritten again in A3-12)
- Create: `src/lib/automation-run-errors.ts` (client-safe, no server imports)
- Modify: `src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx` (lines 299-301 + import)
- Test: `tests/automations-postgres.test.ts` (extend), `tests/automation-run-errors.test.ts` (new)

**Interfaces:**
- Produces: errors from `executeAutomationWorkflow` carry `automationLog: Array<Record<string, unknown>>` (the steps up to and including the failed one, whose `status` is `"FAILED"` and `error` the message).
- Produces: `export function describeAutomationRunError(error: string | null | undefined): string | null` in `src/lib/automation-run-errors.ts`.
- Produces: `export const AUTOMATION_FLOW_NODE_TYPES: ReadonlySet<string>` (the types the workflow loop handles itself) in `automations-postgres.ts`, used by the test.

- [ ] **Step 1: failing tests**

Append to `tests/automations-postgres.test.ts` (inside the top-level `describe`):

```ts
  describe("every step type has a handler (BE-4)", () => {
    // Shrinks to empty as A3-7 (distribute_*), A3-8 (calculate_commission) and A3-9 (award_points,
    // evaluate_badges) land. A3-9's last step asserts it is empty.
    const NOT_YET_IMPLEMENTED = new Set(["distribute_lead", "distribute_opportunity", "calculate_commission", "award_points", "evaluate_badges"]);

    it("no action step in AUTOMATION_NODE_TYPES falls through to 'not implemented'", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { AUTOMATION_NODE_TYPES, AUTOMATION_FLOW_NODE_TYPES, executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
      const unhandled: string[] = [];
      for (const type of AUTOMATION_NODE_TYPES) {
        if (AUTOMATION_FLOW_NODE_TYPES.has(type) || NOT_YET_IMPLEMENTED.has(type)) continue;
        const automation = { id: "automation-1", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data: { type } }], edges: [] } };
        try {
          await executeAutomationWorkflow({ id: "user-1", tenantId: "tenant-1" }, automation, "LEAD", "lead-1", { id: "lead-1" }, "LIVE");
        } catch (error) {
          if (String((error as Error)?.message).startsWith("AUTOMATION_STEP_NOT_IMPLEMENTED")) unhandled.push(type);
        }
      }
      expect(unhandled).toEqual([]);
    });

    it("a step type the engine doesn't know fails the run and the step log says which step", async () => {
      queryMock.mockResolvedValueOnce([{
        id: "automation-1", name: "Old", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "x", data: { type: "retired_step", label: "Retired" } }], edges: [{ source: "trigger", target: "x" }] },
      }]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step" });
      const failedInsert = executeMock.mock.calls.find((call) => String(call[0]).includes("'FAILED'") && String(call[0]).includes('"AutomationExecution"'));
      const steps = failedInsert![1][6].steps; // values: [id, tenantId, automationId, entityType, entityId, context, executionLog, ...]
      expect(steps.map((step: any) => [step.node, step.status])).toEqual([["trigger", "COMPLETED"], ["x", "FAILED"]]);
      expect(steps[1].error).toBe("AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step");
    });

    it("a step with incomplete settings is skipped, not reported as unimplemented", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue(null);
      const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
      for (const data of [{ type: "add_to_list" }, { type: "webhook" }, { type: "call_app_action" }]) {
        const automation = { id: "a", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data }], edges: [] } };
        await expect(executeAutomationWorkflow({ id: "u", tenantId: "t" }, automation, "LEAD", "lead-1", { id: "lead-1" }, "LIVE")).resolves.toHaveLength(1);
      }
    });
  });
```

Create `tests/automation-run-errors.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { describeAutomationRunError } from "@/lib/automation-run-errors";

describe("describeAutomationRunError", () => {
  it("turns engine codes into plain sentences", () => {
    expect(describeAutomationRunError("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId")).toBe('A step tried to change "tenantId", which automations can\'t change.');
    expect(describeAutomationRunError("AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step")).toBe("This automation has a step this version of the CRM can't run (retired_step). Remove it and publish again.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_HTTP_503")).toBe("The webhook answered with an error (HTTP 503).");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_TIMEOUT")).toBe("The webhook didn't answer within 10 seconds.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_UNSAFE_URL")).toBe("The webhook address isn't allowed: it points to an internal or private address.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_FAILED")).toBe("The webhook couldn't be reached.");
    expect(describeAutomationRunError("TENANT_EVENT_RATE_LIMIT")).toBe("Queued: this workspace had more than 1,000 automation events in one minute, so this run waited its turn.");
  });

  it("shows anything else as it is, and nothing for no error", () => {
    expect(describeAutomationRunError("LEAD_STATUS_UNKNOWN")).toBe("LEAD_STATUS_UNKNOWN");
    expect(describeAutomationRunError(null)).toBeNull();
    expect(describeAutomationRunError("")).toBeNull();
  });
});
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automations-postgres.test.ts tests/automation-run-errors.test.ts`
→ `AUTOMATION_FLOW_NODE_TYPES` is undefined (TypeError: not iterable / `.has` of undefined); the retired-step run returns `COMPLETED`; `automation-run-errors` can't be resolved.

- [ ] **Step 3: implementation**

In `src/lib/repositories/automations-postgres.ts`:

1. Above `AUTOMATION_NODE_TYPES` (line 1147) add:

```ts
// Types the workflow loop in executeAutomationWorkflow handles itself (branching, waiting,
// stopping, voice bot calls); every other type in AUTOMATION_NODE_TYPES is an action that
// executeAutomationAction must handle.
export const AUTOMATION_FLOW_NODE_TYPES: ReadonlySet<string> = new Set([
  "trigger", "branch", "condition", "if_else", "compare", "multi_if_else", "split_test",
  "delay", "wait", "wait_until_activity", "stop", "call_with_voice_bot",
]);
```

2. In `executeAutomationAction`, replace line 317 with:

```ts
  // A node without a type is a plain step (older workflows have them): nothing to do.
  if (!type || ["trigger", "branch", "delay", "wait", "wait_until_activity", "split_test"].includes(type)) return;
```

3. Make the three fall-through branches always return:

```ts
  if (type === "add_to_list" || type === "remove_from_list") {
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (!nodeData.listId || !leadId || !user.tenantId) return;
    const { addLeadsToLeadListForTenant, removeLeadFromLeadListForTenant } = await import("@/lib/server/crm");
    if (type === "add_to_list") {
      await addLeadsToLeadListForTenant(user, String(nodeData.listId), [leadId]).catch(() => undefined);
    } else {
      await removeLeadFromLeadListForTenant(user, String(nodeData.listId), leadId).catch(() => undefined);
    }
    return;
  }
```

```ts
  if (type === "webhook") {
    if (!nodeData.url) return;
    await fetch(String(nodeData.url), {
      method: String(nodeData.method ?? "POST"),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entityType, entityId, record: formatPhonePayload(record, isPhoneFormat(nodeData.phoneFormat) ? nodeData.phoneFormat : "DASHED", await getTenantPhoneCountry(user.tenantId, client)) }),
    });
    return;
  }
```

(A3-10a replaces this webhook body; here only the `return`s change. Keep the phone-formatted body shown, which the code has had since the phone-format option was added; A3-10a keeps it too.)

```ts
  if (type === "call_app_action") {
    if (!nodeData.appId || !nodeData.actionKey || !user.tenantId) return;
    const rawInput = (nodeData.input && typeof nodeData.input === "object" ? nodeData.input : {}) as Record<string, unknown>;
    const resolvedInput: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawInput)) {
      const match = typeof value === "string" ? value.match(/^\{\{(.+)\}\}$/) : null;
      resolvedInput[key] = match ? valueAtPath(record, match[1].trim()) : value;
    }
    const { invokeAppAction } = await import("@/lib/repositories/marketplace-postgres");
    await invokeAppAction(user, String(nodeData.appId), String(nodeData.actionKey), resolvedInput, automationId).catch(() => undefined);
    return;
  }
```

(keep the existing explanatory comments above each branch.)

4. After the `run_automation` branch, as the last statement of `executeAutomationAction`:

```ts
  // BE-4: a step type with no handler must fail the run, never "complete" having done nothing.
  throw new Error(`AUTOMATION_STEP_NOT_IMPLEMENTED:${type}`);
```

5. In `executeAutomationWorkflow`, replace lines 1100-1102 with:

```ts
      if (mode === "LIVE") {
        try {
          await executeAutomationAction(user, entityType, entityId, record, nodeData, String((automation.trigger as Record<string, unknown> | undefined)?.type ?? "AUTOMATION"), options.client, visitedAutomationIds, automation.id ?? null);
        } catch (error) {
          // The run fails; its step log shows how far it got and which step failed.
          stepLog.status = "FAILED";
          stepLog.error = error instanceof Error ? error.message : String(error);
          log.push(stepLog);
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { automationLog: log });
        }
      }
```

6. In each of the two `catch (error)` blocks that insert a `'FAILED'` `AutomationExecution` (`runAutomationsForEvent` ~1535, `enrollRecordsInAutomation` ~1607), replace `{ steps: log }` in the values array with `{ steps: (error as { automationLog?: unknown[] })?.automationLog ?? log }`. (The queue's catch is rewritten in A3-12 and uses the same expression.)

Create `src/lib/automation-run-errors.ts`:

> **Amended after owner decision 16:** events above the per-minute limit are now queued, not skipped (A3-13), so the `TENANT_EVENT_RATE_LIMIT` sentence says "Queued…", here and in this task's test. A3-10b and A3-13 add more codes and helpers to this file.

```ts
// Plain-language text for an automation run's error code, for run history (client-safe).
export function describeAutomationRunError(error: string | null | undefined): string | null {
  if (!error) return null;
  const notWritable = error.match(/^AUTOMATION_FIELD_NOT_WRITABLE:[^.]+\.(.+)$/);
  if (notWritable) return `A step tried to change "${notWritable[1]}", which automations can't change.`;
  const notImplemented = error.match(/^AUTOMATION_STEP_NOT_IMPLEMENTED:(.+)$/);
  if (notImplemented) return `This automation has a step this version of the CRM can't run (${notImplemented[1]}). Remove it and publish again.`;
  const http = error.match(/^AUTOMATION_WEBHOOK_HTTP_(\d{3})$/);
  if (http) return `The webhook answered with an error (HTTP ${http[1]}).`;
  if (error === "AUTOMATION_WEBHOOK_TIMEOUT") return "The webhook didn't answer within 10 seconds.";
  if (error === "AUTOMATION_WEBHOOK_UNSAFE_URL") return "The webhook address isn't allowed: it points to an internal or private address.";
  if (error === "AUTOMATION_WEBHOOK_FAILED") return "The webhook couldn't be reached.";
  if (error === "TENANT_EVENT_RATE_LIMIT") return "Queued: this workspace had more than 1,000 automation events in one minute, so this run waited its turn.";
  return error;
}
```

In `src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx`: add `import { describeAutomationRunError } from "@/lib/automation-run-errors";` and directly after the `<p className="text-xs font-semibold">…entityType…</p>` element (line ~301) insert:

```tsx
                                            {exe.error ? (
                                                <p className="mt-1 break-words text-xs text-destructive">{describeAutomationRunError(exe.error)}</p>
                                            ) : null}
```

(`error` is already selected by `listAutomationExecutionsForTenant`, `automations-postgres.ts:1437`. If the `executions` state type in `use-automation-builder.tsx` doesn't declare `error`, add `error?: string | null` to it.)

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automations-postgres.test.ts tests/automation-run-errors.test.ts` → pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npx vitest run tests/system-activities.test.ts tests/automations-postgres.test.ts
npx tsx scripts/automation-drafts-smoke.ts
```

What workspaces notice: a run that hits a step the engine can't run now shows FAILED with a sentence explaining why; the step log marks the failed step. Until A3-7…A3-9 land, the five steps would fail this way — do not deploy A3-6 without A3-7…A3-9.

---
### Task A3-7: "Distribute lead / opportunity" steps actually distribute  (fixes: BE-4, part 2)

> **Coordinator note (read first):** don't replace `distributeRecord` as Step 3 below shows: A2-1 already changed it to `distributeRecord(user, type, id, record, unit?: CreateUnitOfWork)` (`src/lib/repositories/create-unit-of-work.ts`, `{ tx, afterCommit }`). In this task:
> - define `export type AfterCommitTasks = CreateUnitOfWork["afterCommit"];`;
> - make the distribute steps call `distributeRecord(actor, type, id, record, { tx: client, afterCommit })`;
> - adapt the tests to that call shape.
>
> Everything else in this task (passing `afterCommit` through `executeAutomationWorkflow`, `runAfterCommit`) stays as written.

**Why:** The builder offers these steps, the engine ignored them. They now call the same distribution engine as new leads use. Because a run happens inside its own transaction, distribution must use that transaction's connection (otherwise it can't see changes made by earlier steps and can deadlock with them), and the "distribution succeeded/failed" automations it fires must wait until the run has committed.

**Verified against code:** `distributeRecord(user, entityTypeInput, entityId, record)` (`src/lib/server/distribution-engine.ts:767-813`) checks the DISTRIBUTION module, opens its **own** `withTransaction` (new connection), updates `ownerId`, writes the assignment log, then awaits `runAutomationsForEvent(... "<TYPE>_DISTRIBUTION_SUCCESS|FAILED" ...)`. Called from inside a run, its update on another connection would wait for row locks the run holds (e.g. after an "update lead" step) while the run waits for it — the BE-2 deadlock. `distribution-engine.ts` statically imports `automations-postgres.ts`, so the engine must be imported dynamically from the automation side.

**Files:**
- Modify: `src/lib/server/distribution-engine.ts` (lines 767-813)
- Modify: `src/lib/repositories/automations-postgres.ts` — `executeAutomationAction` signature (305-315) + new branch; `executeAutomationWorkflow` options and action call (988-1104); `run_automation` branch (889-918); `runAutomationsForEvent` (1520-1534); `enrollRecordsInAutomation` (1592-1606)
- Test: `tests/distribution-engine-postgres.test.ts` (extend), `tests/automations-postgres.test.ts` (extend)

**Interfaces:**
- Changes: `distributeRecord(user, entityTypeInput, entityId, record, options?: { client?: Queryable; afterCommit?: AfterCommitTasks })`. Without options it behaves exactly as today (all four existing callers unchanged).
- Produces in `automations-postgres.ts`:
  - `export type AfterCommitTasks = Array<() => Promise<unknown>>`
  - `executeAutomationWorkflow(..., options: { startNodeIds?; resumeJobId?; client?; visitedAutomationIds?; afterCommit?: AfterCommitTasks })`
  - `executeAutomationAction(...)` gains a last parameter `afterCommit?: AfterCommitTasks` and now returns `Promise<unknown>`; a returned string becomes the step's `result` in the run log.
  - `async function runAfterCommit(tasks: AfterCommitTasks): Promise<void>` (module-private) — runs each task, logs and swallows failures.
- `distribution-engine.ts` imports `type AfterCommitTasks` from `automations-postgres.ts` as a **type-only** import (no runtime cycle added).

- [ ] **Step 1: failing tests**

In `tests/distribution-engine-postgres.test.ts`, inside `describe("direct Postgres distribution engine", ...)`, add:

```ts
  it("inside a caller's transaction: uses the caller's client and defers the distribution automations until after commit", async () => {
    pushRule({
      id: "rule-1", tenantId: "tenant-1", name: "Web lead rule", entityType: "LEAD", priority: 10, strategy: "ROUND_ROBIN",
      roundRobinCursor: 0, conditions: [{ field: "source", value: "Website" }], targets: [{ userId: "user-1" }, { userId: "user-2" }],
    });
    state.users.push({ id: "user-1", name: "A", email: "a@example.com" }, { id: "user-2", name: "B", email: "b@example.com" });
    state.leads.push({ id: "lead-1", tenantId: "tenant-1", ownerId: null });
    const { withTransaction } = await import("@/lib/db/transaction");
    const callerClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const afterCommit: Array<() => Promise<unknown>> = [];

    const { distributeRecord } = await import("@/lib/server/distribution-engine");
    const result = await distributeRecord({ id: "admin-1", tenantId: "tenant-1" }, "LEAD", "lead-1", { source: "Website" }, { client: callerClient as any, afterCommit });

    expect(result.assignedUserId).toBe("user-2");
    expect(withTransaction).not.toHaveBeenCalled();
    expect(runAutomationsForEventMock).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(1);
    await afterCommit[0]();
    expect(runAutomationsForEventMock).toHaveBeenCalledWith(expect.anything(), "LEAD_DISTRIBUTION_SUCCESS", "LEAD", "lead-1", expect.objectContaining({ assignedUserId: "user-2" }));
  });
```

> The file's `@/lib/db/query` mock routes statements by SQL text and ignores which client ran them, so the state assertions keep working when the caller's client is used.

In `tests/automations-postgres.test.ts`, add near the other top-level mocks:

```ts
const distributeRecordMock = vi.fn(async (_user: any, _type: string, _id: string, _record: any, _options?: any) => ({ assignedUserId: "user-7", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched rule" }));
vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: distributeRecordMock }));
```

and `distributeRecordMock.mockClear();` in the top-level `beforeEach`. Then, inside the top-level `describe`:

```ts
  describe("distribute steps (BE-4)", () => {
    const automationWith = (type: string, triggerType = "LEAD_CREATED") => ({
      id: "automation-1", name: "Distribute", trigger: { type: triggerType }, isActive: true,
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "d", data: { type } }], edges: [{ source: "trigger", target: "d" }] },
    });

    it("distribute_lead distributes the current lead row and logs who got it", async () => {
      queryMock.mockResolvedValueOnce([automationWith("distribute_lead")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Lead"')) return { id: "lead-1", source: "Website", ownerId: null };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0].status).toBe("COMPLETED");
      expect(distributeRecordMock).toHaveBeenCalledWith(expect.anything(), "LEAD", "lead-1", expect.objectContaining({ source: "Website" }), expect.objectContaining({ afterCommit: expect.any(Array) }));
      const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
      expect(insert![1][7].steps[1].result).toBe("Assigned to user-7");
    });

    it("distribute_lead on an opportunity trigger distributes the opportunity's lead", async () => {
      queryMock.mockResolvedValueOnce([automationWith("distribute_lead", "OPPORTUNITY_CREATED")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Lead"')) return { id: "lead-5" };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_CREATED", "OPPORTUNITY", "opp-1", { id: "opp-1", leadId: "lead-5" });
      expect(distributeRecordMock.mock.calls[0][1]).toBe("LEAD");
      expect(distributeRecordMock.mock.calls[0][2]).toBe("lead-5");
    });

    it("work deferred until after commit runs only after the run is recorded", async () => {
      const order: string[] = [];
      distributeRecordMock.mockImplementationOnce(async (_u, _t, _id, _r, options) => {
        options.afterCommit.push(async () => { order.push("after-commit"); });
        return { assignedUserId: "user-7", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched rule" };
      });
      queryMock.mockResolvedValueOnce([automationWith("distribute_opportunity", "OPPORTUNITY_CREATED")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Opportunity"')) return { id: "opp-1" };
        return null;
      });
      executeMock.mockImplementation(async (sql: string) => {
        if (String(sql).includes('insert into "AutomationExecution"')) order.push("execution-recorded");
        return 1;
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_CREATED", "OPPORTUNITY", "opp-1", { id: "opp-1" });
      expect(order).toEqual(["execution-recorded", "after-commit"]);
    });
  });
```

In the "every step type has a handler" test from A3-6, remove `"distribute_lead"` and `"distribute_opportunity"` from `NOT_YET_IMPLEMENTED`.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/distribution-engine-postgres.test.ts tests/automations-postgres.test.ts`
→ distribution test: `withTransaction` was called and `runAutomationsForEvent` called inline; automation tests: runs FAILED with `AUTOMATION_STEP_NOT_IMPLEMENTED:distribute_lead`; the handler-coverage test lists the two distribute types.

- [ ] **Step 3: implementation**

`src/lib/server/distribution-engine.ts` — add `import type { AfterCommitTasks } from "@/lib/repositories/automations-postgres";` and replace `distributeRecord` with:

```ts
export async function distributeRecord(
  user: TenantUser,
  entityTypeInput: string,
  entityId: string,
  record: Record<string, unknown>,
  // From inside an automation run (BE-4): `client` is the run's transaction, so distribution sees
  // the run's own changes and can't deadlock with it; `afterCommit` collects the
  // DISTRIBUTION_SUCCESS/FAILED automations so they fire only once the run has committed.
  options: { client?: Queryable; afterCommit?: AfterCommitTasks } = {},
): Promise<DistributionResult> {
  const tenantId = tenantIdFor(user);
  const entityType = normalizeEntityType(entityTypeInput);

  if (!(await isModuleEnabledForTenant(tenantId, "DISTRIBUTION"))) {
    return { assignedUserId: null, ruleId: null, strategy: null, reason: "Distribution module disabled for tenant" };
  }

  let trace: DistributionTrace[] = [];
  const work = async (client: Queryable) => {
    const resolved = await resolveDistribution(tenantId, entityType, record, false, client);
    trace = resolved.trace;

    if (resolved.result.assignedUserId) {
      const table = entityType === "OPPORTUNITY" ? '"Opportunity"' : '"Lead"';
      await execute(
        `update ${table} set "ownerId" = $1, "updatedAt" = $2 where "tenantId" = $3 and id = $4`,
        [resolved.result.assignedUserId, new Date().toISOString(), tenantId, entityId],
        client,
      );

      await writeAssignmentLog(
        {
          tenantId,
          ruleId: resolved.result.ruleId,
          entityType,
          entityId,
          assignedUserId: resolved.result.assignedUserId,
          strategy: resolved.result.strategy,
          reason: resolved.result.reason,
          trace: resolved.trace,
        },
        client,
      );
    }

    return resolved.result;
  };
  const result = options.client ? await work(options.client) : await withTransaction(user, work);

  const eventSuffix = result.assignedUserId ? "DISTRIBUTION_SUCCESS" : "DISTRIBUTION_FAILED";
  const fireDistributionAutomations = () =>
    runAutomationsForEvent(user, `${entityType}_${eventSuffix}`, entityType, entityId, { ...record, ...result }).catch(() => undefined);
  if (options.afterCommit) options.afterCommit.push(fireDistributionAutomations);
  else await fireDistributionAutomations();

  return result;
}
```

(Keep `trace` usage as before — it was only assigned; if lint flags it as unused, leave it as it is today.) `writeAssignmentLog`'s second parameter is typed `TransactionClient`; `Queryable` and `TransactionClient` are both `Pick<PoolClient, "query">`, so this type-checks.

`src/lib/repositories/automations-postgres.ts`:

1. Near the top (after the `TenantUser` type):

```ts
// Work that must wait until a run's transaction has committed (automations fired by a
// distribute step, for example). Discarded if the run fails and rolls back.
export type AfterCommitTasks = Array<() => Promise<unknown>>;

async function runAfterCommit(tasks: AfterCommitTasks) {
  for (const task of tasks) {
    await task().catch((error) => console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_AFTER_COMMIT_FAILED", error: error instanceof Error ? error.message : String(error) })));
  }
}
```

2. `executeAutomationAction`: add a final parameter `afterCommit?: AfterCommitTasks` and change the return type to `Promise<unknown>`. Add this branch (anywhere before the final `throw`, e.g. right after `assign_owner`):

```ts
  if (type === "distribute_lead" || type === "distribute_opportunity") {
    const target = type === "distribute_lead" ? "LEAD" : "OPPORTUNITY";
    const targetId = entityType === target ? entityId : String((target === "LEAD" ? record.leadId : record.opportunityId) ?? "");
    if (!targetId || !user.tenantId) return;
    // The current row, so rules see changes made by earlier steps of this run.
    const current = await queryOne<Record<string, unknown>>(
      `select * from ${target === "LEAD" ? '"Lead"' : '"Opportunity"'} where id = $1 and "tenantId" = $2 limit 1`,
      [targetId, user.tenantId],
      client,
    );
    if (!current) return;
    // Dynamic import: distribution-engine.ts imports this file.
    const { distributeRecord } = await import("@/lib/server/distribution-engine");
    const result = await distributeRecord(user, target, targetId, current, { client, afterCommit });
    return result.assignedUserId ? `Assigned to ${result.assignedUserId}` : `Not assigned (${result.reason})`;
  }
```

3. `run_automation` branch: pass the tasks on — `executeAutomationWorkflow(user, targetAutomation, entityType, entityId, record, "LIVE", { client, visitedAutomationIds: nextVisited, afterCommit })`.

4. `executeAutomationWorkflow`: add `afterCommit?: AfterCommitTasks` to the `options` type; in the action call (A3-6 version) capture the outcome:

```ts
          const outcome = await executeAutomationAction(user, entityType, entityId, record, nodeData, String((automation.trigger as Record<string, unknown> | undefined)?.type ?? "AUTOMATION"), options.client, visitedAutomationIds, automation.id ?? null, options.afterCommit);
          if (outcome !== undefined) stepLog.result = outcome;
```

5. `runAutomationsForEvent` and `enrollRecordsInAutomation`: declare `const afterCommit: AfterCommitTasks = [];` right before the `try`, pass `{ client, afterCommit }` to `executeAutomationWorkflow`, and right after the `await withTransaction(...)` resolves add `await runAfterCommit(afterCommit);` (inside the `try`, before `results.push`/`succeeded += 1`). On the `catch` path the tasks are simply dropped.

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/distribution-engine-postgres.test.ts tests/automations-postgres.test.ts` → pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npx vitest run tests/forms-postgres.test.ts tests/lead-atomic-writes.test.ts   # the other distributeRecord callers, unchanged behaviour
npm run test
```

What workspaces notice: "Distribute lead/opportunity" steps now assign an owner by the workspace's distribution rules (round-robin cursors advance, assignment log written) and the "distribution succeeded/failed" automations fire after the run. If the Distribution module is off the step records "Not assigned (Distribution module disabled for tenant)".

---
### Task A3-8: "Calculate partner commission" step records the commission — once  (fixes: BE-4, part 3)

**Why:** For aggregator/ed-tech customers partner commissions are the point of the product, and this step — the only automatic way to earn commission — never ran. It now does, inside the run's transaction, and it can't pay twice for the same deal when the automation runs again (a retried delayed step, a later stage change that matches the trigger again, a re-enrolment).

**Verified against code:** `calculateAndRecordCommissionForOpportunity(user, opportunity, triggerEvent)` (`src/lib/server/commission.ts:275-310`): payouts-module check, active `PartnerProfile` for `opportunity.ownerId`, `resolveCommissionRule` (`:165-190`), `writeCommissionLedgerEntry` (`:219-250`, append-only, audits via `createAuditLog` from `crm.ts`). **No idempotency at all**: every call writes a new EARNED row. None of these accept a client, so today they'd write on separate connections. `commission.ts` imports `crm.ts`, which imports `automations-postgres.ts` → dynamic import from the automation side. Corrections are stored with a positive `commissionAmount` and `entryType = 'CORRECTION_DEBIT'` meaning negative (`payouts.ts:749-756`, read the same way at `payouts.ts:306`).

**Idempotency rule chosen (confirmed by owner decision 14):** one EARNED commission per (opportunity, partner). If the net of that pair's ledger rows (EARNED + CORRECTION_CREDIT − CORRECTION_DEBIT) is still > 0, the step records nothing. If corrections brought it to ≤ 0 (the commission was reversed), the step may earn again. A change of deal amount after the commission was recorded is **not** auto-adjusted — the payout admin uses a correction, as today. Concurrent runs for the same deal are serialised with a transaction-scoped advisory lock on the opportunity.

**Files:**
- Modify: `src/lib/server/commission.ts` — `resolveCommissionRule` (165-190), `writeCommissionLedgerEntry` (219-250), `calculateAndRecordCommissionForOpportunity` (270-310)
- Modify: `src/lib/repositories/automations-postgres.ts` — new branch in `executeAutomationAction`; rename the `_triggerEventType` parameter to `triggerEventType` (line 311)
- Test: `tests/commission-ledger.test.ts` (extend), `tests/automations-postgres.test.ts` (extend)

**Interfaces:**
- Changes (all new parameters optional, existing callers unchanged):
  - `resolveCommissionRule(tenantId, params, asOfDate = new Date(), client?: Queryable)`
  - `writeCommissionLedgerEntry(user, input, client?: Queryable)`
  - `calculateAndRecordCommissionForOpportunity(user, opportunity, triggerEvent, options: { client?: Queryable } = {})` — returns `null` also when already recorded.
- Consumes: `resolveAutomationActor` (A3-3) so the ledger's `createdBy` and the audit row point at a real user even for form/system-triggered runs.

- [ ] **Step 1: failing tests**

In `tests/commission-ledger.test.ts`, inside the hoisted `queryOne` mock, add this branch **before** the final `return null;`:

```ts
      if (sql.includes('from "CommissionLedger"') && sql.includes('"opportunityId" = $2')) {
        const rows = state.CommissionLedger.filter((entry) => entry.tenantId === params[0] && entry.opportunityId === params[1] && entry.partnerId === params[2]);
        return {
          earned: rows.filter((entry) => entry.entryType === "EARNED").length,
          net: rows.reduce((sum, entry) => sum + (entry.entryType === "CORRECTION_DEBIT" ? -Number(entry.commissionAmount) : Number(entry.commissionAmount)), 0),
        };
      }
```

and append, inside `describe("calculateAndRecordCommissionForOpportunity — trigger-time flow", ...)`:

```ts
  const activePartnerWithRule = () => {
    dbMocks.state.PartnerProfile = [{ id: "pp-1", tenantId: TENANT, userId: partnerUserId, status: "ACTIVE" }];
    dbMocks.state.CommissionRule = [{
      id: "rule-1", tenantId: TENANT, name: "Default", partnerId: null, opportunityTypeId: null, conditions: {},
      ruleType: "PERCENTAGE", value: 8, priority: 1, isActive: true, effectiveFrom: null, effectiveTo: null, createdAt: new Date().toISOString(),
    }];
  };

  it("records the commission only once per opportunity and partner, however often it runs (BE-4)", async () => {
    activePartnerWithRule();
    const first = await calculateAndRecordCommissionForOpportunity(adminUser, opportunity, "OPPORTUNITY_STAGE_CHANGED");
    const second = await calculateAndRecordCommissionForOpportunity(adminUser, opportunity, "OPPORTUNITY_STAGE_CHANGED");
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(dbMocks.state.CommissionLedger.filter((entry) => entry.entryType === "EARNED")).toHaveLength(1);
  });

  it("may earn again once the earlier commission was fully reversed by a correction", async () => {
    activePartnerWithRule();
    dbMocks.state.CommissionLedger.push(
      { id: "e1", tenantId: TENANT, partnerId: partnerUserId, opportunityId: "opp-1", entryType: "EARNED", commissionAmount: 5600, createdAt: "2026-01-01" },
      { id: "e2", tenantId: TENANT, partnerId: partnerUserId, opportunityId: "opp-1", entryType: "CORRECTION_DEBIT", commissionAmount: 5600, createdAt: "2026-01-02" },
    );
    const entry = await calculateAndRecordCommissionForOpportunity(adminUser, opportunity, "OPPORTUNITY_STAGE_CHANGED");
    expect(entry).not.toBeNull();
  });

  it("with a transaction client: locks the opportunity and runs every statement on that client", async () => {
    activePartnerWithRule();
    const client = { query: vi.fn() };
    await calculateAndRecordCommissionForOpportunity(adminUser, opportunity, "OPPORTUNITY_STAGE_CHANGED", { client: client as any });
    const lockCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("pg_advisory_xact_lock"));
    expect(lockCall?.[1]).toEqual([`commission:${TENANT}:opp-1`]);
    expect(lockCall?.[2]).toBe(client);
    // The Payouts module check (module-entitlements.ts) reads committed settings without a client; skip it.
    const recordQueries = (calls: any[][]) => calls.filter((call) => !String(call[0]).includes("TenantModuleEntitlement"));
    for (const call of recordQueries(dbMocks.queryOne.mock.calls)) expect(call[2]).toBe(client);
    for (const call of recordQueries(dbMocks.query.mock.calls)) expect(call[2]).toBe(client);
  });
```

In `tests/automations-postgres.test.ts`, add near the other top-level mocks:

```ts
const calculateCommissionMock = vi.fn(async (_user: any, _opportunity: any, _trigger: string, _options?: any) => ({ id: "ledger-1", commissionAmount: 5600 }));
vi.mock("@/lib/server/commission", () => ({ calculateAndRecordCommissionForOpportunity: calculateCommissionMock }));
```

with `calculateCommissionMock.mockClear();` in `beforeEach`, and inside the top-level `describe`:

```ts
  it("calculate_commission records the commission for the current opportunity row, on the run's client (BE-4)", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Commission", trigger: { type: "OPPORTUNITY_STAGE_CHANGED" }, isActive: true,
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "c", data: { type: "calculate_commission" } }], edges: [{ source: "trigger", target: "c" }] },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("count(*)")) return { count: 0 };
      if (text.startsWith('select * from "Opportunity"')) return { id: "opp-1", ownerId: "partner-1", amount: 70000 };
      return null;
    });
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_STAGE_CHANGED", "OPPORTUNITY", "opp-1", { id: "opp-1", amount: 1 });
    expect(result[0].status).toBe("COMPLETED");
    expect(calculateCommissionMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), expect.objectContaining({ id: "opp-1", amount: 70000 }), "OPPORTUNITY_STAGE_CHANGED", { client: undefined });
    const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    expect(insert![1][7].steps[1].result).toBe("Commission recorded: 5600");
  });
```

Remove `"calculate_commission"` from `NOT_YET_IMPLEMENTED` in the handler-coverage test.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/commission-ledger.test.ts tests/automations-postgres.test.ts`
→ the "only once" test finds 2 EARNED rows; the client test finds no `pg_advisory_xact_lock` call; the automation test's run is FAILED with `AUTOMATION_STEP_NOT_IMPLEMENTED:calculate_commission`.

- [ ] **Step 3: implementation**

`src/lib/server/commission.ts`:

1. Import `type Queryable`: change line `import { execute, query, queryOne } from "@/lib/db/query";` to `import { execute, query, queryOne, type Queryable } from "@/lib/db/query";`.
2. `resolveCommissionRule`: add a 4th parameter `client?: Queryable` and pass it as the third argument of its `query(...)` call.
3. `writeCommissionLedgerEntry(user, input, client?: Queryable)`: pass `client` to its `queryOne(...)` and to `createAuditLog(user as any, "CREATE", "COMMISSION_LEDGER", data.id, null, data, null, client)`.
4. Replace `calculateAndRecordCommissionForOpportunity` with:

```ts
// Core trigger-time flow, called from the "calculate_commission" automation step (BE-4): resolve
// the opportunity's owning partner, the matching CommissionRule, the amount, and write an EARNED
// ledger entry. A no-op (returns null) if the owner isn't an active partner, no rule matches, or
// the commission for this opportunity and partner is already recorded.
//
// Idempotent per (opportunity, partner): an automation can run again for the same deal (a retried
// delayed step, the trigger matching again on a later stage change, re-enrolment) and must not pay
// twice. Only when corrections have reversed the earlier commission (net <= 0) is it earned again.
// With `client` (the automation run's transaction) everything happens in that transaction and an
// advisory lock on the opportunity serialises two runs for the same deal.
export async function calculateAndRecordCommissionForOpportunity(
  user: TenantUser,
  opportunity: Record<string, any>,
  triggerEvent: string,
  options: { client?: Queryable } = {},
) {
  if (!user.tenantId || !opportunity?.ownerId) return null;
  if (!(await isFeatureEnabledForTenant(user.tenantId, "payoutsEnabled"))) return null;
  const { client } = options;

  const partnerProfile = await queryOne<any>(
    `select id, "userId", status
     from "PartnerProfile"
     where "tenantId" = $1 and "userId" = $2
     limit 1`,
    [user.tenantId, opportunity.ownerId],
    client,
  );
  if (!partnerProfile || partnerProfile.status !== "ACTIVE") return null;

  if (opportunity.id) {
    if (client) await execute("select pg_advisory_xact_lock(hashtext($1))", [`commission:${user.tenantId}:${opportunity.id}`], client);
    const existing = await queryOne<{ earned: number; net: number }>(
      `select count(*) filter (where "entryType" = 'EARNED')::int as earned,
              coalesce(sum(case when "entryType" = 'CORRECTION_DEBIT' then -"commissionAmount" else "commissionAmount" end), 0)::float8 as net
         from "CommissionLedger"
        where "tenantId" = $1 and "opportunityId" = $2 and "partnerId" = $3`,
      [user.tenantId, opportunity.id, opportunity.ownerId],
      client,
    );
    if (Number(existing?.earned ?? 0) > 0 && Number(existing?.net ?? 0) > 0) return null;
  }

  const rule = await resolveCommissionRule(user.tenantId, {
    partnerId: opportunity.ownerId,
    opportunityTypeId: opportunity.opportunityTypeId ?? null,
    record: opportunity,
  }, new Date(), client);

  if (!rule) return null;

  const baseAmount = Number(opportunity.amount ?? 0);
  const commissionAmount = calculateCommissionAmount(rule, baseAmount);

  return writeCommissionLedgerEntry(user, {
    partnerId: opportunity.ownerId,
    opportunityId: opportunity.id,
    commissionRuleId: rule.id,
    entryType: "EARNED",
    baseAmount,
    commissionAmount,
    calculationSnapshot: { rule, baseAmount },
    triggerEvent,
  }, client);
}
```

`src/lib/repositories/automations-postgres.ts`:

1. Rename the parameter `_triggerEventType = "AUTOMATION"` (line 311) to `triggerEventType = "AUTOMATION"`.
2. Add the branch (before the final `throw`):

```ts
  if (type === "calculate_commission") {
    const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
    if (!opportunityId || !user.tenantId) return;
    // The current row: amount, owner and stage as earlier steps of this run left them.
    const opportunity = await queryOne<Record<string, any>>(
      'select * from "Opportunity" where id = $1 and "tenantId" = $2 limit 1',
      [opportunityId, user.tenantId],
      client,
    );
    if (!opportunity) return;
    // Dynamic import: commission.ts imports crm.ts, which imports this file.
    const { calculateAndRecordCommissionForOpportunity } = await import("@/lib/server/commission");
    const actor = await resolveAutomationActor(user, automationId, client);
    const entry = await calculateAndRecordCommissionForOpportunity(actor, opportunity, triggerEventType, { client });
    return entry ? `Commission recorded: ${entry.commissionAmount}` : "No commission recorded (not a partner's deal, no matching rule, already recorded, or Payouts is off)";
  }
```

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/commission-ledger.test.ts tests/commission-engine.test.ts tests/automations-postgres.test.ts` → pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npx tsx scripts/archive-items-smoke.ts     # uses resolveCommissionRule; still passes
npm run test
```

What workspaces notice: an automation with "Calculate partner commission" now writes one EARNED commission row per partner deal (visible in the partner's ledger and the next payout cycle). Re-runs don't add more. Run A3-5's report first: an automation that has carried this step for months will start recording commission for deals going forward (not for past deals).

---
### Task A3-9: "Award points" and "Evaluate badges" steps work  (fixes: BE-4, part 4)

**Why:** The last two silent steps. Points and badges are written inside the run's transaction so that a failed run leaves no stray points, and so "Evaluate badges" (which counts the points the previous step just wrote) sees them.

**Verified against code:** `awardPointsForEvent(user, entityType, record, triggerEventType)` (`src/lib/server/gamification.ts:378-484`) checks the Gamification module, finds the target (`resolveTargetUserId`, `:369-372`: record owner, or `createdBy` for activities), applies anti-gaming rules and writes `GamificationPointsLedger` rows via `writeGamificationPointsLedgerEntry` (`:328-367`). `evaluateBadgesForEvent(user, targetUserId, isPartnerUser, triggerEventType, asOfDate)` (`src/lib/server/badges.ts:152-221`) counts EARNED points for the trigger event in the badge window and inserts `UserBadge` once per window (it is already idempotent per window) — it does **not** check the Gamification module. No function takes a client. Points have no per-run idempotency beyond the optional "duplicate event window" anti-gaming setting (see Risks).

**Files:**
- Modify: `src/lib/server/gamification.ts` — `writeGamificationPointsLedgerEntry` (328-367), `awardPointsForEvent` (378-484), `getPositivePointsEarnedToday` (486-500), `hasRecentDuplicateAward` (502-518)
- Modify: `src/lib/server/badges.ts` — `evaluateBadgesForEvent` (152-221), import line 4
- Modify: `src/lib/repositories/automations-postgres.ts` — new branch + helper `loadCurrentRecord`
- Test: `tests/gamification-automation-client.test.ts` (new), `tests/automations-postgres.test.ts` (extend)

**Interfaces (new parameters optional, existing callers unchanged):**
- `writeGamificationPointsLedgerEntry(user, input, client?: Queryable)`
- `awardPointsForEvent(user, entityType, record, triggerEventType, options: { client?: Queryable } = {})`
- `evaluateBadgesForEvent(user, targetUserId, isPartnerUser, triggerEventType, asOfDate = new Date(), options: { client?: Queryable } = {})`
- Settings and rule *reads* (`readGamificationSettings`, `isUserIncludedInGamification`, `resolveMatchingGamificationRules`, the `Badge` list) stay on the pool: they read committed configuration, not the run's own writes.

- [ ] **Step 1: failing tests**

Create `tests/gamification-automation-client.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/query", () => db);
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => null), automationConditionMatches: vi.fn(() => true) }));
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true), assertTenantModule: vi.fn(async () => undefined) }));

const client = { query: vi.fn() };
const user = { id: "admin-1", tenantId: "t1" };

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('from "GamificationRule"')) return [{ id: "rule-1", tenantId: "t1", triggerEventType: "LEAD_CREATED", audienceScope: "ALL", conditions: {}, pointsAwarded: 10, isActive: true }];
    if (sql.includes('from "Badge"')) return [{ id: "badge-1", name: "Fast starter", audienceScope: "ALL", criteriaRules: { eventType: "LEAD_CREATED", threshold: 1, windowDays: null }, isActive: true }];
    return [];
  });
  db.queryOne.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('insert into "GamificationPointsLedger"')) return { id: "ledger-1", points: 10, entryType: "EARNED" };
    if (sql.includes("count(*)")) return { count: 1 };
    if (sql.includes('insert into "UserBadge"')) return { id: "user-badge-1" };
    return null;
  });
  crmMocks.createAuditLog.mockClear();
});

describe("points and badges inside an automation run's transaction (BE-4)", () => {
  it("awardPointsForEvent writes the ledger row and its audit row on the given client", async () => {
    const { awardPointsForEvent } = await import("@/lib/server/gamification");
    const entries = await awardPointsForEvent(user, "LEAD", { id: "lead-1", ownerId: "rep-1" }, "LEAD_CREATED", { client: client as any });
    expect(entries).toHaveLength(1);
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "GamificationPointsLedger"'));
    expect(insert?.[2]).toBe(client);
    expect(crmMocks.createAuditLog.mock.calls.at(-1)?.[7]).toBe(client);
  });

  it("evaluateBadgesForEvent counts points and awards the badge on the given client", async () => {
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    const earned = await evaluateBadgesForEvent(user, "rep-1", false, "LEAD_CREATED", new Date(), { client: client as any });
    expect(earned).toHaveLength(1);
    for (const fragment of ['from "UserBadge"', "count(*)", 'insert into "UserBadge"']) {
      const call = db.queryOne.mock.calls.find((c) => String(c[0]).includes(fragment));
      expect(call?.[2]).toBe(client);
    }
    expect(crmMocks.createAuditLog.mock.calls.at(-1)?.[7]).toBe(client);
  });
});
```

In `tests/automations-postgres.test.ts`, add near the other top-level mocks:

```ts
const awardPointsMock = vi.fn(async (..._args: any[]) => [{ id: "points-1", points: 10 }, { id: "points-2", points: 5 }]);
const evaluateBadgesMock = vi.fn(async (..._args: any[]) => [{ id: "user-badge-1", badge: { name: "Fast starter" } }]);
vi.mock("@/lib/server/gamification", () => ({
  awardPointsForEvent: awardPointsMock,
  resolveTargetUserId: (entityType: string, record: any) => (entityType === "ACTIVITY" ? record.createdBy : record.ownerId) ?? null,
}));
vi.mock("@/lib/server/badges", () => ({ evaluateBadgesForEvent: evaluateBadgesMock }));
```

with `awardPointsMock.mockClear(); evaluateBadgesMock.mockClear();` in `beforeEach`, and inside the top-level `describe`:

```ts
  it("award_points then evaluate_badges: both run on the run's client against the current record (BE-4)", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Points", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "p", data: { type: "award_points" } }, { id: "b", data: { type: "evaluate_badges" } }],
        edges: [{ source: "trigger", target: "p" }, { source: "p", target: "b" }],
      },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("count(*)")) return { count: 0 };
      if (text.startsWith('select * from "Lead"')) return { id: "lead-1", ownerId: "rep-9" };
      return null;
    });
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1", ownerId: null });
    expect(result[0].status).toBe("COMPLETED");
    expect(awardPointsMock).toHaveBeenCalledWith(expect.anything(), "LEAD", expect.objectContaining({ ownerId: "rep-9" }), "LEAD_CREATED", { client: undefined });
    expect(evaluateBadgesMock).toHaveBeenCalledWith(expect.anything(), "rep-9", false, "LEAD_CREATED", expect.any(Date), { client: undefined });
    const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    expect(insert![1][7].steps.map((step: any) => step.result).slice(1)).toEqual(["Points awarded: 15", "Badges earned: Fast starter"]);
  });
```

In the handler-coverage test, `NOT_YET_IMPLEMENTED` is now empty: delete the set and its `||` condition so the loop checks every action type.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/gamification-automation-client.test.ts tests/automations-postgres.test.ts`
→ `insert?.[2]` is `undefined` (no client threaded), badges calls likewise; the automation run is FAILED with `AUTOMATION_STEP_NOT_IMPLEMENTED:award_points`; the coverage test lists `award_points` and `evaluate_badges`.

- [ ] **Step 3: implementation**

`src/lib/server/gamification.ts` — `import { execute, query, queryOne, jsonbParam, type Queryable } from "@/lib/db/query";`, then:

- `writeGamificationPointsLedgerEntry(user, input, client?: Queryable)`: pass `client` as the 3rd argument of its `queryOne(...)` and as the 8th argument of its `createAuditLog(...)`.
- `getPositivePointsEarnedToday(user, targetUserId, client?: Queryable)` and `hasRecentDuplicateAward(user, input, client?: Queryable)`: pass `client` to their `query`/`queryOne`.
- `awardPointsForEvent(user, entityType, record, triggerEventType, options: { client?: Queryable } = {})`: `const { client } = options;` then pass `client` to: the `PartnerProfile` `queryOne`, `getPositivePointsEarnedToday(user, targetUserId, client)`, `hasRecentDuplicateAward(user, {...}, client)`, every `createAuditLog(..., null, null, {...})` call in the function (add `client` as the 8th argument), and `writeGamificationPointsLedgerEntry(user, {...}, client)`. Leave `isUserIncludedInGamification`, `resolveMatchingGamificationRules` and `readGamificationSettings` unchanged. Update the function's comment: "called from the award_points automation step (BE-4); with `client`, all writes happen in the run's transaction."

`src/lib/server/badges.ts` — `import { execute, query, queryOne, type Queryable } from "@/lib/db/query";` and change the signature to

```ts
export async function evaluateBadgesForEvent(
  user: TenantUser,
  targetUserId: string,
  isPartnerUser: boolean,
  triggerEventType: string,
  asOfDate: Date = new Date(),
  // From an automation run (BE-4): the run's transaction, so the points the award_points step just
  // wrote are counted and a failed run leaves no badge behind.
  options: { client?: Queryable } = {},
) {
```

then pass `options.client` to the existing-award `queryOne`, the points `count(*)` `queryOne`, the `insert into "UserBadge"` `queryOne`, and as the 8th argument of `createAuditLog(...)`. The `Badge` list `query` stays on the pool.

`src/lib/repositories/automations-postgres.ts` — add a helper above `executeAutomationAction`:

```ts
// The triggering record as it is now in this run's transaction (earlier steps may have changed the
// owner, stage, amount...), over the copy taken when the event fired.
async function loadCurrentRecord(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, client?: Queryable) {
  const table = ({ LEAD: '"Lead"', OPPORTUNITY: '"Opportunity"', ACTIVITY: '"Activity"' } as Record<string, string>)[entityType];
  if (!table || !user.tenantId) return record;
  const row = await queryOne<Record<string, unknown>>(`select * from ${table} where id = $1 and "tenantId" = $2 limit 1`, [entityId, user.tenantId], client);
  return row ? { ...record, ...row } : record;
}
```

and the branch (before the final `throw`):

```ts
  if (type === "award_points" || type === "evaluate_badges") {
    if (!user.tenantId) return;
    if (!(await isFeatureEnabledForTenant(user.tenantId, "gamificationEnabled"))) return "Skipped (Gamification is off)";
    const current = await loadCurrentRecord(user, entityType, entityId, record, client);
    const actor = await resolveAutomationActor(user, automationId, client);
    // Dynamic imports: gamification.ts and badges.ts import crm.ts, which imports this file.
    if (type === "award_points") {
      const { awardPointsForEvent } = await import("@/lib/server/gamification");
      const entries = await awardPointsForEvent(actor, entityType, current, triggerEventType, { client });
      const total = entries.reduce((sum: number, entry: any) => sum + Number(entry?.points ?? 0), 0);
      return entries.length ? `Points awarded: ${total}` : "No points awarded";
    }
    const { resolveTargetUserId } = await import("@/lib/server/gamification");
    const targetUserId = resolveTargetUserId(entityType, current as Record<string, any>);
    if (!targetUserId) return "No badge (the record has no owner)";
    const partner = await queryOne<{ id: string }>('select id from "PartnerProfile" where "tenantId" = $1 and "userId" = $2 limit 1', [user.tenantId, targetUserId], client);
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    const earned = await evaluateBadgesForEvent(actor, targetUserId, !!partner, triggerEventType, new Date(), { client });
    return earned.length ? `Badges earned: ${earned.map((item: any) => item.badge?.name ?? item.badgeId).join(", ")}` : "No new badge";
  }
```

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/gamification-automation-client.test.ts tests/gamification.test.ts tests/gamification-postgres.test.ts tests/badges.test.ts tests/automations-postgres.test.ts` → pass. The handler-coverage test now checks **every** action type in `AUTOMATION_NODE_TYPES` and passes.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
/usr/bin/grep -n "NOT_YET_IMPLEMENTED" tests/automations-postgres.test.ts    # prints nothing
```

What workspaces notice: "Award points" and "Evaluate badges" steps start awarding points/badges to the record's owner for every active gamification rule whose trigger matches the automation's trigger (e.g. `LEAD_CREATED`). An automation started manually or by a journey (`MANUAL` trigger) matches no rule and awards nothing — the step result says "No points awarded".

---
### Task A3-10: replaced by A3-10a, A3-10b and A3-10c (after A3-12)

> **Amended after owner decisions 15 + 17:** the original A3-10 (an inline call inside the run's transaction; a failing webhook failed the whole run and rolled back the run's earlier changes) is superseded. Each webhook step now has a setting `deliveryMode`:
> - `"wait"` (the default, and what every existing step gets): the call is made with no transaction open, and a failure stops the run at that step while keeping what earlier steps did;
> - `"background"`: the call goes into the webhook outbox and is retried.
>
> The work is split into three tasks placed **after A3-12**, because the new run loop also drives A3-12's delayed-step resumes:
> - **A3-10a:** wait mode and the segmented run loop;
> - **A3-10b:** background mode through `WebhookOutbox` (migration 0155);
> - **A3-10c:** the builder setting and the save-time checks.
>
> Do A6-2a (`safeOutboundFetch`) before A3-10a.

---
### Task A3-11: Only workspace admins publish automations or make them live  (fixes: SEC-6, authoring half; BE-1's "automation-admin permission")

> **Amended after owner decision N1 (2026-12-04):** for **marketing journeys**, launching, resuming or restoring a journey version is allowed for workspace admins **and roles whose Marketing permission is Full**. Check with `canUseModule(user, "marketing", "full")` or the existing equivalent in `src/lib/module-access.ts`. Plain automations stay admins-only, as this task describes. Add one test for each journey route: Marketing = Full is allowed, Marketing = write is refused with the 403 message "Ask an admin or a marketing manager to launch this journey", and an admin is allowed. Decision N2 (a "wait" webhook inside "Run another automation" holds the parent transaction for up to 10 s) is **accepted for phase A**.

> **Amended after owner decision 3:** only workspace admins may publish (make live) automations — not roles with Automations = Full, and not roles with Integrations = Full. Everyone with Automations write access can still build and save drafts. "Workspace admin" is A1-2's meaning (Admin & Settings = Full, the rule `requireTenantAdmin` checks), plus platform admins. This replaces the original A3-11 (integrations access for adding webhook / app-action steps) and the section's old decision D7. Decision 12 ("admins and Integrations = Full may add webhook or app-action steps") is still met: a draft may contain any step, and only an admin can make it run, and every admin has integrations access (`hasIntegrationsAccess`). So the separate outbound-step check (`assertOutboundStepsAllowed`) could never refuse anyone who passed this check, and it is not built. If decision 3 is ever relaxed, bring it back from the plan's history.

**Why:** an automation acts on every record in the workspace, whatever its author can see. For example, "on any lead update → set owner to me", or "on new lead → webhook to my server", which quietly sends every new student enquiry off-platform and gets around export limits and approvals. Today any role that can edit automations can make one live.

**Verified against code (re-read 2026-12-03):**
- `POST /api/automation-v2` (`src/app/api/automation-v2/route.ts:19-25`) and `POST /api/automation-v2/[id]/publish` (`publish/route.ts:7-17`) call `requireInternalUser` only.
- `createAutomationForTenant` (`automations-postgres.ts:1212-1246`), `publishAutomationForTenant` (`:1278-1307`) and `updateAutomationForTenant` (`:1333-1372`) check only that the module is on.
- Callers that make things live:
  - the builder's publish (`use-automation-builder.tsx:596`);
  - the API create without `asDraft`;
  - journeys: `marketing-journeys.ts:81` creates the journey's automation **switched off and empty**, `:156` switches it on or off when the journey changes status, and `:224` restores a journey version's workflow. Journey workflows are edited in the automation builder (`journeys-panel.tsx:443` links there) and published through the same publish route.
- Scripts: `scripts/archive-owner-smoke.ts:56,64` create live automations as a **non-admin** creator and must switch to drafts. `automation-drafts-smoke.ts`, `system-activity-smoke.ts`, `voice-bot-triggers-smoke.ts` and `archive-smoke.ts` already use an admin.

**What "make live" means here:**
- publishing (always);
- creating without `asDraft`, unless `isActive === false` (journeys create their automation switched off and empty, and switching it on later is checked);
- an update that **changes** the trigger or the workflow, or switches the automation **on**. Renaming, editing the description and switching **off** stay open, because switching off is the safe direction.

**Files:**
- Modify: `src/lib/repositories/automations-postgres.ts`:
  - new `assertCanPublishAutomations` after `assertWorkflowStepsSupported` (`:1164-1172`);
  - calls in `createAutomationForTenant` (after `const asDraft = …`, `:1214`), `publishAutomationForTenant` (after its `assertFeatureEnabled`, `:1279`) and `updateAutomationForTenant` (after the `AUTOMATION_ARCHIVED` check, `:1338`).
- Modify: `src/lib/server/automation-route-errors.ts` (A3-4 version).
- Modify: `scripts/automation-workflow-audit.ts` (A3-5): one comment line.
- Modify: `scripts/archive-owner-smoke.ts:56` and `:64`.
- Test: `tests/automations-postgres.test.ts` (extend) and `tests/automation-route-errors.test.ts` (extend).

**Interfaces:**
- Produces: `export function assertCanPublishAutomations(user: TenantUser): void`. It throws `Error("AUTOMATION_PUBLISH_FORBIDDEN")`.
- Produces a route mapping: `AUTOMATION_PUBLISH_FORBIDDEN` → HTTP 403 `{ code: "USER_MESSAGE", message: "Only workspace admins can publish automations or switch them on. Your changes are saved as a draft; ask an admin to publish them." }`. `isAutomationValidationError` also returns true for it, so the older POST/PATCH routes answer 403 with this message instead of 500.
- Consumes: `user.isTenantAdmin` (A1-2's meaning) and `user.isPlatformAdmin`; `canonicalJson` (already in `automations-postgres.ts`; a hoisted function declaration).

- [ ] **Step 1: failing tests**

Append to `tests/automations-postgres.test.ts` (inside the top-level `describe`):

```ts
  describe("only workspace admins make automations live (owner decision 3)", () => {
    // Automations and Integrations both at Full, but not Admin & Settings: not a workspace admin.
    const editor = { id: "user-2", tenantId: "tenant-1", isTenantAdmin: false, role: { permissions: { modules: { automations: "full", integrations: "full" } } } } as any;
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
    const platformAdmin = { id: "platform-1", tenantId: "tenant-1", isPlatformAdmin: true } as any;
    const live = { name: "A", description: null, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] } };
    const existing = { id: "automation-1", tenantId: "tenant-1", ...live, draft: { ...live, name: "B" }, publishedVersion: 1, isActive: false, deletedAt: null, createdBy: "user-2" };
    const otherWorkflow = { nodes: [{ id: "n", data: { type: "notify_user", title: "Hi" } }], edges: [] };

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.startsWith('insert into "AutomationV2"')) return { ...existing, id: "automation-9" };
        if (text.startsWith('update "AutomationV2"')) return { ...existing, publishedVersion: 2 };
        if (text.includes('from "AutomationV2"')) return existing;
        return null;
      });
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });
    const wroteAutomation = () => queryOneMock.mock.calls.some((call) => /^(insert into|update) "AutomationV2"/.test(String(call[0])));

    it("a non-admin can't publish, even with Automations and Integrations at Full", async () => {
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(editor, "automation-1")).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      expect(wroteAutomation()).toBe(false);
    });

    it("…nor create a live automation; a draft, or one created switched off (journeys), is fine", async () => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(editor, { name: "N", workflow: otherWorkflow })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      expect(wroteAutomation()).toBe(false);
      await expect(createAutomationForTenant(editor, { name: "N", asDraft: true, workflow: otherWorkflow })).resolves.toBeDefined();
      await expect(createAutomationForTenant(editor, { name: "[Journey] J", isActive: false, trigger: { type: "MANUAL" } })).resolves.toBeDefined();
    });

    it("…nor switch one on or change what it runs; renaming and switching off are fine", async () => {
      const { updateAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(updateAutomationForTenant(editor, "automation-1", { isActive: true })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { workflow: otherWorkflow })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { trigger: { type: "LEAD_UPDATED" } })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { name: "Renamed" })).resolves.toBeDefined();
      await expect(updateAutomationForTenant(editor, "automation-1", { isActive: false })).resolves.toBeDefined();
      // The same workflow sent back unchanged (a full-object PATCH) is not a change.
      await expect(updateAutomationForTenant(editor, "automation-1", { workflow: { edges: [], nodes: [] } })).resolves.toBeDefined();
    });

    it("workspace admins and platform admins can do all of it", async () => {
      const { createAutomationForTenant, publishAutomationForTenant, updateAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      for (const user of [admin, platformAdmin]) {
        await expect(publishAutomationForTenant(user, "automation-1")).resolves.toBeDefined();
        await expect(createAutomationForTenant(user, { name: "N", workflow: otherWorkflow })).resolves.toBeDefined();
        await expect(updateAutomationForTenant(user, "automation-1", { isActive: true, workflow: otherWorkflow })).resolves.toBeDefined();
      }
    });
  });
```

Append to `tests/automation-route-errors.test.ts` (inside its `describe`):

```ts
  it("says that only admins publish, and that the changes are kept as a draft", async () => {
    const response = automationRouteError(new Error("AUTOMATION_PUBLISH_FORBIDDEN"), "Failed");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "USER_MESSAGE",
      message: "Only workspace admins can publish automations or switch them on. Your changes are saved as a draft; ask an admin to publish them.",
    });
  });
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automations-postgres.test.ts tests/automation-route-errors.test.ts`
→ the three "non-admin can't" tests resolve instead of rejecting (and `wroteAutomation()` is true). The route test gets 500 (`serverError`).

- [ ] **Step 3: implementation**

In `src/lib/repositories/automations-postgres.ts`, after `assertWorkflowStepsSupported`, add:

```ts
// Owner decision 3 (2026-12-03): only workspace admins make an automation live -- publish it,
// create it live, change the trigger or workflow it runs, or switch it on. An automation acts on
// every record in the workspace whatever its author can see, and a webhook step can send every
// new lead off-platform. "Workspace admin" is A1-2's meaning (Admin & Settings = Full, what
// requireTenantAdmin checks); platform admins too. Anyone with Automations write access can still
// build and save drafts. Every admin also has integrations access, which covers decision 12 (who
// may add webhook / app-action steps) without a separate check.
export function assertCanPublishAutomations(user: TenantUser) {
  const candidate = user as TenantUser & { isTenantAdmin?: boolean };
  if (candidate.isTenantAdmin || candidate.isPlatformAdmin) return;
  throw new Error("AUTOMATION_PUBLISH_FORBIDDEN");
}
```

Calls:
- `createAutomationForTenant`, right after `const asDraft = payload.asDraft === true;`:

```ts
  // Journeys create their automation switched off (isActive: false); switching it on is checked
  // in updateAutomationForTenant.
  if (!asDraft && payload.isActive !== false) assertCanPublishAutomations(user);
```

- `publishAutomationForTenant`, right after its `await assertFeatureEnabled(...)` line: `assertCanPublishAutomations(user);`
- `updateAutomationForTenant`, right after `if (existing.deletedAt) throw new Error("AUTOMATION_ARCHIVED");`:

```ts
    // Switching on, or changing what runs, makes the automation live (decision 3). Renaming and
    // switching off don't. A full-object PATCH that sends the same trigger/workflow back isn't a change.
    const switchesOn = payload.isActive === true && existing.isActive !== true;
    const changesWhatRuns =
      (payload.trigger !== undefined && canonicalJson(payload.trigger) !== canonicalJson(existing.trigger)) ||
      (payload.workflow !== undefined && canonicalJson(payload.workflow) !== canonicalJson(existing.workflow));
    if (switchesOn || changesWhatRuns) assertCanPublishAutomations(user);
```

In `src/lib/server/automation-route-errors.ts` (A3-4 version), before the final `return serverError(...)`:

```ts
  if (message === "AUTOMATION_PUBLISH_FORBIDDEN") {
    return userMessage("Only workspace admins can publish automations or switch them on. Your changes are saved as a draft; ask an admin to publish them.", 403);
  }
```

and change `isAutomationValidationError` to `return message.startsWith(FIELD_NOT_WRITABLE) || message === "AUTOMATION_PUBLISH_FORBIDDEN";`.

In `scripts/automation-workflow-audit.ts` (A3-5), change the comment line `- notes: webhook / app-action steps (only admins or Integrations "full" may publish them now)` to `- notes: webhook / app-action steps (only workspace admins may publish automations now)`.

In `scripts/archive-owner-smoke.ts`, the non-admin creator can no longer create a live automation. Add `asDraft: true` to both creates:
- line 56: `createAutomationForTenant(creator, { name: "Creator's automation", trigger: { type: "MANUAL" }, asDraft: true })`;
- line 64: `createAutomationForTenant(creator, { name: "Older automation", trigger: { type: "MANUAL" }, asDraft: true })`.

Archiving doesn't depend on being live.

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automations-postgres.test.ts tests/automation-route-errors.test.ts tests/marketing-journeys.test.ts` → pass. The journeys test mocks the automation repository, so it is unaffected.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
npx tsx scripts/automation-drafts-smoke.ts     # its user is a tenant admin; passes
npx tsx scripts/archive-owner-smoke.ts         # passes with the asDraft change
npx tsx scripts/system-activity-smoke.ts       # admin user; passes
```

A3-14 adds the real-database check: a non-admin's live create is refused and their draft is saved.

What workspaces notice:
- People who are not workspace admins get "Only workspace admins can publish automations or switch them on…" when they publish, create a live automation through the API, change a live automation's trigger or workflow, or switch one on. Their draft is kept.
- Journeys: launching, resuming or restoring a version of a journey now needs a workspace admin too, because each of these switches on, or changes, the journey's automation. See new decision N1.
- Existing automations keep running.

---
### Task A3-12: Delayed steps — claim once, write the outcome outside the failed transaction, recover abandoned claims  (fixes: BE-3)

> **Amended after owner decisions 15 + 17:** A3-10a, which now comes **after** this task, replaces `processDueAutomationJobsInternal` once more, so that resumed steps run through the segmented runner (`runAutomationInSegments`). Its claim, fence, back-off, cancel and abandoned-claim behaviour, and every test in this task, stay exactly as written here. A3-10a adds a checkpoint of `resumeNodeIds` at each "wait" webhook and a no-retry FAILED when such a webhook fails. Build this task as written first.

**Why:** Two things go wrong with "wait 2 days, then …" steps today. (1) Two workers (or the worker and an admin pressing "process due") can both pick up the same waiting step and send the email or webhook twice. (2) When a step hits a database error, the code tries to record "retry later" inside the transaction Postgres has already aborted, that write fails too, everything rolls back, and the step stays due — it reruns every minute forever, repeating any email/webhook before the failing step, and never reaches FAILED.

**Verified against code (`automations-postgres.ts:1664-1726`):** due rows are read without a lock (`:1668-1675`); each is processed in its own transaction behind `pg_try_advisory_xact_lock` (`:1679-1681`) but `status = 'PENDING'` is never re-checked, and the xact lock is released at commit — so a second tick that read the same row runs it again. The failure branch (`:1712-1722`) writes on the aborted client. **Extra bug found:** for the FAILED case it sets `"runAt" = null`, but `AutomationQueue."runAt"` is `NOT NULL` (`db-bootstrap/base-schema.sql:450`), so even outside an aborted transaction the third failure could never be recorded. Also: nothing records a FAILED run for a resumed step (no `AutomationExecution` row), so the run history doesn't show it. Finding confirmed.

**Design:**
- Claim each row with one atomic `update … where id = $1 and (PENDING and due, or RUNNING with an expired lease) returning …`, setting `RUNNING`, `attempts + 1` and `leaseExpiresAt = now + 10 min`. Only one caller's update matches.
- Run the workflow in its own transaction. Finish with `update … set status = 'COMPLETED' where id = $1 and status = 'RUNNING' and attempts = <claimed attempts>` (the attempts value is the fencing token). If that matches 0 rows, someone else owns the row now (a journey cancelled it, or the lease expired and another worker reclaimed it) → throw `AUTOMATION_QUEUE_LEASE_LOST`, which rolls the run's own changes back.
- On any failure, `withTransaction` has already rolled back; the outcome (PENDING with back-off, or FAILED after 3 attempts) and a FAILED run-history row are written as **new** autocommit statements, fenced the same way.
- A claim whose lease ran out (the process died mid-run) is picked up again like a failed attempt; a row that has used up its attempts that way is marked FAILED without running.
- The advisory lock is no longer needed.

**Files:**
- Create: `migrations/0154_automation_queue_lease.sql`
- Modify: `src/lib/repositories/automations-postgres.ts` — imports (lines 2-3: drop `withAdvisoryLock`, add `queryOneAsSystem`, `executeAsSystem`); replace `processDueAutomationJobsInternal` (1658-1726)
- Test: `tests/automations-postgres.test.ts` — **replace** the two existing queue tests ("processes due queue jobs under an advisory lock", "cancels a due queue job … disabled") and add new ones

**Interfaces:**
- Unchanged exports: `processDueAutomationJobs(limit = 50)`, `processDueAutomationJobsForTenant(user, limit = 25)` → `{ processed, failed }`.
- Produces: `export const AUTOMATION_QUEUE_LEASE_MS = 10 * 60 * 1000;` `export const AUTOMATION_QUEUE_MAX_ATTEMPTS = 3;`
- New column: `AutomationQueue."leaseExpiresAt" timestamptz null`.
- Consumes: `AfterCommitTasks`/`runAfterCommit` (A3-7); errors' `automationLog` (A3-6).
- Other code touching the table keeps working: `voice-bot-calls.ts:1066` only updates `PENDING` rows; `marketing-journeys.ts:345` cancels rows (a running one then loses its fence and rolls back — cancel wins); `module-health.ts:89` counts overdue `PENDING` rows.

- [ ] **Step 1: failing tests**

In `tests/automations-postgres.test.ts`, delete the two existing tests named above and add (inside the top-level `describe`):

```ts
  describe("delayed steps queue (BE-3)", () => {
    const claimedJob = (overrides: Record<string, unknown> = {}) => ({
      id: "queue-1", tenantId: "tenant-1", userId: "user-1", automationId: "automation-1", entityType: "LEAD", entityId: "lead-1",
      record: { id: "lead-1" }, resumeNodeIds: ["step"], attempts: 1, ...overrides,
    });
    const routeQueue = (options: { claim: any; stepData?: Record<string, unknown>; moduleDisabled?: boolean; completeRows?: number }) => {
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "AutomationQueue"') ? [{ id: "queue-1" }] : []));
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.startsWith('update "AutomationQueue"') && text.includes("returning")) return options.claim;
        if (text.includes('from "User"')) return { id: "user-1", tenantId: "tenant-1" };
        if (text.includes('from "AutomationV2"')) return { id: "automation-1", tenantId: "tenant-1", isActive: true, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "step", data: options.stepData ?? { type: "notify_user", title: "Follow up" } }], edges: [] } };
        if (text.includes('from "TenantModuleEntitlement"')) return options.moduleDisabled ? { status: "DISABLED" } : null;
        return null;
      });
      executeMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("set status = 'COMPLETED'")) return options.completeRows ?? 1;
        if (text.includes('insert into "Notification"') && (options.stepData as any)?.fail) throw Object.assign(new Error("insert or update on table violates foreign key constraint"), { code: "23503" });
        return 1;
      });
    };
    const queueUpdates = () => executeMock.mock.calls.filter((call) => String(call[0]).startsWith('update "AutomationQueue"'));

    it("claims a due row atomically and runs it only if the claim succeeded", async () => {
      routeQueue({ claim: null });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      const claim = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationQueue"'));
      expect(String(claim![0])).toContain("status = 'RUNNING'");
      expect(String(claim![0])).toContain("attempts = attempts + 1");
      expect(String(claim![0])).toContain('"leaseExpiresAt" <= now()');
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
    });

    it("runs a claimed step, records the run, and completes the row only while it still holds the claim", async () => {
      routeQueue({ claim: claimedJob() });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 1, failed: 0 });
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(true);
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "AutomationExecution"'))).toBe(true);
      const complete = queueUpdates().find((call) => String(call[0]).includes("set status = 'COMPLETED'"));
      expect(String(complete![0])).toContain("status = 'RUNNING' and attempts = $2");
      expect(complete![1]).toEqual(["queue-1", 1]);
    });

    it("a database error in the step is retried later -- written outside the aborted transaction", async () => {
      routeQueue({ claim: claimedJob({ attempts: 1 }), stepData: { type: "notify_user", fail: true } });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 1 });
      const retry = queueUpdates().find((call) => call[1][0] === "PENDING");
      expect(retry).toBeDefined();
      expect(retry![2]).toBeUndefined(); // no transaction client: its own statement
      expect(new Date(retry![1][2]).getTime()).toBeGreaterThan(Date.now());
      const failedRun = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"') && String(call[0]).includes("'FAILED'"));
      expect(failedRun![1][6].steps.at(-1)).toMatchObject({ node: "step", status: "FAILED" });
    });

    it("the third failure marks the row FAILED and keeps its runAt", async () => {
      routeQueue({ claim: claimedJob({ attempts: 3 }), stepData: { type: "notify_user", fail: true } });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      await processDueAutomationJobs(10);
      const final = queueUpdates().find((call) => call[1][0] === "FAILED");
      expect(final![1][2]).toBeNull(); // coalesce($3, "runAt") keeps the NOT NULL column
    });

    it("a row whose claim ran out too often is failed without running again", async () => {
      routeQueue({ claim: claimedJob({ attempts: 4 }) });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 1 });
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
      expect(queueUpdates().some((call) => call[1][0] === "FAILED")).toBe(true);
    });

    it("if the row was taken away meanwhile (cancelled, or reclaimed), nothing is recorded as done or failed", async () => {
      routeQueue({ claim: claimedJob(), completeRows: 0 });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      expect(queueUpdates().some((call) => call[1][0] === "PENDING" || call[1][0] === "FAILED")).toBe(false);
    });

    it("cancels instead of running when the tenant switched Automations off", async () => {
      routeQueue({ claim: claimedJob(), moduleDisabled: true });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      expect(queueUpdates().some((call) => String(call[0]).includes("set status = $1") && call[1][0] === "CANCELLED")).toBe(true);
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
    });
  });
```

Also remove `withAdvisoryLockMock` from the file (its declaration, the `withAdvisoryLock` entry in the `@/lib/db/transaction` mock, and `withAdvisoryLockMock.mockClear()`), since the repository no longer imports it.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automations-postgres.test.ts` → the claim test finds no `update "AutomationQueue" … returning` call (today it reads with `select` and locks with the advisory lock); the retry test sees the outcome written with the (mock) client inside the transaction and no FAILED run row; the FAILED test sees `null` passed for a NOT NULL column via `"runAt" = $3`; and so on.

- [ ] **Step 3: implementation**

Create `migrations/0154_automation_queue_lease.sql`:

```sql
-- Automation engine phase A (BE-3, 2026-12): a delayed step is claimed by one worker at a time.
-- The claim sets status RUNNING and "leaseExpiresAt"; a claim whose lease runs out (the process
-- died mid-run) is picked up again and counts as an attempt.
alter table "AutomationQueue" add column if not exists "leaseExpiresAt" timestamptz;

create index if not exists "AutomationQueue_pending_due_idx" on "AutomationQueue" ("runAt") where status = 'PENDING';
create index if not exists "AutomationQueue_running_lease_idx" on "AutomationQueue" ("leaseExpiresAt") where status = 'RUNNING';

-- Before this, RUNNING was only ever set and cleared inside one transaction, so no committed row
-- should be RUNNING. Any that is (manual edits) becomes reclaimable now.
update "AutomationQueue" set "leaseExpiresAt" = now() where status = 'RUNNING' and "leaseExpiresAt" is null;
```

In `src/lib/repositories/automations-postgres.ts`:

1. Imports: `import { execute, query, queryOne, jsonbParam, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";` and `import { withTransaction } from "@/lib/db/transaction";`
2. Replace `processDueAutomationJobsInternal` (keep the WP07 comment above it) with:

```ts
// BE-3: how long a claim on a delayed step is honoured before another worker may take it over
// (a run is at most a few hundred steps with 10 s webhook calls; this is far above that).
export const AUTOMATION_QUEUE_LEASE_MS = 10 * 60 * 1000;
export const AUTOMATION_QUEUE_MAX_ATTEMPTS = 3;

async function processDueAutomationJobsInternal(input: { tenantId?: string; fallbackUser?: TenantUser; limit: number }) {
  const scoped = Boolean(input.tenantId);
  const readMany = scoped ? query : queryAsSystem;
  const readOne = scoped ? queryOne : queryOneAsSystem;
  const write = scoped ? execute : executeAsSystem;
  const values: unknown[] = [new Date().toISOString(), input.limit];
  const tenantClause = scoped ? ' and "tenantId" = $3' : "";
  if (scoped) values.push(input.tenantId);
  // Due: waiting steps whose time has come, and claims whose lease ran out.
  const due = await readMany<{ id: string }>(
    `select id from "AutomationQueue"
      where ((status = 'PENDING' and "runAt" <= $1) or (status = 'RUNNING' and "leaseExpiresAt" <= $1))${tenantClause}
      order by "runAt" asc
      limit $2`,
    values,
  );
  let processed = 0;
  let failed = 0;
  for (const { id } of due) {
    // Atomic claim: of two callers that read the same row, only one update matches.
    const job = await readOne<any>(
      `update "AutomationQueue"
          set status = 'RUNNING', attempts = attempts + 1, "leaseExpiresAt" = $2, "updatedAt" = now()
        where id = $1
          and ((status = 'PENDING' and "runAt" <= now()) or (status = 'RUNNING' and "leaseExpiresAt" <= now()))
        returning id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", attempts`,
      [id, new Date(Date.now() + AUTOMATION_QUEUE_LEASE_MS).toISOString()],
    );
    if (!job) continue;
    const attempts = Number(job.attempts);
    const startedAt = new Date().toISOString();
    let automationWorkflow: unknown = null;
    const log: Array<Record<string, unknown>> = [];

    // Written after a failed run, in its own statement: the run's transaction is gone by then.
    const recordFailure = async (message: string, steps: unknown[]) => {
      const retry = attempts < AUTOMATION_QUEUE_MAX_ATTEMPTS;
      const updated = await write(
        `update "AutomationQueue" set status = $1, "lastError" = $2, "runAt" = coalesce($3::timestamptz, "runAt"), "leaseExpiresAt" = null, "updatedAt" = now()
          where id = $4 and status = 'RUNNING' and attempts = $5`,
        [retry ? "PENDING" : "FAILED", message.slice(0, 2000), retry ? new Date(Date.now() + attempts * attempts * 60_000).toISOString() : null, job.id, attempts],
      );
      if (!updated) return false; // no longer ours
      await write(
        `insert into "AutomationExecution"
          (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
         values ($1, $2, $3, 'FAILED', $4, $5, $6, $7, $8, $9, now(), $10)`,
        [randomUUID(), job.tenantId, job.automationId, job.entityType, job.entityId, { mode: "RESUME", queueId: job.id, attempt: attempts, willRetry: retry }, { steps, mode: "RESUME" }, automationWorkflow, startedAt, message.slice(0, 2000)],
      );
      return true;
    };

    if (attempts > AUTOMATION_QUEUE_MAX_ATTEMPTS) {
      // Its claims kept running out (the process died during the run each time).
      if (await recordFailure("AUTOMATION_QUEUE_ABANDONED: the step stopped before finishing too many times", [])) failed += 1;
      continue;
    }

    const afterCommit: AfterCommitTasks = [];
    try {
      const outcome = await withTransaction({ id: "automation-worker", tenantId: job.tenantId }, async (client) => {
        const finishAs = async (status: "COMPLETED" | "CANCELLED") => {
          const rows = await execute(
            status === "COMPLETED"
              ? `update "AutomationQueue" set status = 'COMPLETED', "lastError" = null, "leaseExpiresAt" = null, "updatedAt" = now() where id = $1 and status = 'RUNNING' and attempts = $2`
              : `update "AutomationQueue" set status = $1, "leaseExpiresAt" = null, "updatedAt" = now() where id = $2 and status = 'RUNNING' and attempts = $3`,
            status === "COMPLETED" ? [job.id, attempts] : ["CANCELLED", job.id, attempts],
            client,
          );
          if (!rows) throw new Error("AUTOMATION_QUEUE_LEASE_LOST");
        };
        const user = await resolveAutomationJobUser(job, input.fallbackUser, client);
        const automation = await getAutomationForTenant(user, job.automationId);
        automationWorkflow = automation?.workflow ?? null;
        // Archived, switched off, or the tenant turned Automations off since the step was queued:
        // cancel rather than run a workflow they no longer want, or drop it silently.
        if (!automation || !automation.isActive || automation.deletedAt || !(await isFeatureEnabledForTenant(job.tenantId, "automationEnabled"))) {
          await finishAs("CANCELLED");
          return "CANCELLED" as const;
        }
        log.push(...await executeAutomationWorkflow(user, automation, job.entityType, job.entityId, (job.record ?? {}) as Record<string, unknown>, "LIVE", {
          startNodeIds: Array.isArray(job.resumeNodeIds) ? job.resumeNodeIds : [],
          resumeJobId: job.id,
          client,
          afterCommit,
        }));
        const waiting = log.some((step) => step.status === "WAITING");
        await execute(
          `insert into "AutomationExecution"
            (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, null)`,
          [randomUUID(), user.tenantId, automation.id, waiting ? "WAITING" : "COMPLETED", job.entityType, job.entityId, { mode: "RESUME", queueId: job.id, attempt: attempts }, { steps: log, mode: "RESUME" }, automation.workflow, startedAt, waiting ? null : new Date().toISOString()],
          client,
        );
        await finishAs("COMPLETED");
        return "COMPLETED" as const;
      });
      if (outcome === "COMPLETED") {
        await runAfterCommit(afterCommit);
        processed += 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Automation resume failed";
      // Someone else owns the row now (a journey cancelled it, or the claim was taken over).
      if (message === "AUTOMATION_QUEUE_LEASE_LOST") continue;
      const steps = (error as { automationLog?: unknown[] })?.automationLog ?? log;
      if (await recordFailure(message, steps)) failed += 1;
    }
  }
  return { processed, failed };
}
```

3. `/usr/bin/grep -n "withAdvisoryLock" src/lib/repositories/automations-postgres.ts` must print nothing.

- [ ] **Step 4: run, expected pass**

```
npm run db:migrate:local                       # applies 0154
npx vitest run tests/automations-postgres.test.ts
```
→ migration applied; all tests pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
psql "$DATABASE_URL" -c '\d "AutomationQueue"'   # shows "leaseExpiresAt" | timestamp with time zone, and the two partial indexes
```

Real-database proof of the double-claim and poison-job cases is in A3-14's smoke test.

What workspaces notice: a delayed step runs once even when two ticks overlap; a step that keeps failing stops after three tries, shows as FAILED in run history with the reason, and no longer repeats its earlier emails/webhooks every minute.

---
### Task A3-10a: Webhook step "wait for the response": safe call, 10 s, no redirects, made with no transaction open; a failure stops the run but keeps earlier steps  (fixes: SEC-6, BE-5)

> **Amended after owner decisions 15 + 17:** replaces the original A3-10. Each webhook step gets a setting `deliveryMode`. This task builds `"wait"`, which is the default and what every existing step gets, so today's meaning is kept. A3-10b builds `"background"`, and A3-10c adds the builder setting and the save-time checks.
>
> On a failure (network error, timeout, refused address, any non-2xx answer, a 3xx included), the run **stops at that step** and is marked FAILED there. **The changes made by earlier steps of the same run are kept (committed), not rolled back.**
>
> Ship A3-10a, A3-10b and A3-10c together, after A3-12 and after A6-2a.

**Why:** The webhook step is a bare `fetch` inside the run's database transaction:
- it can reach internal services (`http://ml-service:8000`, `http://voice-bot:8765`, the cloud metadata address);
- it follows redirects;
- it has no timeout, so a slow endpoint holds a pooled connection and the run's row locks for minutes;
- an error answer counts as success.

The owner also decided that a failing "wait" webhook must not undo what the run already did.

**Verified against code (re-read 2026-12-03):**
- `automations-postgres.ts:866-872`: `if (type === "webhook" && nodeData.url) { await fetch(String(nodeData.url), { method, headers, body: JSON.stringify({ entityType, entityId, record: formatPhonePayload(record, …phoneFormat…, await getTenantPhoneCountry(user.tenantId, client)) }) }) }`. There is no guard, no `signal`, default `redirect: "follow"`, and the answer is ignored. The phone-format option (`step-settings-dialog.tsx:770`, `PhoneFormatSelect`) is new since the first plan and is **kept**.
- The builder offers GET and POST (`step-settings-dialog.tsx:776-781`). A GET with a body makes `fetch` throw, so GET webhook steps always failed.
- Every live run is one `withTransaction` around `executeAutomationWorkflow` plus the run-history insert:
  - `runAutomationsForEvent` `:1529-1550`;
  - `enrollRecordsInAutomation` `:1601-1622`;
  - the queue: rewritten by A3-12.
- The workflow loop (`executeAutomationWorkflow`, `:994-1115`) is a breadth-first queue of node ids with a `visited` set. A delayed step already stops a branch and resumes later from `startNodeIds` (`:1026`), so "carry on from these nodes" already exists.

**Design: how a "wait" webhook keeps earlier changes without holding a transaction during the call.** The run is cut into **segments** at each top-level "wait" webhook:
1. The loop reaches a "wait" webhook step. It records the step as `CALLING` and stops. The rest of its queue, plus the webhook's next steps, become the **resume list**.
2. `runAutomationInSegments` saves the run-history row as `RUNNING` (under an id chosen when the run started), runs the segment's `beforeCommit` hook (A3-12's queue checkpoint), and **commits**. The after-commit work (A3-7) runs.
3. The HTTP call is made with **no transaction open and no pooled connection held**, through A6-2a's `safeOutboundFetch`: SSRF guard right before the call, redirects never followed, 10 s cap, response size cap.
4. If the call **fails**, the run-history row is updated to `FAILED` at the webhook step. Everything committed in step 2 stays. The run ends.
5. If it **succeeds**, a new transaction runs the resume list (the visited-node set is carried over, so nothing runs twice). Steps 1-5 repeat if another "wait" webhook follows.

Rejected alternatives:
- Running each step in a savepoint, and committing on stop, still holds the transaction open during the call.
- An outbox for "wait" steps is exactly "background" (A3-10b), and it can't stop the run.

**One exception: a "wait" webhook inside "Run another automation".** The sub-automation runs inside the parent's step, in the parent's transaction, so the loop can't pause there. The call is made in place, still through `safeOutboundFetch` with the 10 s cap, so that transaction stays open for at most 10 s. A failure throws `AutomationRunStoppedError`. The webhook wrote nothing to the database, so the segment runner catches it **inside** the transaction and commits what the earlier steps did, then records the run as FAILED at the "Run another automation" step. Same outcome for the customer. New decision N2 asks whether that's acceptable.

**Delayed steps (A3-12 queue) use the same runner:**
- Each committed segment **checkpoints** the queue row's `resumeNodeIds`: to the webhook step while the call is pending, then to the steps after it once the call succeeded. A retry after a later database error, or after a worker crash, therefore never repeats steps that were already committed. At most it repeats the webhook call itself, and its `x-webhook-id` is the same, so the receiver can drop the repeat.
- A failed "wait" webhook marks the queue row FAILED without a retry, because the run stopped as designed.

**Files:**
- Create: `src/lib/automation-webhook-step.ts` (client-safe settings helpers; A3-10b and A3-10c extend it)
- Create: `src/lib/server/automation-webhook.ts`
- Modify: `src/lib/repositories/automations-postgres.ts`:
  - imports (`:1-9`);
  - new types, error class and helpers near the top (after `TenantUser`, `:11-18`);
  - the `webhook` branch of `executeAutomationAction` (`:866-872`), whose signature (`:310-321`) gains `run`;
  - the `run_automation` branch (`:895-924`);
  - `executeAutomationWorkflow` (options `:1001`, `visited` `:1027`, the pause branch before the action `else` at `:1105`, the action call `:1107`);
  - new `saveAutomationExecution`, `saveFailedAutomationExecution` and `runAutomationInSegments` above `runAutomationsForEvent`;
  - the per-automation `try`/`catch` of `runAutomationsForEvent` (`:1526-1550`);
  - the per-record `try`/`catch` of `enrollRecordsInAutomation` (`:1598-1622`);
  - `processDueAutomationJobsInternal` (the A3-12 version, replaced whole).
- Test: `tests/automation-webhook.test.ts` (new), `tests/automations-postgres.test.ts` (extend)

**Interfaces:**
- `src/lib/automation-webhook-step.ts` produces:
  - `AUTOMATION_WEBHOOK_DELIVERY_MODES` and `type AutomationWebhookDeliveryMode = "wait" | "background"`;
  - `AUTOMATION_WEBHOOK_METHODS` and `type AutomationWebhookMethod`;
  - `webhookDeliveryMode(data)`: `"background"` only when set so, else `"wait"`;
  - `webhookMethod(data)`: GET/POST/PUT/PATCH, else POST.
- `src/lib/server/automation-webhook.ts` produces:
  - `AUTOMATION_WEBHOOK_TIMEOUT_MS = 10_000`;
  - `type AutomationWebhookRequest = { url; method; body: string | null; deliveryId: string }`;
  - `type AutomationWebhookAttempt = { ok; status: number | null; code: string | null; at: string; durationMs: number }`;
  - `automationWebhookRequest(nodeData, payload, deliveryId)`;
  - `callAutomationWebhook(request, timeoutMs?)`, which never throws. Its `code` is one of `AUTOMATION_WEBHOOK_UNSAFE_URL`, `AUTOMATION_WEBHOOK_TIMEOUT`, `AUTOMATION_WEBHOOK_FAILED` or `AUTOMATION_WEBHOOK_HTTP_<status>`; all four are already described by A3-6's `describeAutomationRunError`.
  - Headers: `x-webhook-id` (an idempotency key), `x-webhook-event: AUTOMATION_WEBHOOK`, and `content-type: application/json` when there is a body. Body: `{ entityType, entityId, record }`, with phones formatted as the step says. GET has no body.
- `automations-postgres.ts` produces:
  - `export class AutomationRunStoppedError extends Error`;
  - `export type AutomationRunRef = { executionId: string | null; idempotencyBase: string }`;
  - `export type PendingWebhookCall`;
  - `export type AutomationRunHooks`;
  - `export type AutomationRunOutcome = { status: "COMPLETED" | "WAITING" | "FAILED" | "LEASE_LOST"; error: string | null; log; rolledBack: boolean }`;
  - `export async function runAutomationInSegments(input)`.
- `executeAutomationWorkflow` options gain `segment?: { pause: PendingWebhookCall | null }`, `visitedNodeIds?: Set<string>` and `run?: AutomationRunRef`. `executeAutomationAction` gains a last parameter `run?: AutomationRunRef & { nodeId?: string }`.
- Run history: one row per run under the id chosen at the start. A run paused at a "wait" webhook shows `RUNNING` until it ends. Both writers are `insert … on conflict (id) do update`, and keep today's value layout: the success writer has `executionLog` at index 7, and the FAILED writer has a literal `'FAILED'` and `executionLog` at index 6, so the A3-6…A3-12 tests still find them.
- `x-webhook-id` for a "wait" call is `<run id>:<step id>`, and `queue:<queue id>:<step id>` for a resumed delayed step, so it stays the same when the step is retried.
- Removed: the old A3-10's `AUTOMATION_WEBHOOK_TIMEOUT_MS` export from `automations-postgres.ts` (it now lives in `automation-webhook.ts`).
- A6-2c's allow-list: `automations-postgres.ts` no longer contains a bare `fetch(`, so its entry is removed (count 0). See Risks.

- [ ] **Step 1: failing tests**

Create `tests/automation-webhook.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// SEC-6 / BE-5 and owner decisions 15 + 17: the one way an automation webhook step calls its URL.
const safeFetch = vi.hoisted(() => ({ safeOutboundFetch: vi.fn() }));
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()),
  safeOutboundFetch: safeFetch.safeOutboundFetch,
}));

import { webhookDeliveryMode, webhookMethod } from "@/lib/automation-webhook-step";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError } from "@/lib/server/safe-fetch";
import { AUTOMATION_WEBHOOK_TIMEOUT_MS, automationWebhookRequest, callAutomationWebhook } from "@/lib/server/automation-webhook";

const answer = (status: number) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(), text: "", truncated: false });
const payload = { entityType: "LEAD", entityId: "lead-1", record: { email: "a@b.in" } };

describe("automation webhook call", () => {
  beforeEach(() => safeFetch.safeOutboundFetch.mockReset());

  it("POSTs the record as JSON through safeOutboundFetch, capped at 10 s, with an idempotency header", async () => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(200));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: " https://hooks.example.com/in ", method: "post" }, payload, "run-1:w"));
    expect(attempt).toMatchObject({ ok: true, status: 200, code: null });
    const [url, init, options] = safeFetch.safeOutboundFetch.mock.calls[0];
    expect(url).toBe("https://hooks.example.com/in");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "x-webhook-id": "run-1:w", "x-webhook-event": "AUTOMATION_WEBHOOK", "content-type": "application/json" });
    expect(JSON.parse(init.body)).toEqual(payload);
    expect(options).toMatchObject({ timeoutMs: 10_000 });
    expect(AUTOMATION_WEBHOOK_TIMEOUT_MS).toBe(10_000);
  });

  it("a GET sends no body and no content type (GET webhook steps always failed before)", async () => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(204));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: "https://hooks.example.com/ping", method: "GET" }, payload, "run-1:w"));
    expect(attempt.ok).toBe(true);
    const [, init] = safeFetch.safeOutboundFetch.mock.calls[0];
    expect(init.body).toBeUndefined();
    expect(init.headers["content-type"]).toBeUndefined();
  });

  it.each([[500], [404], [302]])("an HTTP %s answer is a failed attempt (a redirect is never followed)", async (status) => {
    safeFetch.safeOutboundFetch.mockResolvedValueOnce(answer(status));
    const attempt = await callAutomationWebhook(automationWebhookRequest({ url: "https://hooks.example.com/in" }, payload, "id"));
    expect(attempt).toMatchObject({ ok: false, status, code: `AUTOMATION_WEBHOOK_HTTP_${status}` });
  });

  it("a refused address, a timeout and a network failure each get their own code, and nothing throws", async () => {
    safeFetch.safeOutboundFetch
      .mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"))
      .mockRejectedValueOnce(new OutboundTimeoutError(10_000))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const request = automationWebhookRequest({ url: "http://169.254.169.254/latest/meta-data/" }, payload, "id");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_UNSAFE_URL");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_TIMEOUT");
    expect((await callAutomationWebhook(request)).code).toBe("AUTOMATION_WEBHOOK_FAILED");
  });

  it("a step saved before the setting existed waits for the response; unknown methods are POST", () => {
    expect(webhookDeliveryMode({})).toBe("wait");
    expect(webhookDeliveryMode({ deliveryMode: "background" })).toBe("background");
    expect(webhookDeliveryMode({ deliveryMode: "later" })).toBe("wait");
    expect(webhookMethod({})).toBe("POST");
    expect(webhookMethod({ method: "get" })).toBe("GET");
    expect(webhookMethod({ method: "DELETE" })).toBe("POST");
  });
});
```

In `tests/automations-postgres.test.ts`:
- Add `afterEach` to the `vitest` import.
- Add near the other top-level mocks:

```ts
const callAutomationWebhookMock = vi.fn(async (_request: any) => ({ ok: true, status: 200 as number | null, code: null as string | null, at: "2026-12-03T10:00:00.000Z", durationMs: 5 }));
vi.mock("@/lib/server/automation-webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/automation-webhook")>()),
  callAutomationWebhook: callAutomationWebhookMock,
}));
```

- Add to the top-level `beforeEach`: `callAutomationWebhookMock.mockReset().mockResolvedValue({ ok: true, status: 200, code: null, at: "2026-12-03T10:00:00.000Z", durationMs: 5 });`
- Append inside the top-level `describe`:

```ts
  describe("webhook step, wait for the response (SEC-6 / BE-5, owner decisions 15 + 17)", () => {
    const user = { id: "user-1", tenantId: "tenant-1" };
    const hookAutomation = (hook: Record<string, unknown> = {}) => ({
      id: "automation-1", name: "Hook", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [
          { id: "trigger", data: { type: "trigger" } },
          { id: "before", data: { type: "notify_user", title: "Before" } },
          { id: "w", data: { type: "webhook", url: "https://hooks.example.com/in", method: "POST", ...hook } },
          { id: "after", data: { type: "notify_user", title: "After" } },
        ],
        edges: [{ source: "trigger", target: "before" }, { source: "before", target: "w" }, { source: "w", target: "after" }],
      },
    });
    // Counts transactions and whether one is open when the webhook is called.
    const transactions = { open: 0, count: 0 };
    const openDuringCall: boolean[] = [];
    const answer = (ok: boolean, status: number | null, code: string | null) => ({ ok, status, code, at: "2026-12-03T10:00:00.000Z", durationMs: 5 });

    beforeEach(async () => {
      transactions.open = 0;
      transactions.count = 0;
      openDuringCall.length = 0;
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => {
        transactions.open += 1;
        transactions.count += 1;
        try {
          return await callback(undefined);
        } finally {
          transactions.open -= 1;
        }
      });
      callAutomationWebhookMock.mockImplementation(async () => {
        openDuringCall.push(transactions.open > 0);
        return answer(true, 200, null);
      });
    });
    afterEach(async () => {
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => callback(undefined));
    });

    const routeRun = (automations: any[], child?: any) => {
      queryMock.mockResolvedValueOnce(automations);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (child && text.includes('from "AutomationV2" where id = $1')) return child;
        return null;
      });
    };
    const titles = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "Notification"')).map((call) => call[1][3]);
    const runWrites = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    const failedWrite = () => runWrites().find((call) => String(call[0]).includes("'FAILED'"));
    const steps = (log: any) => log.steps.map((step: any) => [step.node, step.status]);

    it("commits the steps before the webhook, calls it with no transaction open, then runs the rest", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1", email: "a@b.in" });
      expect(result[0]).toEqual({ automationId: "automation-1", status: "COMPLETED" });
      expect(openDuringCall).toEqual([false]);
      expect(transactions.count).toBe(2);
      expect(titles()).toEqual(["Before", "After"]);
      const [request] = callAutomationWebhookMock.mock.calls[0];
      expect(request).toMatchObject({ url: "https://hooks.example.com/in", method: "POST" });
      expect(JSON.parse(request.body)).toMatchObject({ entityType: "LEAD", entityId: "lead-1", record: { email: "a@b.in" } });
      // One run, one id: saved as RUNNING before the call, then updated with how it ended.
      const writes = runWrites();
      expect(writes.map((call) => call[1][3])).toEqual(["RUNNING", "COMPLETED"]);
      expect(writes[1][1][0]).toBe(writes[0][1][0]);
      expect(String(writes[1][0])).toContain("on conflict (id) do update");
      expect(steps(writes[1][1][7])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "COMPLETED"], ["after", "COMPLETED"]]);
      expect(writes[1][1][7].steps[2].result).toBe("HTTP 200");
      expect(request.deliveryId).toBe(`${writes[0][1][0]}:w`);
    });

    it("a failing webhook stops the run at that step and keeps what the earlier steps did", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockResolvedValue(1);
      callAutomationWebhookMock.mockImplementation(async () => answer(false, 503, "AUTOMATION_WEBHOOK_HTTP_503"));
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toEqual({ automationId: "automation-1", status: "FAILED", error: "AUTOMATION_WEBHOOK_HTTP_503" });
      expect(titles()).toEqual(["Before"]);
      // The first segment's transaction returned normally (committed); the FAILED row is written on its own.
      expect(transactions.count).toBe(2);
      const failed = failedWrite()!;
      expect(failed[1][0]).toBe(runWrites()[0][1][0]);
      expect(steps(failed[1][6])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "FAILED"]]);
      expect(failed[1][6].steps[2].error).toBe("AUTOMATION_WEBHOOK_HTTP_503");
      expect(failed[1][10]).toBe("AUTOMATION_WEBHOOK_HTTP_503");
    });

    it("a database error after the webhook rolls back only that part; what ran before the call stays", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockImplementation(async (sql: string, params: any[]) => {
        if (String(sql).includes('insert into "Notification"') && params?.[3] === "After") throw Object.assign(new Error("insert failed"), { code: "23503" });
        return 1;
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "insert failed" });
      expect(runWrites()[0][1][3]).toBe("RUNNING");
      expect(steps(failedWrite()![1][6])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "COMPLETED"], ["after", "FAILED"]]);
    });

    it("inside 'Run another automation' the call is made in place (decision N2), and a failure still keeps the earlier steps", async () => {
      const child = { id: "automation-2", name: "Child", trigger: { type: "MANUAL" }, isActive: true, workflow: { nodes: [{ id: "cw", data: { type: "webhook", url: "https://hooks.example.com/child" } }], edges: [] } };
      const parent = {
        id: "automation-1", name: "Parent", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "before", data: { type: "notify_user", title: "Before" } },
            { id: "sub", data: { type: "run_automation", targetAutomationId: "automation-2" } },
            { id: "after", data: { type: "notify_user", title: "After" } },
          ],
          edges: [{ source: "trigger", target: "before" }, { source: "before", target: "sub" }, { source: "sub", target: "after" }],
        },
      };
      routeRun([parent], child);
      executeMock.mockResolvedValue(1);
      callAutomationWebhookMock.mockImplementation(async () => {
        openDuringCall.push(transactions.open > 0);
        return answer(false, null, "AUTOMATION_WEBHOOK_TIMEOUT");
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_WEBHOOK_TIMEOUT" });
      expect(openDuringCall).toEqual([true]);
      expect(titles()).toEqual(["Before"]);
      // Not rolled back: the FAILED row was written inside the same (single) transaction.
      expect(transactions.count).toBe(1);
      expect(failedWrite()![1][6].steps.at(-1)).toMatchObject({ node: "sub", status: "FAILED", error: "AUTOMATION_WEBHOOK_TIMEOUT" });
    });
  });
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automation-webhook.test.ts tests/automations-postgres.test.ts`
- The new file fails with `Failed to resolve import "@/lib/automation-webhook-step"`.
- In the automations file:
  - the first test sees `fetch` called inside the single transaction (`openDuringCall` stays empty, because the mock isn't used, and `transactions.count` is 1);
  - the failure test gets COMPLETED (an error answer counts as success);
  - the database-error test finds no `RUNNING` write;
  - the sub-automation test gets COMPLETED.

- [ ] **Step 3: implementation**

Create `src/lib/automation-webhook-step.ts`:

```ts
// Settings of an automation webhook step (owner decisions 15 + 17). Client-safe: the builder and
// the server read the same rules. A3-10b and A3-10c add to this file.
export const AUTOMATION_WEBHOOK_DELIVERY_MODES = ["wait", "background"] as const;
export type AutomationWebhookDeliveryMode = (typeof AUTOMATION_WEBHOOK_DELIVERY_MODES)[number];
export const AUTOMATION_WEBHOOK_METHODS = ["GET", "POST", "PUT", "PATCH"] as const;
export type AutomationWebhookMethod = (typeof AUTOMATION_WEBHOOK_METHODS)[number];

// "wait": the run waits for the answer and stops if the call fails (the earlier steps' changes
// are kept). "background": the run carries on; the webhook outbox sends it and retries.
// A step saved before this setting existed waits, as every webhook step did.
export function webhookDeliveryMode(data: Record<string, unknown>): AutomationWebhookDeliveryMode {
  return data.deliveryMode === "background" ? "background" : "wait";
}

export function webhookMethod(data: Record<string, unknown>): AutomationWebhookMethod {
  const method = String(data.method ?? "POST").toUpperCase();
  return (AUTOMATION_WEBHOOK_METHODS as readonly string[]).includes(method) ? (method as AutomationWebhookMethod) : "POST";
}
```

Create `src/lib/server/automation-webhook.ts`:

```ts
import { webhookMethod, type AutomationWebhookMethod } from "@/lib/automation-webhook-step";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";

// SEC-6 / BE-5 and owner decisions 15 + 17: the one way an automation webhook step calls its URL,
// in both delivery modes.
//  - safeOutboundFetch (A6-2a): SSRF guard right before the call, redirects never followed (a 3xx
//    is a failed attempt), one timeout, capped response (the answer's body is never stored).
//  - 10 s per call. A "wait" call holds up its run, but never a database transaction (the run
//    commits before the call; see runAutomationInSegments). A "background" attempt holds up the
//    outbox worker.
//  - Anything but a 2xx answer is a failed attempt. Never throws: the result says what happened.
//  - x-webhook-id lets the receiver drop a repeat. It stays the same when the same step is retried:
//    run/queue id + step id for "wait", the delivery id for "background".
export const AUTOMATION_WEBHOOK_TIMEOUT_MS = 10_000;

export type AutomationWebhookRequest = { url: string; method: AutomationWebhookMethod; body: string | null; deliveryId: string };
export type AutomationWebhookAttempt = { ok: boolean; status: number | null; code: string | null; at: string; durationMs: number };

export function automationWebhookRequest(nodeData: Record<string, unknown>, payload: Record<string, unknown>, deliveryId: string): AutomationWebhookRequest {
  const method = webhookMethod(nodeData);
  return { url: String(nodeData.url ?? "").trim(), method, body: method === "GET" ? null : JSON.stringify(payload), deliveryId };
}

export async function callAutomationWebhook(request: AutomationWebhookRequest, timeoutMs = AUTOMATION_WEBHOOK_TIMEOUT_MS): Promise<AutomationWebhookAttempt> {
  const started = Date.now();
  const finish = (ok: boolean, status: number | null, code: string | null): AutomationWebhookAttempt => ({
    ok, status, code, at: new Date(started).toISOString(), durationMs: Date.now() - started,
  });
  const headers: Record<string, string> = { "x-webhook-id": request.deliveryId, "x-webhook-event": "AUTOMATION_WEBHOOK" };
  if (request.body !== null) headers["content-type"] = "application/json";
  try {
    const response = await safeOutboundFetch(
      request.url,
      { method: request.method, headers, body: request.body ?? undefined },
      { timeoutMs, maxResponseBytes: 4096 },
    );
    if (response.status >= 200 && response.status < 300) return finish(true, response.status, null);
    return finish(false, response.status, `AUTOMATION_WEBHOOK_HTTP_${response.status}`);
  } catch (error) {
    if (error instanceof UnsafeDestinationError) return finish(false, null, "AUTOMATION_WEBHOOK_UNSAFE_URL");
    if (error instanceof OutboundTimeoutError) return finish(false, null, "AUTOMATION_WEBHOOK_TIMEOUT");
    return finish(false, null, "AUTOMATION_WEBHOOK_FAILED");
  }
}
```

In `src/lib/repositories/automations-postgres.ts`:

1. Imports. Add:

```ts
import { webhookDeliveryMode } from "@/lib/automation-webhook-step";
import { automationWebhookRequest, callAutomationWebhook } from "@/lib/server/automation-webhook";
```

(`automation-webhook.ts` imports only the client-safe settings file, the guard and `safe-fetch.ts`, so there is no cycle.)

2. After the `TenantUser` type (and A3-7's `AfterCommitTasks` / `runAfterCommit`), add:

```ts
// Owner decisions 15 + 17 (2026-12-03). A "wait for the response" webhook step the workflow loop
// reached: the loop stops there, runAutomationInSegments commits what ran so far, makes the call
// with no transaction open, and carries on from resumeNodeIds in a new transaction if it succeeded.
export type PendingWebhookCall = { nodeId: string; nodeData: Record<string, unknown>; resumeNodeIds: string[] };

// The run a step belongs to: background deliveries (A3-10b) point back at executionId so run
// history can show them; a "wait" call's x-webhook-id is `${idempotencyBase}:${stepId}`.
export type AutomationRunRef = { executionId: string | null; idempotencyBase: string };

// A step that stops the run without having written anything (a failed "wait" webhook inside "Run
// another automation"). The segment runner catches it inside the transaction and commits the
// earlier steps' changes instead of rolling them back.
export class AutomationRunStoppedError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "AutomationRunStoppedError";
  }
}

// The body a webhook step sends: the triggering record, phones formatted as the step says.
async function automationWebhookPayload(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, client?: Queryable) {
  const format = isPhoneFormat(nodeData.phoneFormat) ? nodeData.phoneFormat : "DASHED";
  return { entityType, entityId, record: formatPhonePayload(record, format, await getTenantPhoneCountry(user.tenantId, client)) };
}
```

3. `executeAutomationAction`: add a last parameter `run?: AutomationRunRef & { nodeId?: string }`. Replace the `webhook` branch (`if (type === "webhook" && nodeData.url) { await fetch(…) }`) with:

```ts
  // SEC-6 / BE-5, owner decisions 15 + 17. A top-level "wait for the response" webhook never gets
  // here: executeAutomationWorkflow pauses before it and runAutomationInSegments makes the call
  // with no transaction open. It does get here inside "Run another automation" (the sub-automation
  // runs within the parent's step, so it can't pause): the call is made in place -- still
  // safeOutboundFetch, still at most 10 s -- and a failure stops the run without rolling back the
  // earlier steps (AutomationRunStoppedError). A3-10b adds "send in the background" above this.
  if (type === "webhook") {
    if (!String(nodeData.url ?? "").trim()) return;
    const payload = await automationWebhookPayload(user, entityType, entityId, record, nodeData, client);
    const attempt = await callAutomationWebhook(automationWebhookRequest(nodeData, payload, `${run?.idempotencyBase ?? randomUUID()}:${run?.nodeId ?? "webhook"}`));
    if (!attempt.ok) throw new AutomationRunStoppedError(attempt.code ?? "AUTOMATION_WEBHOOK_FAILED");
    return `HTTP ${attempt.status}`;
  }
```

4. `run_automation` branch: pass the run on, so a nested call's `x-webhook-id` names the sub-automation. Replace its `executeAutomationWorkflow(...)` call (A3-7 version) with:

```ts
    const log = await executeAutomationWorkflow(user, targetAutomation, entityType, entityId, record, "LIVE", {
      client,
      visitedAutomationIds: nextVisited,
      afterCommit,
      run: { executionId: run?.executionId ?? null, idempotencyBase: `${run?.idempotencyBase ?? randomUUID()}:${targetId}` },
    });
```

(No `segment` is passed, so a "wait" webhook in the sub-automation is called in place, as described above.)

5. `executeAutomationWorkflow`:
   - Add `segment?: { pause: PendingWebhookCall | null }; visitedNodeIds?: Set<string>; run?: AutomationRunRef` to the `options` type.
   - Right after `const visitedAutomationIds = …` add `const run: AutomationRunRef = options.run ?? { executionId: null, idempotencyBase: randomUUID() };`.
   - Replace `const visited = new Set<string>();` with:

```ts
  // Carried across the segments of one run (owner decisions 15 + 17), so a step that ran before a
  // "wait" webhook doesn't run again after it.
  const visited = options.visitedNodeIds ?? new Set<string>();
```

   - Insert this branch directly before the final `} else {` (the action branch):

```ts
    } else if (nodeType === "webhook" && mode === "LIVE" && options.segment && webhookDeliveryMode(nodeData) === "wait" && String(nodeData.url ?? "").trim()) {
      // Owner decisions 15 + 17: stop here. The run commits what it did so far, then the call is
      // made with no transaction open; the remaining queue and this step's next steps continue
      // afterwards if the call succeeds.
      stepLog.status = "CALLING";
      log.push(stepLog);
      const nextNodeIds = automationNextEdges(edges, node.id, record, nodeData).map((edge) => edge.target);
      options.segment.pause = { nodeId: node.id, nodeData, resumeNodeIds: [...new Set([...queue, ...nextNodeIds])] };
      return log;
```

   - In the action call (A3-7 version) pass the run as the last argument: `…, automation.id ?? null, options.afterCommit, { ...run, nodeId: node.id });`

6. Above `runAutomationsForEvent`, add the run-history writers and the runner:

```ts
type AutomationExecutionRow = {
  id: string; tenantId: string | null; automationId: string; entityType: string; entityId: string;
  context: Record<string, unknown>; log: Record<string, unknown>; workflow: unknown; startedAt: string;
};

// One run-history row per run, under the id chosen when the run started: a run that pauses at a
// "wait" webhook is saved as RUNNING, then updated with how it ended (A3-13's queued runs start
// as QUEUED rows under the same id). Values keep the layout the tests and older code expect:
// executionLog at index 7 here, at index 6 in the FAILED writer.
async function saveAutomationExecution(
  row: AutomationExecutionRow & { status: "RUNNING" | "WAITING" | "COMPLETED" | "QUEUED" | "CANCELLED" | "SKIPPED"; error?: string | null },
  client?: Queryable,
) {
  const finished = row.status === "COMPLETED" || row.status === "CANCELLED" || row.status === "SKIPPED";
  await execute(
    `insert into "AutomationExecution"
      (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (id) do update set
       status = excluded.status,
       context = coalesce("AutomationExecution".context, '{}'::jsonb) || coalesce(excluded.context, '{}'::jsonb),
       "executionLog" = excluded."executionLog",
       "workflowSnapshot" = coalesce(excluded."workflowSnapshot", "AutomationExecution"."workflowSnapshot"),
       "startedAt" = excluded."startedAt",
       "completedAt" = excluded."completedAt",
       error = excluded.error`,
    [row.id, row.tenantId, row.automationId, row.status, row.entityType, row.entityId, row.context, row.log, row.workflow, row.startedAt, finished ? new Date().toISOString() : null, row.error ?? null],
    client,
  );
}

async function saveFailedAutomationExecution(row: AutomationExecutionRow & { error: string }, client?: Queryable) {
  await execute(
    `insert into "AutomationExecution"
      (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
     values ($1, $2, $3, 'FAILED', $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (id) do update set
       status = 'FAILED',
       context = coalesce("AutomationExecution".context, '{}'::jsonb) || coalesce(excluded.context, '{}'::jsonb),
       "executionLog" = excluded."executionLog",
       "workflowSnapshot" = coalesce(excluded."workflowSnapshot", "AutomationExecution"."workflowSnapshot"),
       "completedAt" = excluded."completedAt",
       error = excluded.error`,
    [row.id, row.tenantId, row.automationId, row.entityType, row.entityId, row.context, row.log, row.workflow, row.startedAt, new Date().toISOString(), row.error.slice(0, 2000)],
    client,
  );
}

type AutomationRunStatus = "RUNNING" | "WAITING" | "COMPLETED" | "FAILED";

// For a resumed delayed step (A3-12): `beforeCommit` runs inside each segment's transaction (the
// queue row's fence and checkpoint; it throws AUTOMATION_QUEUE_LEASE_LOST to roll the segment
// back); `afterCall` runs after a successful "wait" call (checkpoint past the webhook; false = the
// claim was lost); `afterStop` runs after a failed "wait" call (no retry: the run stopped as designed).
export type AutomationRunHooks = {
  beforeCommit?: (client: Queryable | undefined, state: { status: AutomationRunStatus; checkpoint: string[] | null; error: string | null }) => Promise<void>;
  afterCall?: (resumeNodeIds: string[]) => Promise<boolean>;
  afterStop?: (error: string) => Promise<void>;
};

export type AutomationRunOutcome = {
  status: "COMPLETED" | "WAITING" | "FAILED" | "LEASE_LOST";
  error: string | null;
  log: Array<Record<string, unknown>>;
  // FAILED only: true when the failing segment was rolled back (a database error or a failing
  // step); false when the run stopped at a "wait" webhook and kept everything before it.
  rolledBack: boolean;
};

// Runs one automation for one record (owner decisions 15 + 17). The run is cut into segments at
// each top-level "wait for the response" webhook: a segment runs in its own transaction and
// commits; the call is made with no transaction open; the next segment carries on after it. A
// failed call ends the run as FAILED at that step and keeps every committed segment. A segment
// that fails (database error, failing step) rolls back only itself. Writes the run-history row
// in every case.
export async function runAutomationInSegments(input: {
  user: TenantUser;
  automation: any;
  entityType: string;
  entityId: string;
  record: Record<string, unknown>;
  executionId: string;
  context: Record<string, unknown>;
  logExtra?: Record<string, unknown>;
  startNodeIds?: string[];
  resumeJobId?: string;
  idempotencyBase?: string;
  hooks?: AutomationRunHooks;
}): Promise<AutomationRunOutcome> {
  const { user, automation, hooks } = input;
  const run: AutomationRunRef = { executionId: input.executionId, idempotencyBase: input.idempotencyBase ?? input.executionId };
  const base: AutomationExecutionRow = {
    id: input.executionId, tenantId: user.tenantId, automationId: automation.id, entityType: input.entityType, entityId: input.entityId,
    context: input.context, log: {}, workflow: automation.workflow ?? null, startedAt: new Date().toISOString(),
  };
  const logOf = (steps: Array<Record<string, unknown>>) => ({ steps, ...(input.logExtra ?? {}) });
  const log: Array<Record<string, unknown>> = [];
  const visitedNodeIds = new Set<string>();
  let startNodeIds = input.startNodeIds;
  let resumed = false;

  for (;;) {
    const segment: { pause: PendingWebhookCall | null } = { pause: null };
    const afterCommit: AfterCommitTasks = [];
    // Assigned inside the transaction callback (an object, so TypeScript doesn't narrow it away).
    const state: { steps: Array<Record<string, unknown>>; stopped: string | null } = { steps: [], stopped: null };
    try {
      await withTransaction(user, async (client) => {
        // After a webhook with no next steps there is nothing left to run: just finish the run.
        if (!(resumed && !startNodeIds?.length)) {
          try {
            state.steps = await executeAutomationWorkflow(user, automation, input.entityType, input.entityId, input.record, "LIVE", {
              startNodeIds, resumeJobId: input.resumeJobId, client, afterCommit, segment, visitedNodeIds, run,
            });
          } catch (error) {
            if (!(error instanceof AutomationRunStoppedError)) throw error;
            // Nothing was written by the stopping step: commit what the earlier steps did.
            state.steps = (error as { automationLog?: Array<Record<string, unknown>> }).automationLog ?? [];
            state.stopped = error.message;
          }
        }
        const steps = [...log, ...state.steps];
        const status: AutomationRunStatus = state.stopped ? "FAILED" : segment.pause ? "RUNNING" : steps.some((step) => step.status === "WAITING") ? "WAITING" : "COMPLETED";
        await hooks?.beforeCommit?.(client, { status, checkpoint: segment.pause ? [segment.pause.nodeId] : null, error: state.stopped });
        if (state.stopped) await saveFailedAutomationExecution({ ...base, log: logOf(steps), error: state.stopped }, client);
        else await saveAutomationExecution({ ...base, status, log: logOf(steps) }, client);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Automation failed";
      if (message === "AUTOMATION_QUEUE_LEASE_LOST") return { status: "LEASE_LOST", error: message, log, rolledBack: true };
      // This segment rolled back; the segments before it stay committed.
      const steps = [...log, ...((error as { automationLog?: Array<Record<string, unknown>> } | null)?.automationLog ?? state.steps)];
      await withTransaction(user, (client) => saveFailedAutomationExecution({ ...base, log: logOf(steps), error: message }, client));
      return { status: "FAILED", error: message, log: steps, rolledBack: true };
    }
    log.push(...state.steps);
    await runAfterCommit(afterCommit);
    if (state.stopped) return { status: "FAILED", error: state.stopped, log, rolledBack: false };
    const pause = segment.pause;
    if (!pause) return { status: log.some((step) => step.status === "WAITING") ? "WAITING" : "COMPLETED", error: null, log, rolledBack: false };

    // The call: no transaction open, no pooled connection held, at most 10 s.
    const payload = await automationWebhookPayload(user, input.entityType, input.entityId, input.record, pause.nodeData);
    const attempt = await callAutomationWebhook(automationWebhookRequest(pause.nodeData, payload, `${run.idempotencyBase}:${pause.nodeId}`));
    const callStep = log[log.length - 1]; // the CALLING step the loop stopped at
    if (attempt.ok) {
      callStep.status = "COMPLETED";
      callStep.result = `HTTP ${attempt.status}`;
    } else {
      const code = attempt.code ?? "AUTOMATION_WEBHOOK_FAILED";
      callStep.status = "FAILED";
      callStep.error = code;
      await withTransaction(user, (client) => saveFailedAutomationExecution({ ...base, log: logOf(log), error: code }, client));
      await hooks?.afterStop?.(code);
      return { status: "FAILED", error: code, log, rolledBack: false };
    }
    if (hooks?.afterCall && !(await hooks.afterCall(pause.resumeNodeIds))) {
      return { status: "LEASE_LOST", error: "AUTOMATION_QUEUE_LEASE_LOST", log, rolledBack: false };
    }
    startNodeIds = pause.resumeNodeIds;
    resumed = true;
  }
}
```

7. `runAutomationsForEvent`: replace everything from `const startedAt = new Date().toISOString();` to the end of its `catch` block (inside the `for` loop) with:

```ts
    const outcome = await runAutomationInSegments({ user, automation, entityType, entityId, record, executionId: randomUUID(), context: { eventType } });
    results.push(outcome.status === "FAILED"
      ? { automationId: automation.id, status: "FAILED", error: outcome.error }
      : { automationId: automation.id, status: outcome.status });
```

(This takes over A3-7's `afterCommit` / `runAfterCommit` lines there: the runner runs the after-commit work after each committed segment.)

8. `enrollRecordsInAutomation`: replace everything from `const startedAt = new Date().toISOString();` to the end of its `catch` block (inside the `for` loop) with:

```ts
    const outcome = await runAutomationInSegments({ user, automation, entityType, entityId: id, record, executionId: randomUUID(), context: { manualEnrollment: true, jobId } });
    if (outcome.status === "FAILED") errors.push({ recordId: id, message: outcome.error ?? "Automation failed" });
    else succeeded += 1;
```

9. Replace `processDueAutomationJobsInternal` (the A3-12 version; keep A3-12's constants and the WP07 comment above it) with:

```ts
async function processDueAutomationJobsInternal(input: { tenantId?: string; fallbackUser?: TenantUser; limit: number }) {
  const scoped = Boolean(input.tenantId);
  const readMany = scoped ? query : queryAsSystem;
  const readOne = scoped ? queryOne : queryOneAsSystem;
  const write = scoped ? execute : executeAsSystem;
  const values: unknown[] = [new Date().toISOString(), input.limit];
  const tenantClause = scoped ? ' and "tenantId" = $3' : "";
  if (scoped) values.push(input.tenantId);
  // Due: waiting steps whose time has come, and claims whose lease ran out.
  const due = await readMany<{ id: string }>(
    `select id from "AutomationQueue"
      where ((status = 'PENDING' and "runAt" <= $1) or (status = 'RUNNING' and "leaseExpiresAt" <= $1))${tenantClause}
      order by "runAt" asc
      limit $2`,
    values,
  );
  let processed = 0;
  let failed = 0;
  for (const { id } of due) {
    // Atomic claim: of two callers that read the same row, only one update matches.
    const job = await readOne<any>(
      `update "AutomationQueue"
          set status = 'RUNNING', attempts = attempts + 1, "leaseExpiresAt" = $2, "updatedAt" = now()
        where id = $1
          and ((status = 'PENDING' and "runAt" <= now()) or (status = 'RUNNING' and "leaseExpiresAt" <= now()))
        returning id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", attempts`,
      [id, new Date(Date.now() + AUTOMATION_QUEUE_LEASE_MS).toISOString()],
    );
    if (!job) continue;
    const attempts = Number(job.attempts);
    const retry = attempts < AUTOMATION_QUEUE_MAX_ATTEMPTS;
    // Every queue write below is fenced: it only applies while this worker still holds the claim
    // (attempts is the fencing token).
    const FENCE = 'where id = $1 and status = \'RUNNING\' and attempts = $2';

    // The queue row's outcome after a failed run, in its own statement: the run's transaction is
    // gone. The run-history row was already written by runAutomationInSegments.
    const recordQueueFailure = async (message: string) => (await write(
      `update "AutomationQueue" set status = $1, "lastError" = $2, "runAt" = coalesce($3::timestamptz, "runAt"), "leaseExpiresAt" = null, "updatedAt" = now()
        where id = $4 and status = 'RUNNING' and attempts = $5`,
      [retry ? "PENDING" : "FAILED", message.slice(0, 2000), retry ? new Date(Date.now() + attempts * attempts * 60_000).toISOString() : null, job.id, attempts],
    )) > 0;

    if (attempts > AUTOMATION_QUEUE_MAX_ATTEMPTS) {
      // Its claims kept running out (the process died during the run each time).
      const message = "AUTOMATION_QUEUE_ABANDONED: the step stopped before finishing too many times";
      if (await recordQueueFailure(message)) {
        await saveFailedAutomationExecution({
          id: randomUUID(), tenantId: job.tenantId, automationId: job.automationId, entityType: job.entityType, entityId: job.entityId,
          context: { mode: "RESUME", queueId: job.id, attempt: attempts, willRetry: false }, log: { steps: [], mode: "RESUME" }, workflow: null,
          startedAt: new Date().toISOString(), error: message,
        });
        failed += 1;
      }
      continue;
    }

    const user = await resolveAutomationJobUser(job, input.fallbackUser);
    const automation = await getAutomationForTenant(user, job.automationId);
    // Archived, switched off, or the tenant turned Automations off since the step was queued:
    // cancel rather than run a workflow they no longer want, or drop it silently.
    if (!automation || !automation.isActive || automation.deletedAt || !(await isFeatureEnabledForTenant(job.tenantId, "automationEnabled"))) {
      await write(`update "AutomationQueue" set status = $1, "leaseExpiresAt" = null, "updatedAt" = now() where id = $2 and status = 'RUNNING' and attempts = $3`, ["CANCELLED", job.id, attempts]);
      continue;
    }

    const outcome = await runAutomationInSegments({
      user, automation, entityType: job.entityType, entityId: job.entityId, record: (job.record ?? {}) as Record<string, unknown>,
      executionId: randomUUID(),
      context: { mode: "RESUME", queueId: job.id, attempt: attempts, willRetry: retry },
      logExtra: { mode: "RESUME" },
      startNodeIds: Array.isArray(job.resumeNodeIds) ? job.resumeNodeIds : [],
      resumeJobId: job.id,
      idempotencyBase: `queue:${job.id}`,
      hooks: {
        beforeCommit: async (client, state) => {
          const rows = state.status === "RUNNING"
            // Paused at a "wait" webhook: if this worker dies during the call, the retry starts at the webhook.
            ? await execute(`update "AutomationQueue" set "resumeNodeIds" = $3, "updatedAt" = now() ${FENCE}`, [job.id, attempts, jsonbParam(state.checkpoint)], client)
            : state.status === "FAILED"
              ? await execute(`update "AutomationQueue" set status = 'FAILED', "lastError" = $3, "leaseExpiresAt" = null, "updatedAt" = now() ${FENCE}`, [job.id, attempts, String(state.error).slice(0, 2000)], client)
              : await execute(`update "AutomationQueue" set status = 'COMPLETED', "lastError" = null, "leaseExpiresAt" = null, "updatedAt" = now() where id = $1 and status = 'RUNNING' and attempts = $2`, [job.id, attempts], client);
          // Someone else owns the row now (a journey cancelled it, or the claim was taken over).
          if (!rows) throw new Error("AUTOMATION_QUEUE_LEASE_LOST");
        },
        // Past the webhook: a later retry starts after it, never repeating committed steps.
        afterCall: async (resumeNodeIds) => (await write(
          `update "AutomationQueue" set "resumeNodeIds" = $3, "leaseExpiresAt" = $4, "updatedAt" = now() ${FENCE}`,
          [job.id, attempts, jsonbParam(resumeNodeIds), new Date(Date.now() + AUTOMATION_QUEUE_LEASE_MS).toISOString()],
        )) > 0,
        // A failed "wait" webhook ends the run as designed: no retry.
        afterStop: async (error) => {
          await write(`update "AutomationQueue" set status = 'FAILED', "lastError" = $3, "leaseExpiresAt" = null, "updatedAt" = now() ${FENCE}`, [job.id, attempts, error.slice(0, 2000)]);
        },
      },
    });
    if (outcome.status === "LEASE_LOST") continue;
    if (outcome.status === "FAILED") {
      // A rolled-back failure is retried with back-off (A3-12); a stop at a webhook is not.
      if (!outcome.rolledBack || (await recordQueueFailure(outcome.error ?? "Automation resume failed"))) failed += 1;
      continue;
    }
    processed += 1;
  }
  return { processed, failed };
}
```

The COMPLETED write keeps A3-12's exact text (`set status = 'COMPLETED'` … `where id = $1 and status = 'RUNNING' and attempts = $2`, values `[id, attempts]`), so A3-12's tests still match it.

10. Remove the old `export const AUTOMATION_WEBHOOK_TIMEOUT_MS` from `automations-postgres.ts` if an earlier draft of A3-10 added it, and check that `/usr/bin/grep -n "await fetch(" src/lib/repositories/automations-postgres.ts` prints nothing.

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automation-webhook.test.ts tests/automations-postgres.test.ts tests/safe-fetch.test.ts` → all pass. That includes the A3-6…A3-12 tests: their run-history assertions read the same value positions, and A3-12's queue tests see the same fenced statements.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
npx tsx scripts/automation-drafts-smoke.ts
npx tsx scripts/voice-bot-triggers-smoke.ts     # calls executeAutomationWorkflow directly; unchanged behaviour
```

A3-14 (amended) proves it against Postgres: an internal address is refused without a call, the run is FAILED at the webhook step, and the lead keeps the change made by the step before it.

What workspaces notice:
- A webhook step pointed at an internal or private address now fails ("The webhook address isn't allowed…").
- An endpoint that answers 4xx/5xx/3xx, or takes longer than 10 s, now **stops the run at that step**. The run history says why, and **what the earlier steps did is kept**. Later steps don't run.
- GET webhook steps start working.
- While a run waits for a webhook its history shows **Running**.
- A3-5's report lists every webhook step and flags unsafe addresses before deploy.

---
### Task A3-10b: Webhook step "send in the background": queued in the webhook outbox, retried 5 times over about an hour, final failure in run history and to admins  (fixes: BE-5)

> **Amended after owner decisions 15 + 17 (new task):** a webhook step with `deliveryMode: "background"`:
> - writes a delivery row **inside the run's transaction**, and the run carries on;
> - is delivered **after commit** by the existing outbox worker (`webhooks.processOutbox`), with retries and back-off: 5 attempts at +0, +1, +5, +20 and +60 minutes;
> - keeps a result for each attempt;
> - on final failure, shows the failure in the run's history and notifies every workspace admin in the app;
> - carries the delivery id in `x-webhook-id`.
>
> A failed run rolls its delivery row back with it, so nothing is sent for work that was undone.

**Why:** some endpoints are slow or flaky, and the run shouldn't wait for them or stop because of them. For example, an ERP that takes a minute to come back, or a reporting sink that doesn't affect what the automation does next. The owner chose a per-step choice, with the outbox in phase A.

**Reuse decision: extend `WebhookOutbox` rather than add a table.** Read: `src/lib/server/webhook-outbox.ts` (whole file, 295 lines), `migrations/0043_outbound_webhook_governance.sql`, `migrations/0105_outbox_lease_recovery.sql`, the table in `db-bootstrap/base-schema.sql:2195-2209`, and its other users.

What fits as it is:
- `"subscriptionId"` is already **nullable** (0043 added it without `not null`);
- the atomic claim plus lease (0105) and the 30/90-day clean-up in `housekeeping.ts:17-18`;
- the tenant RLS policy (0103) and A4-13's suspended-workspace join on the due select;
- the realtime worker job.

What needs adding:
- columns for the automation, run, step, URL, method and a per-attempt log (migration 0155);
- a second delivery path, because subscription rows need the subscription's URL, secret, rate limit and the Data Platform gate, and automation rows need none of those;
- two Data Platform health and impact counts restricted to subscription rows.

A new table would have duplicated the claim, lease, housekeeping, RLS and worker wiring for no gain.

**Verified against code:**
- `processWebhookOutbox` (`webhook-outbox.ts:212-238`) claims one row at a time with `update … returning`, then calls `deliverOne`. `deliverOne` (`:97-196`) loads the subscription, cancels when Data Platform is off, throttles per subscription, signs, and uses a fixed schedule of 1m, 5m, 30m, 2h and 12h. On final failure it notifies the workspace's **first user**, not its admins.
- `listWebhookDeliveriesForSubscription` (`:240-251`) joins the subscription, so automation rows never show there.
- `module-impact.ts:28` counts every pending row as "will be cancelled" when Data Platform is switched off. `module-health.ts:186-188` counts every row in the Data Platform failure rate. Both must count subscription rows only. `module-health.ts:181-184` (the worker-backlog count) is right for both kinds, because the same job drains them.
- Run history: `listAutomationExecutionsForTenant` (`automations-postgres.ts:1440-1450`) and `builder-sidebar.tsx:282-307`.
- Admins to notify: A1-2's `TENANT_ADMIN_ROLE_SQL` (`src/lib/tenant-admin.ts`).

**Files:**
- Create: `migrations/0155_automation_webhook_outbox.sql`
- Modify: `src/lib/automation-webhook-step.ts` (A3-10a): the attempt constants
- Modify: `src/lib/server/webhook-outbox.ts`:
  - imports (`:1-7`);
  - new `enqueueAutomationWebhookDelivery` after `enqueueWebhookEvent` (`:68-95`);
  - new `deliverAutomationWebhook` and `reportAutomationWebhookFailure` after `deliverOne` (`:97-196`);
  - the loop of `processWebhookOutbox` (`:221-237`), whose body moves into a new exported `processWebhookOutboxRow`.
- Modify: `src/lib/repositories/automations-postgres.ts`: the `webhook` branch (A3-10a version) and `listAutomationExecutionsForTenant` (`:1440-1450`)
- Modify: `src/lib/automation-run-errors.ts` (A3-6)
- Modify: `src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx` (the run card, after A3-6's error line)
- Modify: `src/lib/server/module-impact.ts:28`, `src/lib/server/module-health.ts:186-188`
- Test: `tests/webhook-outbox.test.ts` (extend), `tests/automations-postgres.test.ts` (extend), `tests/automation-run-errors.test.ts` (extend)

**Interfaces:**
- Migration 0155 adds these columns to `WebhookOutbox`:
  - `"automationId"` (FK to `AutomationV2`, on delete cascade);
  - `"automationExecutionId"`, `"automationNodeId"`, `"targetUrl"`, `"httpMethod"`;
  - `"attemptLog" jsonb not null default '[]'`.
  - A check (`not valid`, so existing rows aren't re-checked): a row has a subscription, or an automation and a URL.
- `automation-webhook-step.ts` produces `AUTOMATION_WEBHOOK_MAX_ATTEMPTS = 5` and `AUTOMATION_WEBHOOK_RETRY_MINUTES = [1, 4, 15, 40]`. These are the waits after attempts 1-4, so the attempts fall at +0, +1, +5, +20 and +60 minutes.
- `webhook-outbox.ts` produces:
  - `enqueueAutomationWebhookDelivery(input: { tenantId; automationId; executionId; nodeId; url; method; payload }, client?): Promise<string>`, which returns the delivery id;
  - `processWebhookOutboxRow(id): Promise<boolean>`, which claims and delivers one row (also used by the smoke test).
- Delivery of an automation row:
  - `x-webhook-id` = delivery id (stable across retries), `x-webhook-event: AUTOMATION_WEBHOOK`;
  - the body is the payload stored when the run queued it; no signature (automation steps have no secret);
  - no per-subscription throttle;
  - cancelled if the workspace switched **Automations** off;
  - a refused address (`AUTOMATION_WEBHOOK_UNSAFE_URL`) fails at once, because waiting won't make it allowed.
- On final failure:
  - `WebhookOutbox.status = 'FAILED'`;
  - the run's `AutomationExecution.error` is set to `AUTOMATION_WEBHOOK_DELIVERY_FAILED:<attempts>:<last code>`, if it has none. The run itself finished long ago, so its status stays;
  - one in-app notification to each workspace admin: category `INTEGRATIONS`, `data.type = "automations.webhookDeliveryFailed"`.
- The step's result in the run log is `Queued for background delivery (<delivery id>)`.
- `listAutomationExecutionsForTenant` adds `webhookDeliveries`: per run, `[{ id, nodeId, status, attempts, error, nextRetryAt, attemptLog }]`.
- `automation-run-errors.ts` produces `describeWebhookDelivery(delivery)` and describes `AUTOMATION_WEBHOOK_DELIVERY_FAILED:…`.

- [ ] **Step 1: failing tests**

In `tests/webhook-outbox.test.ts`:
- add next to the other `vi.hoisted` mocks (top of file):

```ts
const automationWebhook = vi.hoisted(() => ({ callAutomationWebhook: vi.fn() }));
vi.mock("@/lib/server/automation-webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/automation-webhook")>()),
  callAutomationWebhook: automationWebhook.callAutomationWebhook,
}));
```

- add `enqueueAutomationWebhookDelivery` to the import from `@/lib/server/webhook-outbox`;
- append inside `describe("outbound webhook governance", …)`:

```ts
  describe("automation webhook steps sent in the background (owner decisions 15 + 17)", () => {
    const attempt = (ok: boolean, status: number | null, code: string | null) => ({ ok, status, code, at: "2026-12-03T10:00:00.000Z", durationMs: 12 });
    const claimAutomationRow = (overrides: Record<string, unknown> = {}) => {
      dbMocks.query.mockResolvedValueOnce([{ id: "delivery-1" }]);
      dbMocks.queryOne.mockImplementationOnce(async () => ({
        id: "delivery-1", tenantId: TENANT_ID, subscriptionId: null, eventType: "AUTOMATION_WEBHOOK", eventVersion: 1,
        payload: { entityType: "LEAD", entityId: "lead-1", record: { id: "lead-1" } }, retryCount: 0,
        automationId: "automation-1", automationExecutionId: "run-1", automationNodeId: "w", targetUrl: "https://hooks.example.com/in", httpMethod: "POST",
        ...overrides,
      }));
    };
    const outboxUpdate = (status: string) => dbMocks.execute.mock.calls.find((call) => String(call[0]).startsWith(`update "WebhookOutbox" set status = '${status}'`));

    beforeEach(() => automationWebhook.callAutomationWebhook.mockReset());

    it("queues a delivery on the caller's transaction, pointing back at the run and the step", async () => {
      const client = { query: vi.fn() };
      const id = await enqueueAutomationWebhookDelivery(
        { tenantId: TENANT_ID, automationId: "automation-1", executionId: "run-1", nodeId: "w", url: "https://hooks.example.com/in", method: "POST", payload: { entityType: "LEAD" } },
        client as any,
      );
      const [sql, params, usedClient] = dbMocks.execute.mock.calls[0];
      expect(String(sql)).toContain('insert into "WebhookOutbox"');
      expect(String(sql)).toContain("'AUTOMATION_WEBHOOK'");
      expect(params).toEqual([id, TENANT_ID, { entityType: "LEAD" }, expect.any(String), "automation-1", "run-1", "w", "https://hooks.example.com/in", "POST"]);
      expect(usedClient).toBe(client);
    });

    it("delivers with the delivery id as x-webhook-id, logs the attempt, and never looks up a subscription", async () => {
      claimAutomationRow();
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(true, 200, null));
      expect(await processWebhookOutbox(5)).toEqual({ processed: 1 });
      expect(automationWebhook.callAutomationWebhook).toHaveBeenCalledWith({
        url: "https://hooks.example.com/in", method: "POST",
        body: JSON.stringify({ entityType: "LEAD", entityId: "lead-1", record: { id: "lead-1" } }), deliveryId: "delivery-1",
      });
      expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('from "WebhookSubscription"'))).toBe(false);
      expect(JSON.parse(outboxUpdate("DELIVERED")![1][2])).toEqual({ attempt: 1, at: "2026-12-03T10:00:00.000Z", durationMs: 12, httpStatus: 200, result: "DELIVERED" });
    });

    it("retries with back-off: after try 1 in 1 minute, after try 4 in 40 minutes", async () => {
      for (const [retryCount, minutes] of [[0, 1], [3, 40]] as const) {
        dbMocks.execute.mockClear();
        claimAutomationRow({ retryCount });
        automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, 503, "AUTOMATION_WEBHOOK_HTTP_503"));
        const before = Date.now();
        await processWebhookOutbox(5);
        const retry = outboxUpdate("PENDING")!;
        expect(retry[1][0]).toBe(retryCount + 1);
        const delayMs = new Date(retry[1][1]).getTime() - before;
        expect(delayMs).toBeGreaterThanOrEqual(minutes * 60_000 - 1000);
        expect(delayMs).toBeLessThanOrEqual(minutes * 60_000 + 1000);
        expect(JSON.parse(retry[1][4])).toMatchObject({ attempt: retryCount + 1, httpStatus: 503, result: "AUTOMATION_WEBHOOK_HTTP_503" });
      }
      expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
    });

    it("after the fifth failed try: FAILED, the run's history says so, and every workspace admin is notified", async () => {
      claimAutomationRow({ retryCount: 4 });
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, null, "AUTOMATION_WEBHOOK_TIMEOUT"));
      dbMocks.queryOne.mockResolvedValueOnce({ name: "Send enquiries to ERP" });
      dbMocks.query.mockResolvedValueOnce([{ id: "admin-1" }, { id: "admin-2" }]);
      await processWebhookOutbox(5);
      expect(outboxUpdate("FAILED")![1][0]).toBe(5);
      const runUpdate = dbMocks.execute.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationExecution"'));
      expect(runUpdate![1]).toEqual(["AUTOMATION_WEBHOOK_DELIVERY_FAILED:5:AUTOMATION_WEBHOOK_TIMEOUT", "run-1", TENANT_ID]);
      const adminQuery = dbMocks.query.mock.calls.find((call) => String(call[0]).includes('join "Role" r'));
      expect(String(adminQuery![0])).toContain("'admin' = 'full'");
      expect(notificationMocks.createUserNotification).toHaveBeenCalledTimes(2);
      expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID, userId: "admin-1", title: "Automation webhook not delivered", category: "INTEGRATIONS",
        data: { type: "automations.webhookDeliveryFailed", automationId: "automation-1", executionId: "run-1", deliveryId: "delivery-1" },
      }));
      expect(notificationMocks.createUserNotification.mock.calls[0][0].message).toBe(
        "\"Send enquiries to ERP\" couldn't send a webhook to hooks.example.com after 5 tries. The webhook didn't answer within 10 seconds. The automation's run history lists each try.",
      );
    });

    it("a refused address fails at once (waiting won't make it allowed)", async () => {
      claimAutomationRow();
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, null, "AUTOMATION_WEBHOOK_UNSAFE_URL"));
      dbMocks.queryOne.mockResolvedValueOnce({ name: "Hook" });
      dbMocks.query.mockResolvedValueOnce([]);
      await processWebhookOutbox(5);
      expect(outboxUpdate("FAILED")![1][0]).toBe(1);
      expect(outboxUpdate("PENDING")).toBeUndefined();
    });

    it("is cancelled, not sent, when the workspace switched Automations off", async () => {
      const entitlements = await import("@/lib/server/module-entitlements");
      vi.mocked(entitlements.isModuleEnabledForTenant).mockResolvedValueOnce(false);
      claimAutomationRow();
      await processWebhookOutbox(5);
      expect(automationWebhook.callAutomationWebhook).not.toHaveBeenCalled();
      expect(outboxUpdate("CANCELLED")).toBeDefined();
    });
  });
```

In `tests/automations-postgres.test.ts`, add near the other top-level mocks:

```ts
const enqueueAutomationWebhookDeliveryMock = vi.fn(async (..._args: any[]) => "delivery-1");
vi.mock("@/lib/server/webhook-outbox", () => ({
  enqueueAutomationWebhookDelivery: enqueueAutomationWebhookDeliveryMock,
  enqueueWebhookEvent: vi.fn(async () => undefined),
}));
```

with `enqueueAutomationWebhookDeliveryMock.mockClear();` in the top-level `beforeEach`, and inside the top-level `describe`:

```ts
  it("a background webhook step queues its delivery in the run's transaction and the run carries on (owner decisions 15 + 17)", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Hook", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [
          { id: "trigger", data: { type: "trigger" } },
          { id: "w", data: { type: "webhook", url: "https://hooks.example.com/in", method: "POST", deliveryMode: "background" } },
          { id: "after", data: { type: "notify_user", title: "After" } },
        ],
        edges: [{ source: "trigger", target: "w" }, { source: "w", target: "after" }],
      },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("count(*)") ? { count: 0 } : null));
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
    expect(result[0]).toEqual({ automationId: "automation-1", status: "COMPLETED" });
    expect(callAutomationWebhookMock).not.toHaveBeenCalled();
    const runWrite = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'))!;
    const [input, client] = enqueueAutomationWebhookDeliveryMock.mock.calls[0];
    expect(input).toMatchObject({ tenantId: "tenant-1", automationId: "automation-1", executionId: runWrite[1][0], nodeId: "w", url: "https://hooks.example.com/in", method: "POST" });
    expect(input.payload).toMatchObject({ entityType: "LEAD", entityId: "lead-1" });
    expect(client).toBeUndefined(); // the mocked withTransaction hands the run's client (undefined here) through
    expect(runWrite[1][7].steps.map((step: any) => [step.node, step.status, step.result ?? null])).toEqual([
      ["trigger", "COMPLETED", null], ["w", "COMPLETED", "Queued for background delivery (delivery-1)"], ["after", "COMPLETED", null],
    ]);
  });

  it("run history includes each run's background webhook deliveries", async () => {
    queryMock.mockResolvedValueOnce([]);
    const { listAutomationExecutionsForTenant } = await import("@/lib/repositories/automations-postgres");
    await listAutomationExecutionsForTenant({ id: "user-1", tenantId: "tenant-1" }, "automation-1");
    const sql = String(queryMock.mock.calls[0][0]);
    expect(sql).toContain('from "WebhookOutbox" w where w."automationExecutionId" = e.id');
    expect(sql).toContain('as "webhookDeliveries"');
  });
```

Append to `tests/automation-run-errors.test.ts` (and add `describeWebhookDelivery` to its import):

```ts
describe("background webhook deliveries in run history (owner decisions 15 + 17)", () => {
  it("describes the final failure and each delivery state", () => {
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_DELIVERY_FAILED:5:AUTOMATION_WEBHOOK_HTTP_503")).toBe("A background webhook wasn't delivered after 5 tries. The webhook answered with an error (HTTP 503).");
    expect(describeWebhookDelivery({ status: "DELIVERED", attempts: 2, error: null })).toBe("Background webhook delivered (2 tries).");
    expect(describeWebhookDelivery({ status: "PENDING", attempts: 0, error: null })).toBe("Background webhook waiting to be sent.");
    expect(describeWebhookDelivery({ status: "PENDING", attempts: 2, error: "AUTOMATION_WEBHOOK_TIMEOUT" })).toBe("Background webhook: try 2 of 5 failed. The webhook didn't answer within 10 seconds. It will try again.");
    expect(describeWebhookDelivery({ status: "FAILED", attempts: 5, error: "AUTOMATION_WEBHOOK_FAILED" })).toBe("Background webhook not delivered after 5 tries. The webhook couldn't be reached.");
    expect(describeWebhookDelivery({ status: "CANCELLED", attempts: 0, error: null })).toBe("Background webhook cancelled: Automations was switched off.");
  });
});
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/webhook-outbox.test.ts tests/automations-postgres.test.ts tests/automation-run-errors.test.ts`
- `enqueueAutomationWebhookDelivery` and `describeWebhookDelivery` are not exported (TypeError: not a function).
- The claimed automation row goes down the subscription path. `queryOne` for `WebhookSubscription` returns the next mock, and the row is cancelled or crashes.
- The background step is called inline: `callAutomationWebhookMock` was called, and the run paused as "wait".
- The run-history SQL has no `webhookDeliveries`.

- [ ] **Step 3: implementation**

Create `migrations/0155_automation_webhook_outbox.sql`:

```sql
-- Phase A, A3-10b (owner decisions 15 + 17, 2026-12): an automation webhook step set to "send in
-- the background" is delivered through the existing webhook outbox (claim + lease, housekeeping,
-- RLS and the webhooks.processOutbox worker are shared with subscription webhooks). Such a row has
-- no subscription; it names the automation, the run (AutomationExecution id, no FK: the run's row
-- is written later in the same transaction), the step, the URL and the method, and keeps one
-- entry per delivery attempt in "attemptLog".
alter table "WebhookOutbox"
  add column if not exists "automationId" text references "AutomationV2"(id) on delete cascade,
  add column if not exists "automationExecutionId" text,
  add column if not exists "automationNodeId" text,
  add column if not exists "targetUrl" text,
  add column if not exists "httpMethod" text,
  add column if not exists "attemptLog" jsonb not null default '[]'::jsonb;

-- Every row says where it goes. NOT VALID: checked for new rows only (all existing rows have a
-- subscription; 0043 made the table usable and enqueueWebhookEvent always sets one).
alter table "WebhookOutbox" drop constraint if exists "WebhookOutbox_destination_check";
alter table "WebhookOutbox" add constraint "WebhookOutbox_destination_check"
  check ("subscriptionId" is not null or ("automationId" is not null and "targetUrl" is not null)) not valid;

-- Run history lists each run's deliveries.
create index if not exists "WebhookOutbox_automationExecutionId_idx"
  on "WebhookOutbox" ("automationExecutionId") where "automationExecutionId" is not null;
```

`src/lib/automation-webhook-step.ts`: append:

```ts
// "Send in the background" (owner decisions 15 + 17): 5 tries over about an hour. These are the
// waits after tries 1-4, so the tries fall at +0, +1, +5, +20 and +60 minutes.
export const AUTOMATION_WEBHOOK_MAX_ATTEMPTS = 5;
export const AUTOMATION_WEBHOOK_RETRY_MINUTES: readonly number[] = [1, 4, 15, 40];
```

`src/lib/server/webhook-outbox.ts`:

1. Add the imports:

```ts
import { AUTOMATION_WEBHOOK_MAX_ATTEMPTS, AUTOMATION_WEBHOOK_RETRY_MINUTES, webhookMethod } from "@/lib/automation-webhook-step";
import { describeAutomationRunError } from "@/lib/automation-run-errors";
import { callAutomationWebhook } from "@/lib/server/automation-webhook";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
```

(None of them imports this file or `automations-postgres.ts`.)

2. After `enqueueWebhookEvent`, add:

```ts
// Owner decisions 15 + 17: an automation webhook step set to "send in the background". Written on
// the run's own transaction (`client`), so it is sent only if the run commits; delivered by
// processWebhookOutbox like a subscription delivery, but to the step's own URL and method.
export async function enqueueAutomationWebhookDelivery(
  input: { tenantId: string; automationId: string | null; executionId: string | null; nodeId: string | null; url: string; method: string; payload: Record<string, unknown> },
  client?: Queryable,
) {
  const id = randomUUID();
  await execute(
    `insert into "WebhookOutbox" (id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, status, "retryCount", "nextRetryAt", "createdAt", "updatedAt",
        "automationId", "automationExecutionId", "automationNodeId", "targetUrl", "httpMethod", "attemptLog")
     values ($1, $2, null, 'AUTOMATION_WEBHOOK', 1, $3, 'PENDING', 0, $4, $4, $4, $5, $6, $7, $8, $9, '[]'::jsonb)`,
    [id, input.tenantId, input.payload, new Date().toISOString(), input.automationId, input.executionId, input.nodeId, input.url, input.method],
    client,
  );
  return id;
}
```

3. After `deliverOne`, add:

```ts
type AutomationDeliveryRow = {
  id: string;
  tenantId: string;
  payload: unknown;
  retryCount: number;
  automationId: string | null;
  automationExecutionId: string | null;
  automationNodeId: string | null;
  targetUrl: string;
  httpMethod: string | null;
};

// Owner decisions 15 + 17: one try of an automation's background webhook. 5 tries over about an
// hour (AUTOMATION_WEBHOOK_RETRY_MINUTES); each try is appended to "attemptLog". A refused address
// fails at once. After the last try the run's history and the workspace admins are told.
async function deliverAutomationWebhook(row: AutomationDeliveryRow) {
  // The workspace switched Automations off since the run: cancelled, like its delayed steps.
  if (!(await isModuleEnabledForTenant(row.tenantId, "AUTOMATIONS"))) {
    await execute(`update "WebhookOutbox" set status = 'CANCELLED', "leaseExpiresAt" = null, "updatedAt" = $1 where id = $2`, [new Date().toISOString(), row.id]);
    return;
  }
  const attemptNumber = row.retryCount + 1;
  const method = webhookMethod({ method: row.httpMethod });
  const attempt = await callAutomationWebhook({
    url: row.targetUrl,
    method,
    body: method === "GET" ? null : JSON.stringify(row.payload ?? {}),
    deliveryId: row.id,
  });
  const entry = JSON.stringify({ attempt: attemptNumber, at: attempt.at, durationMs: attempt.durationMs, httpStatus: attempt.status, result: attempt.ok ? "DELIVERED" : attempt.code });
  const now = new Date().toISOString();
  if (attempt.ok) {
    await execute(
      `update "WebhookOutbox" set status = 'DELIVERED', "retryCount" = $1, "httpStatus" = $2, error = null,
         "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($3::jsonb), "processedAt" = $4, "leaseExpiresAt" = null, "updatedAt" = $4
       where id = $5`,
      [attemptNumber, attempt.status, entry, now, row.id],
    );
    return;
  }
  const code = attempt.code ?? "AUTOMATION_WEBHOOK_FAILED";
  if (attemptNumber < AUTOMATION_WEBHOOK_MAX_ATTEMPTS && code !== "AUTOMATION_WEBHOOK_UNSAFE_URL") {
    const nextRetryAt = new Date(Date.now() + AUTOMATION_WEBHOOK_RETRY_MINUTES[attemptNumber - 1] * 60_000).toISOString();
    await execute(
      `update "WebhookOutbox" set status = 'PENDING', "retryCount" = $1, "nextRetryAt" = $2, "httpStatus" = $3, error = $4,
         "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($5::jsonb), "leaseExpiresAt" = null, "updatedAt" = $6
       where id = $7`,
      [attemptNumber, nextRetryAt, attempt.status, code, entry, now, row.id],
    );
    return;
  }
  await execute(
    `update "WebhookOutbox" set status = 'FAILED', "retryCount" = $1, "httpStatus" = $2, error = $3,
       "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($4::jsonb), "processedAt" = $5, "leaseExpiresAt" = null, "updatedAt" = $5
     where id = $6`,
    [attemptNumber, attempt.status, code, entry, now, row.id],
  );
  await reportAutomationWebhookFailure(row, attemptNumber, code);
}

async function reportAutomationWebhookFailure(row: AutomationDeliveryRow, attempts: number, code: string) {
  // Run history: the run finished long ago, so its error is set (not its status).
  if (row.automationExecutionId) {
    await execute(
      `update "AutomationExecution" set error = coalesce(error, $1) where id = $2 and "tenantId" = $3`,
      [`AUTOMATION_WEBHOOK_DELIVERY_FAILED:${attempts}:${code}`, row.automationExecutionId, row.tenantId],
    );
  }
  const automation = row.automationId
    ? await queryOne<{ name: string }>(`select name from "AutomationV2" where id = $1 and "tenantId" = $2`, [row.automationId, row.tenantId])
    : null;
  // Workspace admins: A1-2's meaning (Admin & Settings = Full).
  const admins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`,
    [row.tenantId],
  );
  let host = row.targetUrl;
  try {
    host = new URL(row.targetUrl).host;
  } catch {
    // keep the address as typed
  }
  const message = `"${automation?.name ?? "An automation"}" couldn't send a webhook to ${host} after ${attempts} ${attempts === 1 ? "try" : "tries"}. ${describeAutomationRunError(code)} The automation's run history lists each try.`;
  for (const admin of admins) {
    await createUserNotification({
      tenantId: row.tenantId,
      userId: admin.id,
      title: "Automation webhook not delivered",
      message,
      data: { type: "automations.webhookDeliveryFailed", automationId: row.automationId, executionId: row.automationExecutionId, deliveryId: row.id },
      category: "INTEGRATIONS",
    }).catch(() => undefined);
  }
}
```

4. Replace the `for (const item of due) { … }` loop of `processWebhookOutbox` with `for (const item of due) if (await processWebhookOutboxRow(item.id)) processed += 1;` and add above `processWebhookOutbox`:

```ts
// Claims one due row (PENDING, or SENDING with an expired lease) and delivers it: an automation's
// background webhook (it has a targetUrl) or a subscription delivery. Exported for the smoke test.
export async function processWebhookOutboxRow(id: string) {
  const claimTime = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + LEASE_DURATION_MS).toISOString();
  const claimed = await queryOneAsSystem<any>(
    `update "WebhookOutbox"
     set status = 'SENDING', "leaseExpiresAt" = $1, "updatedAt" = $2
     where id = $3
       and (status = 'PENDING' or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= $2))
     returning id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, "retryCount",
               "automationId", "automationExecutionId", "automationNodeId", "targetUrl", "httpMethod"`,
    [leaseExpiresAt, claimTime, id],
  );
  if (!claimed) return false;
  if (claimed.targetUrl) await deliverAutomationWebhook(claimed);
  else await deliverOne(claimed);
  return true;
}
```

(The claim text is unchanged apart from the extra returned columns, so the existing claim/lease tests still match. `LEASE_DURATION_MS` is declared above `processWebhookOutbox`; move the new function below that constant.)

`src/lib/repositories/automations-postgres.ts`:

1. Add `webhookMethod` to the `@/lib/automation-webhook-step` import.
2. In the `webhook` branch (A3-10a version), directly after `if (!String(nodeData.url ?? "").trim()) return;`, add:

```ts
    // "Send in the background" (owner decisions 15 + 17): the delivery row is written on the run's
    // transaction (nothing is sent if the run rolls back); the outbox worker sends it after commit
    // and retries. The run carries on.
    if (webhookDeliveryMode(nodeData) === "background") {
      if (!user.tenantId) return;
      const payload = await automationWebhookPayload(user, entityType, entityId, record, nodeData, client);
      const { enqueueAutomationWebhookDelivery } = await import("@/lib/server/webhook-outbox");
      const deliveryId = await enqueueAutomationWebhookDelivery({
        tenantId: user.tenantId, automationId, executionId: run?.executionId ?? null, nodeId: run?.nodeId ?? null,
        url: String(nodeData.url).trim(), method: webhookMethod(nodeData), payload,
      }, client);
      return `Queued for background delivery (${deliveryId})`;
    }
```

3. Replace `listAutomationExecutionsForTenant`'s query with:

```ts
  return query<any>(
    `select e.id, e.status, e."entityType", e."entityId", e."executionLog", e."startedAt", e."completedAt", e.error,
            coalesce((select jsonb_agg(jsonb_build_object(
                        'id', w.id, 'nodeId', w."automationNodeId", 'status', w.status, 'attempts', w."retryCount",
                        'error', w.error, 'nextRetryAt', w."nextRetryAt", 'attemptLog', w."attemptLog") order by w."createdAt")
                       from "WebhookOutbox" w where w."automationExecutionId" = e.id and w."tenantId" = e."tenantId"), '[]'::jsonb) as "webhookDeliveries"
     from "AutomationExecution" e
     where e."automationId" = $1 and e.${tenant.sql}
     order by e."startedAt" desc
     limit 50`,
    [automationId, ...tenant.values],
  );
```

`src/lib/automation-run-errors.ts` (A3-6): add `import { AUTOMATION_WEBHOOK_MAX_ATTEMPTS } from "@/lib/automation-webhook-step";`. As the first check after `if (!error) return null;` in `describeAutomationRunError`, add:

```ts
  const deliveryFailed = error.match(/^AUTOMATION_WEBHOOK_DELIVERY_FAILED:(\d+):(.+)$/);
  if (deliveryFailed) {
    const tries = Number(deliveryFailed[1]);
    return `A background webhook wasn't delivered after ${tries} ${tries === 1 ? "try" : "tries"}. ${describeAutomationRunError(deliveryFailed[2])}`;
  }
```

and append:

```ts
// One background webhook delivery of a run (owner decisions 15 + 17), as run history shows it.
export function describeWebhookDelivery(delivery: { status: string; attempts: number; error: string | null }): string {
  const tries = (count: number) => `${count} ${count === 1 ? "try" : "tries"}`;
  if (delivery.status === "DELIVERED") return `Background webhook delivered (${tries(delivery.attempts)}).`;
  const reason = describeAutomationRunError(delivery.error);
  if (delivery.status === "FAILED") return [`Background webhook not delivered after ${tries(delivery.attempts)}.`, reason].filter(Boolean).join(" ");
  if (delivery.status === "CANCELLED") return "Background webhook cancelled: Automations was switched off.";
  if (!delivery.attempts) return "Background webhook waiting to be sent.";
  return [`Background webhook: try ${delivery.attempts} of ${AUTOMATION_WEBHOOK_MAX_ATTEMPTS} failed.`, reason, "It will try again."].filter(Boolean).join(" ");
}
```

`src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx`: add `describeWebhookDelivery` to the `@/lib/automation-run-errors` import (A3-6), and directly after A3-6's `{exe.error ? (…) : null}` block insert:

```tsx
                                            {Array.isArray(exe.webhookDeliveries) && exe.webhookDeliveries.length > 0 ? (
                                                <ul className="mt-1 space-y-1">
                                                    {exe.webhookDeliveries.map((delivery: any) => (
                                                        <li key={delivery.id} className="text-xs text-muted-foreground">
                                                            {describeWebhookDelivery(delivery)}
                                                            {Array.isArray(delivery.attemptLog) && delivery.attemptLog.length > 0 ? (
                                                                <details className="mt-0.5">
                                                                    <summary className="cursor-pointer">Each try</summary>
                                                                    <ol className="ml-4 list-decimal">
                                                                        {delivery.attemptLog.map((entry: any) => (
                                                                            <li key={entry.attempt}>
                                                                                {formatWorkspaceDateTime(entry.at)}: {entry.result === "DELIVERED" ? `delivered (HTTP ${entry.httpStatus})` : describeAutomationRunError(entry.result)}
                                                                            </li>
                                                                        ))}
                                                                    </ol>
                                                                </details>
                                                            ) : null}
                                                        </li>
                                                    ))}
                                                </ul>
                                            ) : null}
```

(`formatWorkspaceDateTime` is already used in this file for `exe.startedAt`.)

`src/lib/server/module-impact.ts:28`: the "Webhook deliveries still pending (will be cancelled)" count becomes `… from "WebhookOutbox" where "tenantId" = $1 and "subscriptionId" is not null and status in ('PENDING', 'SENDING')`. Switching Data Platform off doesn't cancel automation deliveries.

`src/lib/server/module-health.ts:186-188`: in the Data Platform `FAILURE_RATE` query add `and "subscriptionId" is not null` after `where "tenantId" = $1`. An automation's endpoint failing is not a Data Platform health problem. Leave the `WORKER_BACKLOG` count (`:181-184`) as it is: the same job drains both kinds.

- [ ] **Step 4: run, expected pass**

```
npm run db:migrate:local                       # applies 0155
npx vitest run tests/webhook-outbox.test.ts tests/automations-postgres.test.ts tests/automation-run-errors.test.ts tests/housekeeping.test.ts
```
→ migration applied; all pass. The existing subscription tests are unchanged: their claimed rows have no `targetUrl`.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
npx tsx scripts/module-switches-smoke.ts      # enqueueWebhookEvent / processWebhookOutbox for subscriptions still work
psql "$DATABASE_URL" -c '\d "WebhookOutbox"'   # shows the six new columns, WebhookOutbox_destination_check (not valid) and the new index
```

A3-14 (amended) checks the whole path against Postgres:
- the run completes;
- the outbox row points at the run and the step;
- a refused address fails at once with one logged attempt;
- the run's error is set and the admin gets the notification.

What workspaces notice:
- A webhook step set to **Send in the background** no longer holds up or stops its automation.
- The run history shows each background delivery ("delivered", "try 2 of 5 failed… It will try again", "not delivered after 5 tries…") and, under "Each try", the time and result of every try.
- If every try fails, each workspace admin gets the in-app notification "Automation webhook not delivered".
- Receivers can drop repeats with the `x-webhook-id` header.

---
### Task A3-10c: Webhook step settings — "When it runs" in the builder, and checks when an automation goes live  (fixes: BE-5, SEC-6 save-time half)

> **Amended after owner decisions 15 + 17 (new task):** the webhook step's settings dialog gets a "When it runs" choice, with plain help text: **Wait for the response** (the default) or **Send in the background**.
>
> Settings are validated **at save time**, in two places:
> - the dialog won't save a step whose address is missing or isn't a full http(s) address;
> - creating a live automation, publishing, and a live workflow update refuse a webhook step with a missing or invalid address, an unknown method, an unknown delivery mode, or an address inside our network.
>
> Drafts stay unchecked, like A3-4's field check.

**Why:** the owner's choice must be visible and explained where the step is set up. Problems should show when the automation is saved or published, not as failed runs later.

**Verified against code (re-read 2026-12-03):**
- The dialog's webhook block (`step-settings-dialog.tsx:768-783`) has, in order: `PhoneFormatSelect` (`:770`), a URL `Input` with no label association (`:771-774`), and a Method `Select` with GET and POST (`:775-782`).
- The "Body (JSON)" textarea (`:794-797`) is saved but never used by the engine; it is unchanged here (see Risks).
- The "Save Step" button (`:31-38`) calls `updateNodeConfig()` with no check.
- `builder-shared.tsx` is a client component module, with icons and React Flow helpers. The shared rules therefore go in the client-safe `src/lib/automation-webhook-step.ts` (A3-10a), which the server can import too. `builder-shared.tsx` itself needs no change.
- The accessible select pattern is `src/components/voice-bots/builder/select-field.tsx` (`SelectField`: the label points at the trigger, with help and error ids). The section rules require it.
- Live-going entry points (A3-4's checks sit there): `createAutomationForTenant` (non-draft), `publishAutomationForTenant`, and `updateAutomationForTenant` (workflow given).

**Files:**
- Modify: `src/lib/automation-webhook-step.ts` (A3-10a, A3-10b)
- Modify: `src/lib/repositories/automations-postgres.ts`:
  - imports;
  - new `AutomationWebhookStepInvalidError` and `assertWebhookStepsValid` after `assertWorkflowFieldsWritable` (A3-4);
  - calls next to A3-4's calls.
- Modify: `src/lib/server/automation-route-errors.ts` (A3-4 / A3-11 version)
- Modify: `src/app/dashboard/automations-v2/[id]/step-settings-dialog.tsx` (imports `:1-16`; top of the component `:18-20`; Save Step `:31-38`; webhook block `:768-783`)
- Test: `tests/automation-webhook-step.test.ts` (new), `tests/automations-postgres.test.ts` (extend), `tests/automation-route-errors.test.ts` (extend)

**Interfaces:**
- `automation-webhook-step.ts` produces:
  - `type WebhookStepProblem = "URL_REQUIRED" | "URL_INVALID" | "METHOD_INVALID" | "DELIVERY_MODE_INVALID"`;
  - `webhookStepProblem(data): WebhookStepProblem | null`;
  - `WEBHOOK_STEP_PROBLEM_TEXT: Record<WebhookStepProblem | "UNSAFE_URL", string>`;
  - `WEBHOOK_DELIVERY_MODE_OPTIONS: ReadonlyArray<{ value; label; help }>`.
- `automations-postgres.ts` produces:
  - `export class AutomationWebhookStepInvalidError extends Error`, with `message` `AUTOMATION_WEBHOOK_STEP_INVALID:<problem>` and `.nodeId`, `.problem`;
  - `export async function assertWebhookStepsValid(workflow: unknown): Promise<void>`.
- Route mapping: `AUTOMATION_WEBHOOK_STEP_INVALID:<problem>` → HTTP 400 `{ code: "USER_MESSAGE", message: "A webhook step needs fixing: <text>" }`. `isAutomationValidationError` covers it.
- Consumes: `assertSafeOutboundUrl` (`outbound-request-guard.ts:90`) for the address check at save time. The address is checked again before every call (A3-10a/b).

- [ ] **Step 1: failing tests**

Create `tests/automation-webhook-step.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { WEBHOOK_DELIVERY_MODE_OPTIONS, WEBHOOK_STEP_PROBLEM_TEXT, webhookStepProblem } from "@/lib/automation-webhook-step";

// Owner decisions 15 + 17: the webhook step's settings, as the builder and the server check them.
describe("webhookStepProblem", () => {
  it("needs a full http(s) address", () => {
    expect(webhookStepProblem({})).toBe("URL_REQUIRED");
    expect(webhookStepProblem({ url: "   " })).toBe("URL_REQUIRED");
    expect(webhookStepProblem({ url: "hooks.example.com/in" })).toBe("URL_INVALID");
    expect(webhookStepProblem({ url: "ftp://hooks.example.com/in" })).toBe("URL_INVALID");
    expect(webhookStepProblem({ url: "https://hooks.example.com/in" })).toBeNull();
    expect(webhookStepProblem({ url: "http://erp.example.in:8080/leads" })).toBeNull();
  });

  it("accepts a step saved before the settings existed, and refuses unknown methods and modes", () => {
    expect(webhookStepProblem({ url: "https://h.example.com", method: "get", deliveryMode: "wait" })).toBeNull();
    expect(webhookStepProblem({ url: "https://h.example.com", deliveryMode: "background" })).toBeNull();
    expect(webhookStepProblem({ url: "https://h.example.com", method: "DELETE" })).toBe("METHOD_INVALID");
    expect(webhookStepProblem({ url: "https://h.example.com", deliveryMode: "later" })).toBe("DELIVERY_MODE_INVALID");
  });

  it("explains each problem and each mode in plain words", () => {
    expect(WEBHOOK_STEP_PROBLEM_TEXT.URL_INVALID).toBe("Enter a full web address starting with https:// (or http://).");
    expect(WEBHOOK_STEP_PROBLEM_TEXT.UNSAFE_URL).toBe("This address points to an internal or private network, which automations can't call.");
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS.map((option) => [option.value, option.label])).toEqual([["wait", "Wait for the response"], ["background", "Send in the background"]]);
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS[0].help).toContain("Changes made by earlier steps are kept.");
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS[1].help).toContain("tries up to 5 times over about an hour");
  });
});
```

In `tests/automations-postgres.test.ts`, add near the other top-level mocks:

```ts
const assertSafeOutboundUrlMock = vi.fn(async (_url: string) => undefined);
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  assertSafeOutboundUrl: assertSafeOutboundUrlMock,
}));
```

with `assertSafeOutboundUrlMock.mockReset().mockResolvedValue(undefined);` in the top-level `beforeEach`. (This also keeps any later test that publishes a webhook URL away from real DNS.) Then, inside the top-level `describe`:

```ts
  describe("webhook step settings are checked when an automation goes live (owner decisions 15 + 17)", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
    const withHook = (data: Record<string, unknown>) => ({ nodes: [{ id: "w", data: { type: "webhook", ...data } }], edges: [] });
    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('insert into "AutomationV2"') ? { id: "automation-9", name: "N", trigger: {}, workflow: {} } : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it.each([
      [{}, "URL_REQUIRED"],
      [{ url: "hooks.example.com/in" }, "URL_INVALID"],
      [{ url: "https://hooks.example.com/in", method: "DELETE" }, "METHOD_INVALID"],
      [{ url: "https://hooks.example.com/in", deliveryMode: "later" }, "DELIVERY_MODE_INVALID"],
    ])("refuses %j (%s)", async (data, problem) => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook(data) })).rejects.toThrow(`AUTOMATION_WEBHOOK_STEP_INVALID:${problem}`);
    });

    it("refuses an address inside our network", async () => {
      assertSafeOutboundUrlMock.mockRejectedValueOnce(new Error("This destination is not allowed"));
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook({ url: "http://10.0.0.5/hook" }) })).rejects.toThrow("AUTOMATION_WEBHOOK_STEP_INVALID:UNSAFE_URL");
      expect(assertSafeOutboundUrlMock).toHaveBeenCalledWith("http://10.0.0.5/hook");
    });

    it("accepts both modes and a step saved before the setting existed; drafts aren't checked", async () => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      for (const data of [{ url: "https://hooks.example.com/in" }, { url: "https://hooks.example.com/in", method: "GET", deliveryMode: "wait" }, { url: "https://hooks.example.com/in", deliveryMode: "background" }]) {
        await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook(data) })).resolves.toBeDefined();
      }
      await expect(createAutomationForTenant(admin, { name: "N", asDraft: true, workflow: withHook({}) })).resolves.toBeDefined();
    });
  });
```

Append to `tests/automation-route-errors.test.ts` (inside its `describe`; add `AutomationWebhookStepInvalidError` to an import from `@/lib/repositories/automations-postgres`, or build the error with `new Error("AUTOMATION_WEBHOOK_STEP_INVALID:URL_INVALID")` as below):

```ts
  it("says what to fix in a webhook step", async () => {
    const response = automationRouteError(new Error("AUTOMATION_WEBHOOK_STEP_INVALID:URL_INVALID"), "Failed");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "A webhook step needs fixing: Enter a full web address starting with https:// (or http://)." });
  });
```

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automation-webhook-step.test.ts tests/automations-postgres.test.ts tests/automation-route-errors.test.ts`
→ `webhookStepProblem` / `WEBHOOK_STEP_PROBLEM_TEXT` / `WEBHOOK_DELIVERY_MODE_OPTIONS` are not exported; the "refuses" cases resolve; the route test gets 500.

- [ ] **Step 3: implementation**

Append to `src/lib/automation-webhook-step.ts`:

```ts
export type WebhookStepProblem = "URL_REQUIRED" | "URL_INVALID" | "METHOD_INVALID" | "DELIVERY_MODE_INVALID";

// What's wrong with a webhook step's settings, or null. The builder shows it and won't save the
// step; creating live, publishing and live workflow updates refuse it (assertWebhookStepsValid,
// which also refuses addresses inside our network -- that needs DNS, so it's server-only).
export function webhookStepProblem(data: Record<string, unknown>): WebhookStepProblem | null {
  const url = String(data.url ?? "").trim();
  if (!url) return "URL_REQUIRED";
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return "URL_INVALID";
  const method = data.method;
  if (method !== undefined && method !== null && method !== "" && !(AUTOMATION_WEBHOOK_METHODS as readonly string[]).includes(String(method).toUpperCase())) return "METHOD_INVALID";
  const mode = data.deliveryMode;
  if (mode !== undefined && mode !== null && mode !== "" && !(AUTOMATION_WEBHOOK_DELIVERY_MODES as readonly string[]).includes(String(mode))) return "DELIVERY_MODE_INVALID";
  return null;
}

export const WEBHOOK_STEP_PROBLEM_TEXT: Record<WebhookStepProblem | "UNSAFE_URL", string> = {
  URL_REQUIRED: "Enter the web address to call.",
  URL_INVALID: "Enter a full web address starting with https:// (or http://).",
  METHOD_INVALID: "Use GET, POST, PUT or PATCH.",
  DELIVERY_MODE_INVALID: "Choose when the call is made: wait for the response, or send in the background.",
  UNSAFE_URL: "This address points to an internal or private network, which automations can't call.",
};

// The "When it runs" choice in the step's settings, with the help text shown under it.
export const WEBHOOK_DELIVERY_MODE_OPTIONS: ReadonlyArray<{ value: AutomationWebhookDeliveryMode; label: string; help: string }> = [
  {
    value: "wait",
    label: "Wait for the response",
    help: "The automation calls this address and waits up to 10 seconds. If the call fails or the answer is an error, the automation stops at this step. Changes made by earlier steps are kept. Later steps run only after a successful call.",
  },
  {
    value: "background",
    label: "Send in the background",
    help: "The automation carries on straight away. The CRM makes the call afterwards and tries up to 5 times over about an hour. If every try fails, workspace admins get a notification and the run history shows each try.",
  },
];
```

In `src/lib/repositories/automations-postgres.ts`:

1. Imports: add `webhookStepProblem, type WebhookStepProblem` to the `@/lib/automation-webhook-step` import, and `import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";`. (The guard imports only `node:dns/promises` and `node:net`.)
2. After `assertWorkflowFieldsWritable` (A3-4), add:

```ts
// Owner decisions 15 + 17: a webhook step needs a full http(s) address outside our network, a
// known method and a known delivery mode. Checked when a workflow goes live (create without
// asDraft, publish, live workflow update), like the field check; drafts stay unchecked. The
// address is checked again right before every call (it can start resolving somewhere else).
export class AutomationWebhookStepInvalidError extends Error {
  readonly nodeId: string;
  readonly problem: WebhookStepProblem | "UNSAFE_URL";
  constructor(nodeId: string, problem: WebhookStepProblem | "UNSAFE_URL") {
    super(`AUTOMATION_WEBHOOK_STEP_INVALID:${problem}`);
    this.name = "AutomationWebhookStepInvalidError";
    this.nodeId = nodeId;
    this.problem = problem;
  }
}

export async function assertWebhookStepsValid(workflow: unknown) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    if (data.type !== "webhook") continue;
    const nodeId = String(node?.id ?? "");
    const problem = webhookStepProblem(data);
    if (problem) throw new AutomationWebhookStepInvalidError(nodeId, problem);
    try {
      await assertSafeOutboundUrl(String(data.url).trim());
    } catch {
      throw new AutomationWebhookStepInvalidError(nodeId, "UNSAFE_URL");
    }
  }
}
```

3. Calls, next to A3-4's:
   - `createAutomationForTenant`: `if (!asDraft) { await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client); await assertWebhookStepsValid(definition.workflow); }`
   - `publishAutomationForTenant`: after A3-4's call, `await assertWebhookStepsValid(definition.workflow);`
   - `updateAutomationForTenant`: inside A3-4's `if (payload.workflow !== undefined) { … }`, `await assertWebhookStepsValid(payload.workflow);`

In `src/lib/server/automation-route-errors.ts`:
- add `import { WEBHOOK_STEP_PROBLEM_TEXT } from "@/lib/automation-webhook-step";` and `const WEBHOOK_STEP_INVALID = "AUTOMATION_WEBHOOK_STEP_INVALID:";`;
- before the final `return serverError(...)`:

```ts
  if (message.startsWith(WEBHOOK_STEP_INVALID)) {
    const problem = message.slice(WEBHOOK_STEP_INVALID.length) as keyof typeof WEBHOOK_STEP_PROBLEM_TEXT;
    return userMessage(`A webhook step needs fixing: ${WEBHOOK_STEP_PROBLEM_TEXT[problem] ?? "check its address and settings."}`);
  }
```

- `isAutomationValidationError` becomes `return message.startsWith(FIELD_NOT_WRITABLE) || message.startsWith(WEBHOOK_STEP_INVALID) || message === "AUTOMATION_PUBLISH_FORBIDDEN";`.

In `src/app/dashboard/automations-v2/[id]/step-settings-dialog.tsx`:

1. Imports: add

```ts
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { WEBHOOK_DELIVERY_MODE_OPTIONS, WEBHOOK_STEP_PROBLEM_TEXT, webhookDeliveryMode, webhookStepProblem } from "@/lib/automation-webhook-step";
```

2. Right after the `const { … } = s;` line:

```ts
    // Owner decisions 15 + 17: a webhook step can't be saved without a full address.
    const webhookProblem = selectedNode?.data?.type === 'webhook' ? webhookStepProblem(nodeConfig) : null;
    const webhookUrlError = webhookProblem === 'URL_REQUIRED' || webhookProblem === 'URL_INVALID' ? WEBHOOK_STEP_PROBLEM_TEXT[webhookProblem] : null;
    const deliveryMode = webhookDeliveryMode(nodeConfig);
```

3. The "Save Step" `Button`: add `disabled={Boolean(webhookProblem)}`.

4. Replace the webhook block (from `{selectedNode.data?.type === 'webhook' ? (` through its closing `</>` before `) : (`) with:

```tsx
                                {selectedNode.data?.type === 'webhook' ? (
                                    <>
                                        <PhoneFormatSelect value={nodeConfig.phoneFormat ?? 'DASHED'} onChange={phoneFormat => setNodeConfig({ ...nodeConfig, phoneFormat })} />
                                        <div className="space-y-1.5">
                                            <Label htmlFor="webhook-url">URL<span aria-hidden className="text-destructive"> *</span></Label>
                                            <Input
                                                id="webhook-url"
                                                type="url"
                                                inputMode="url"
                                                placeholder="https://"
                                                aria-required
                                                aria-invalid={webhookUrlError ? true : undefined}
                                                aria-describedby={webhookUrlError ? 'webhook-url-error' : undefined}
                                                value={nodeConfig.url || ''}
                                                onChange={(e) => setNodeConfig({ ...nodeConfig, url: e.target.value })}
                                            />
                                            {webhookUrlError ? <p id="webhook-url-error" className="text-xs text-destructive">{webhookUrlError}</p> : null}
                                        </div>
                                        <SelectField id="webhook-method" label="Method" value={nodeConfig.method || 'POST'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, method: value })}>
                                            <SelectItem value="GET">GET</SelectItem>
                                            <SelectItem value="POST">POST</SelectItem>
                                        </SelectField>
                                        <SelectField
                                            id="webhook-delivery-mode"
                                            className="md:col-span-2"
                                            label="When it runs"
                                            value={deliveryMode}
                                            onValueChange={(value) => setNodeConfig({ ...nodeConfig, deliveryMode: value })}
                                            help={WEBHOOK_DELIVERY_MODE_OPTIONS.find((option) => option.value === deliveryMode)?.help}
                                        >
                                            {WEBHOOK_DELIVERY_MODE_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                        </SelectField>
                                    </>
```

(A step saved before this release has no `deliveryMode`. It shows "Wait for the response", which is what it does, and saving it without touching the choice leaves the field unset, with the same meaning. A3-5's audit report needs no change.)

- [ ] **Step 4: run, expected pass**

`npx vitest run tests/automation-webhook-step.test.ts tests/automations-postgres.test.ts tests/automation-route-errors.test.ts` → pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
npx tsx scripts/automation-drafts-smoke.ts
```

Manual check (dev server already running for you), in the builder:
1. Add a Webhook step. "Save Step" is disabled with "Enter the web address to call." under the URL.
2. Type `hooks.example.com` and the message changes to the https:// one.
3. Type a full https address and save.
4. "When it runs" shows "Wait for the response" and its help text. Switch it to "Send in the background" and the help text changes.
5. Publishing a workflow whose webhook points at `http://127.0.0.1/` (set through the API) shows "A webhook step needs fixing: This address points to an internal or private network…".

What workspaces notice:
- Webhook steps have a **When it runs** choice, explained in the dialog.
- A webhook step without a proper address can't be saved.
- A live save or publish with a bad or internal address is refused with a clear message, instead of failing every run later.

---
### Task A3-13: Over the per-minute event limit, queue the overflow and run it shortly after, in order  (fixes: BE-32)

> **Amended after owner decision 16:** replaces the original A3-13, which only recorded SKIPPED runs and left queueing to phase B.
>
> When a workspace goes over 1,000 automation events in a minute, the event is **queued**, not skipped. It is persisted together with a **"Queued (rate limit)"** run in each matching automation's history. A worker job runs the queue shortly after:
> - at a controlled rate per workspace (from the same 1,000-a-minute budget);
> - taking turns between workspaces;
> - in the order the events happened.
>
> An import of 10,000 leads therefore runs every lead's automations, in order, within about ten minutes. Nothing is skipped.

**Why:** a 10,000-row admissions import is realistic. Today every lead past the first 1,000 in a minute silently gets no welcome SMS and no follow-up task, and nothing anywhere says so.

**Verified against code (re-read 2026-12-03):**
- `runAutomationsForEvent` (`automations-postgres.ts:1478-1553`) calls `checkRateLimitWithAlert({ key: "automation:tenant:<id>", limit: 1000, windowSeconds: 60, … })` (`:1495-1503`), and `if (!throttle.allowed) return [];`. It does that **before** loading automations, so events that match nothing use up the budget too.
- `checkRateLimit` (`rate-limit.ts:83-117`) is a fixed Redis window (`INCR` + `EXPIRE NX`). Without `REDIS_URL` it always allows. `checkRateLimitWithAlert` (`:245-249`) adds a rate-limit violation record for platform admins.
- Imports create one event per row through the normal create path (`crm.ts:1725-1729`). All callers ignore the result (`.catch(() => undefined)`).

**Could `AutomationQueue` carry these?** It holds **delayed steps**: one row per automation and record, resumed from given steps, with A3-12's claim, lease and 3-try back-off, swept by `runAt` across all workspaces. An overflow event is different:
- it is matched against the automations once, and must start each matched automation from its trigger with the per-record cap checked at run time;
- it must keep its order **across** automations and records within a workspace;
- it must take turns **between** workspaces. A 10,000-row import put into `AutomationQueue` would sit ahead of every other workspace's delayed steps in the `runAt` sweep;
- it must not be retried three times, because a run that failed is recorded as failed, as for a live event.

A small dedicated table is cleaner: `AutomationEventBacklog`, migration 0156, one row per event, ordered by `seq`.

**Design:**
- **Live path.** In `runAutomationsForEvent`:
  1. Load and match the automations first. An event that matches nothing is neither run nor queued, and doesn't use up the budget.
  2. If the workspace already has queued events, queue this one behind them, whatever the budget, so order is kept.
  3. Otherwise check the budget. If it is over, queue.
  4. Queueing writes, in one transaction, the backlog row and one `QUEUED` run-history row per matched automation (ids chosen now, and listed in the backlog row's `executions`).
- **Worker** (`automation.processEventBacklog`, every 15 s, operational queue):
  1. List the workspaces with waiting events, the one waiting longest first.
  2. Take turns: up to 25 events from one workspace, then the next, and so on, until 600 events this tick. Before each event, take one slot from the **same** per-minute budget (`checkRateLimit`, same key). When it is used up, that workspace waits for the next tick, so live events and the queue together stay within 1,000 a minute.
  3. **Claim** only the workspace's **oldest** unfinished event, and only if no other worker holds it (lease of 10 min). Two workers can't run one workspace's events at once or out of order: Postgres re-checks the row's status under its row lock.
  4. Run each listed automation through A3-10a's `runAutomationInSegments`, **into its QUEUED row** (same id; the row becomes COMPLETED, FAILED and so on).
  5. An automation switched off or archived since then: its row is closed as "Not run". A record past the per-record cap: "Skipped".
  6. A run row that is no longer QUEUED, because a worker stopped part-way through this event, is not run again. An event abandoned more than three times is closed visibly.
- **Run history.** `QUEUED` shows as **Queued (rate limit)**. `QUEUED` rows don't count toward the per-record cap.
- **Housekeeping.** DONE backlog rows are deleted after 7 days.

**Files:**
- Create: `migrations/0156_automation_event_backlog.sql`
- Modify: `src/lib/repositories/automations-postgres.ts`:
  - imports (`:8`, add `checkRateLimit`);
  - `runAutomationsForEvent` (A3-10a version, replaced whole);
  - new `matchingAutomations`, `recordRunCapReached`, `enqueueMatchedAutomationEvent`, `queueAutomationEvent`, `processAutomationEventBacklog`, `claimBacklogEvent` and `runBacklogEvent` around it.
- Modify: `src/lib/server/job-registry.ts` (`operationalEntries`, after `"automation.processDue"` `:109-115`)
- Modify: `scripts/worker.ts` (import `:26`; `RECURRING_PROCESSORS` after `"automation.processDue"` `:87`)
- Modify: `src/lib/server/housekeeping.ts` (`HOUSEKEEPING_RULES`, `:10-22`)
- Modify: `src/lib/automation-run-errors.ts` (A3-6, A3-10b)
- Modify: `src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx` (the status badge, `:285-295`)
- Test: `tests/automations-postgres.test.ts` (extend; add the rate-limit mock and `jsonbParam` to the db mock), `tests/automation-run-errors.test.ts` (extend), `tests/job-registry.test.ts` (`:32-58` and `:103`)

**Interfaces:**
- Migration 0156: the table `"AutomationEventBacklog"` with columns:
  - `id`, `seq bigserial`, `"tenantId"`;
  - `actor jsonb` (who caused the event: `{ id, tenantId, name, email }`);
  - `"eventType"`, `"entityType"`, `"entityId"`, `record jsonb`;
  - `executions jsonb` (`[{ automationId, executionId }]`);
  - `status` (PENDING | PROCESSING | DONE), `attempts`, `"leaseExpiresAt"`, `"lastError"`, `"createdAt"`, `"processedAt"`.

  It has a partial index for waiting rows and tenant RLS like its neighbours.
- `automations-postgres.ts` produces:
  - `AUTOMATION_EVENTS_PER_MINUTE = 1000` and `AUTOMATION_BACKLOG_LEASE_MS = 600_000`;
  - `queueAutomationEvent(user, eventType, entityType, entityId, record)`, which queues without trying to run now (the smoke test uses it; it is also the hook for a later "run this import's automations later" option);
  - `processAutomationEventBacklog(options?: { tenantId?: string; maxEvents?: number; sliceSize?: number }): Promise<{ processed: number; failed: number }>`.
- `runAutomationsForEvent` returns `[{ automationId, status: "QUEUED", reason: "TENANT_EVENT_RATE_LIMIT" }, …]` when it queues (it used to return `[]`). Callers ignore the result.
- `AutomationExecution.status` gains `QUEUED`, `CANCELLED` and `SKIPPED` (a text column with no constraint). `context.queuedBy = "TENANT_EVENT_RATE_LIMIT"`.
- `automation-run-errors.ts` produces `automationRunStatusLabel(status)` (`QUEUED` → "Queued (rate limit)", `RUNNING` → "Running", `CANCELLED` → "Not run", …) and describes `AUTOMATION_NOT_ACTIVE`, `MAX_EXECUTIONS_PER_RECORD` and `AUTOMATION_QUEUE_ABANDONED`.
- The job registry gains `automation.processEventBacklog`: operational, recurring, `repeatMs: 15_000`, not tenant-scoped.

- [ ] **Step 1: failing tests**

In `tests/automations-postgres.test.ts`:
- Add `jsonbParam: (value: unknown) => JSON.stringify(value ?? null),` to the `vi.mock("@/lib/db/query", …)` object. The repository now uses `jsonbParam` on paths these tests reach.
- Add near the other top-level mocks:

```ts
const checkRateLimitWithAlertMock = vi.fn(async (_opts: any) => ({ allowed: true, remaining: 999, resetSeconds: 60 }));
const checkRateLimitMock = vi.fn(async (_opts: any) => ({ allowed: true, remaining: 999, resetSeconds: 60 }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimitWithAlert: checkRateLimitWithAlertMock, checkRateLimit: checkRateLimitMock }));
```

  Before adding it, run `/usr/bin/grep -rn "from \"@/lib/server/rate-limit\"" src/lib/repositories/automations-postgres.ts src/lib/server/entitlements.ts src/lib/server/module-entitlements.ts src/lib/server/admin.ts`, and add any other named export those files import to this mock.
- Add to the top-level `beforeEach`: `checkRateLimitWithAlertMock.mockReset().mockResolvedValue({ allowed: true, remaining: 999, resetSeconds: 60 }); checkRateLimitMock.mockReset().mockResolvedValue({ allowed: true, remaining: 999, resetSeconds: 60 });`
- Inside the top-level `describe`:

```ts
  describe("over the per-minute event limit, events queue up and run shortly after (BE-32, owner decision 16)", () => {
    const user = { id: "user-1", tenantId: "tenant-1", name: "Asha" };
    const automation = (id: string, triggerType: string) => ({
      id, name: id, trigger: { type: triggerType }, isActive: true,
      workflow: { nodes: [{ id: "n", data: { type: "notify_user", title: id } }], edges: [] },
    });
    const backlogInserts = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationEventBacklog"'));
    const runWrites = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    const notifiedRecords = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "Notification"')).map((call) => call[1][5].entityId);

    it("over the limit: the event is queued, each matching automation shows a QUEUED run, and nothing runs now", async () => {
      checkRateLimitWithAlertMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
      queryMock.mockResolvedValueOnce([automation("welcome", "LEAD_CREATED"), automation("other", "LEAD_UPDATED")]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result).toEqual([{ automationId: "welcome", status: "QUEUED", reason: "TENANT_EVENT_RATE_LIMIT" }]);
      const [, params] = backlogInserts()[0];
      expect(params.slice(1, 6)).toEqual(["tenant-1", { id: "user-1", tenantId: "tenant-1", name: "Asha", email: null }, "LEAD_CREATED", "LEAD", "lead-1"]);
      const executions = JSON.parse(params[7]);
      expect(executions).toEqual([{ automationId: "welcome", executionId: expect.any(String) }]);
      const queued = runWrites();
      expect(queued).toHaveLength(1);
      expect(queued[0][1][0]).toBe(executions[0].executionId);
      expect(queued[0][1][3]).toBe("QUEUED");
      expect(queued[0][1][6]).toMatchObject({ eventType: "LEAD_CREATED", queuedBy: "TENANT_EVENT_RATE_LIMIT" });
      expect(notifiedRecords()).toEqual([]);
    });

    it("while events are queued, a new event queues behind them even under the limit (keeps the order)", async () => {
      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "AutomationV2"')) return [automation("welcome", "LEAD_CREATED")];
        if (text.includes('"AutomationEventBacklog"')) return [{ pending: true }];
        return [];
      });
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-2", { id: "lead-2" });
      expect(result[0]).toMatchObject({ status: "QUEUED" });
      expect(checkRateLimitWithAlertMock).not.toHaveBeenCalled();
      expect(backlogInserts()).toHaveLength(1);
    });

    it("an event that matches no automation is neither run nor queued, and uses no budget", async () => {
      checkRateLimitWithAlertMock.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 30 });
      queryMock.mockResolvedValueOnce([automation("other", "LEAD_UPDATED")]);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      expect(await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" })).toEqual([]);
      expect(checkRateLimitWithAlertMock).not.toHaveBeenCalled();
      expect(backlogInserts()).toHaveLength(0);
    });

    it("QUEUED runs don't count toward the per-record run cap", async () => {
      queryMock.mockResolvedValueOnce([automation("welcome", "LEAD_CREATED")]);
      queryOneMock.mockResolvedValue({ count: 0 });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      const capQuery = queryOneMock.mock.calls.find((call) => String(call[0]).includes("count(*)") && String(call[0]).includes('"AutomationExecution"'));
      expect(String(capQuery![0])).toContain("status <> 'QUEUED'");
    });

    describe("the backlog worker", () => {
      const event = (overrides: Record<string, unknown> = {}) => ({
        id: "backlog-1", tenantId: "tenant-1", actor: { id: "user-1", tenantId: "tenant-1" }, eventType: "LEAD_CREATED", entityType: "LEAD",
        entityId: "lead-1", record: { id: "lead-1" }, executions: [{ automationId: "welcome", executionId: "run-q1" }], attempts: 1, ...overrides,
      });
      const route = (options: { events: any[]; executionStatus?: string; automationActive?: boolean }) => {
        const waiting = [...options.events];
        queryMock.mockImplementation(async (sql: string) => (String(sql).includes('group by b."tenantId"') ? [{ tenantId: "tenant-1" }] : []));
        queryOneMock.mockImplementation(async (sql: string) => {
          const text = String(sql);
          if (text.startsWith('update "AutomationEventBacklog"')) return waiting.shift() ?? null;
          if (text.includes('select status from "AutomationExecution"')) return { status: options.executionStatus ?? "QUEUED" };
          if (text.includes('from "AutomationV2"')) return options.automationActive === false ? null : automation("welcome", "LEAD_CREATED");
          if (text.includes("count(*)")) return { count: 0 };
          return null;
        });
        executeMock.mockResolvedValue(1);
      };
      const doneUpdates = () => executeMock.mock.calls.filter((call) => String(call[0]).startsWith(`update "AutomationEventBacklog" set status = 'DONE'`));

      it("runs queued events one at a time in order, each into its own QUEUED run row, then marks them done", async () => {
        route({ events: [
          event({ id: "b1", entityId: "lead-1", record: { id: "lead-1" }, executions: [{ automationId: "welcome", executionId: "run-1" }] }),
          event({ id: "b2", entityId: "lead-2", record: { id: "lead-2" }, executions: [{ automationId: "welcome", executionId: "run-2" }] }),
        ] });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 2, failed: 0 });
        expect(runWrites().map((call) => [call[1][0], call[1][3]])).toEqual([["run-1", "COMPLETED"], ["run-2", "COMPLETED"]]);
        expect(notifiedRecords()).toEqual(["lead-1", "lead-2"]);
        expect(doneUpdates().map((call) => call[1][0])).toEqual(["b1", "b2"]);
        const claim = String(queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationEventBacklog"'))![0]);
        expect(claim).toContain("order by seq asc limit 1");
        expect(claim).toContain(`b.status = 'PENDING' or b."leaseExpiresAt" <= now()`);
      });

      it("shares the live per-minute budget: when it is used up, the workspace waits for the next tick", async () => {
        route({ events: [event()] });
        checkRateLimitMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 20 });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 0, failed: 0 });
        expect(checkRateLimitMock).toHaveBeenCalledWith({ key: "automation:tenant:tenant-1", limit: 1000, windowSeconds: 60 });
        expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "AutomationEventBacklog"'))).toBe(false);
      });

      it("takes turns between workspaces: 25 events from one, then the next", async () => {
        queryMock.mockImplementation(async (sql: string) => (String(sql).includes('group by b."tenantId"') ? [{ tenantId: "tenant-a" }, { tenantId: "tenant-b" }] : []));
        const claims: string[] = [];
        queryOneMock.mockImplementation(async (sql: string, params: any[]) => {
          if (!String(sql).startsWith('update "AutomationEventBacklog"')) return null;
          claims.push(params[0]);
          return event({ id: `b${claims.length}`, tenantId: params[0], actor: { id: "user-1", tenantId: params[0] }, executions: [] });
        });
        executeMock.mockResolvedValue(1);
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ maxEvents: 60, sliceSize: 25 })).toEqual({ processed: 60, failed: 0 });
        expect(claims.slice(0, 25)).toEqual(Array(25).fill("tenant-a"));
        expect(claims.slice(25, 50)).toEqual(Array(25).fill("tenant-b"));
        expect(claims.slice(50)).toEqual(Array(10).fill("tenant-a"));
      });

      it("an automation switched off meanwhile: its queued run is closed as Not run, not dropped silently", async () => {
        route({ events: [event()], automationActive: false });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        await processAutomationEventBacklog({ tenantId: "tenant-1" });
        const closed = runWrites()[0];
        expect([closed[1][0], closed[1][3], closed[1][11]]).toEqual(["run-q1", "CANCELLED", "AUTOMATION_NOT_ACTIVE"]);
        expect(notifiedRecords()).toEqual([]);
      });

      it("after a worker stopped part-way through an event, runs already finished are not run again", async () => {
        route({ events: [event()], executionStatus: "COMPLETED" });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        await processAutomationEventBacklog({ tenantId: "tenant-1" });
        expect(runWrites()).toHaveLength(0);
        expect(doneUpdates()).toHaveLength(1);
      });
    });
  });
```

Append to `tests/automation-run-errors.test.ts` (add `automationRunStatusLabel` to its import):

```ts
describe("queued runs (BE-32, owner decision 16)", () => {
  it("labels run statuses for run history", () => {
    expect(automationRunStatusLabel("QUEUED")).toBe("Queued (rate limit)");
    expect(automationRunStatusLabel("RUNNING")).toBe("Running");
    expect(automationRunStatusLabel("CANCELLED")).toBe("Not run");
    expect(automationRunStatusLabel("COMPLETED")).toBe("Completed");
  });

  it("explains why a queued run didn't run", () => {
    expect(describeAutomationRunError("AUTOMATION_NOT_ACTIVE")).toBe("Not run: the automation was switched off or archived before its turn came.");
    expect(describeAutomationRunError("MAX_EXECUTIONS_PER_RECORD")).toBe("Skipped: this record has already been through this automation the most times its settings allow.");
    expect(describeAutomationRunError("AUTOMATION_QUEUE_ABANDONED")).toBe("Stopped: the background worker was interrupted while running this too many times.");
  });
});
```

In `tests/job-registry.test.ts`: rename the test at `:32` to "classifies the twenty-four operational-automation jobs", add `"automation.processEventBacklog",` to its list, and change `expect(Object.keys(JOB_REGISTRY)).toHaveLength(40);` (`:103`) to `41`.

- [ ] **Step 2: run, expected failure**

`npx vitest run tests/automations-postgres.test.ts tests/automation-run-errors.test.ts tests/job-registry.test.ts`
- The over-limit test gets `[]` and no inserts.
- The "behind the queue" test runs the automation instead.
- The no-match test calls the limiter before matching.
- The cap query has no `status <> 'QUEUED'`.
- `processAutomationEventBacklog` and `automationRunStatusLabel` are not exported.
- The registry tests see 23 operational jobs and 40 jobs in total.

- [ ] **Step 3: implementation**

Create `migrations/0156_automation_event_backlog.sql`:

```sql
-- Phase A, A3-13 (BE-32, owner decision 16, 2026-12): automation events above a workspace's
-- per-minute limit are queued here instead of being skipped. The worker job
-- automation.processEventBacklog runs them shortly after: in the order they happened (seq) within
-- a workspace, taking turns between workspaces, from the same per-minute budget as live events.
-- One row per event; "executions" lists the QUEUED run-history row (AutomationExecution id) made
-- for each automation the event matched when it happened.
create table if not exists "AutomationEventBacklog" (
  id text primary key,
  seq bigserial not null,
  "tenantId" text not null references "Tenant"(id) on delete cascade,
  actor jsonb not null,
  "eventType" text not null,
  "entityType" text not null,
  "entityId" text not null,
  record jsonb not null,
  executions jsonb not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'PROCESSING', 'DONE')),
  attempts integer not null default 0,
  "leaseExpiresAt" timestamptz,
  "lastError" text,
  "createdAt" timestamptz not null default now(),
  "processedAt" timestamptz
);

create index if not exists "AutomationEventBacklog_waiting_idx"
  on "AutomationEventBacklog" ("tenantId", seq) where status in ('PENDING', 'PROCESSING');
create index if not exists "AutomationEventBacklog_done_idx"
  on "AutomationEventBacklog" ("processedAt") where status = 'DONE';

alter table "AutomationEventBacklog" enable row level security;
drop policy if exists "tenant_isolation_automation_event_backlog" on "AutomationEventBacklog";
create policy "tenant_isolation_automation_event_backlog" on "AutomationEventBacklog"
  for all using ("tenantId" = current_setting('app.tenant_id', true))
  with check ("tenantId" = current_setting('app.tenant_id', true));
```

In `src/lib/repositories/automations-postgres.ts`:

1. Imports: change `import { checkRateLimitWithAlert } from "@/lib/server/rate-limit";` to `import { checkRateLimit, checkRateLimitWithAlert } from "@/lib/server/rate-limit";`, and make sure `executeAsSystem` and `queryOneAsSystem` are imported from `@/lib/db/query` (A3-12 added them).
2. Replace `runAutomationsForEvent` (A3-10a version) with the following. Keep its first long comment about fire-and-forget callers. Replace the throttle comment with the one below.

```ts
// BE-32 / owner decision 16 (2026-12-03): a workspace may start at most this many automation
// events a minute. Above it the event is not skipped: it is queued, with a QUEUED run in each
// matching automation's history, and processAutomationEventBacklog runs it shortly after, in the
// order the events happened, from the same per-minute budget.
export const AUTOMATION_EVENTS_PER_MINUTE = 1000;
export const AUTOMATION_BACKLOG_LEASE_MS = 10 * 60 * 1000;
const automationRateKey = (tenantId: string) => `automation:tenant:${tenantId}`;

async function matchingAutomations(tenantId: string, eventType: string, record: Record<string, unknown>) {
  const automations = await query<any>(
    `select id, name, trigger, workflow, "isActive"
     from "AutomationV2"
     where "tenantId" = $1 and "isActive" = true and "deletedAt" is null and "publishedVersion" > 0`,
    [tenantId],
  );
  return automations.filter((automation) => triggerMatches((automation.trigger ?? {}) as Record<string, unknown>, eventType, record));
}

// The per-automation workflow-safety cap (maxExecutionsPerRecord). A queued run is waiting for its
// turn, not a run yet, so it doesn't count.
async function recordRunCapReached(tenantId: string, automation: any, entityType: string, entityId: string) {
  const workflowConfig = ((automation.workflow ?? {}) as { config?: Record<string, unknown> }).config ?? {};
  const maxExecutionsPerRecord = Math.max(1, Math.min(100, Number(workflowConfig.maxExecutionsPerRecord ?? 10)));
  const previous = await queryOne<{ count: number }>(
    `select count(*)::int as count
     from "AutomationExecution"
     where "tenantId" = $1 and "automationId" = $2 and "entityType" = $3 and "entityId" = $4 and status <> 'QUEUED'`,
    [tenantId, automation.id, entityType, entityId],
  );
  return (previous?.count ?? 0) >= maxExecutionsPerRecord;
}

export async function runAutomationsForEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>) {
  if (!user.tenantId) return [];
  // (existing comment: every call site is fire-and-forget …)
  if (!(await isFeatureEnabledForTenant(user.tenantId, "automationEnabled"))) return [];

  const matched = await matchingAutomations(user.tenantId, eventType, record);
  if (!matched.length) return [];

  // While this workspace has queued events, a new one queues behind them, so events still run in
  // the order they happened. Otherwise the per-minute budget decides.
  const backlog = await query<{ pending: boolean }>(
    `select exists (select 1 from "AutomationEventBacklog" where "tenantId" = $1 and status in ('PENDING', 'PROCESSING')) as pending`,
    [user.tenantId],
  );
  let mustQueue = backlog?.[0]?.pending === true;
  if (!mustQueue) {
    const throttle = await checkRateLimitWithAlert({
      key: automationRateKey(user.tenantId),
      limit: AUTOMATION_EVENTS_PER_MINUTE,
      windowSeconds: 60,
      tenantId: user.tenantId,
      category: "AUTOMATION",
      detail: `tenant ${user.tenantId}, event ${eventType}`,
    });
    mustQueue = !throttle.allowed;
  }
  if (mustQueue) return enqueueMatchedAutomationEvent(user, eventType, entityType, entityId, record, matched);

  const results = [];
  for (const automation of matched) {
    if (await recordRunCapReached(user.tenantId, automation, entityType, entityId)) {
      results.push({ automationId: automation.id, status: "SKIPPED", reason: "MAX_EXECUTIONS_PER_RECORD" });
      continue;
    }
    const outcome = await runAutomationInSegments({ user, automation, entityType, entityId, record, executionId: randomUUID(), context: { eventType } });
    results.push(outcome.status === "FAILED"
      ? { automationId: automation.id, status: "FAILED", error: outcome.error }
      : { automationId: automation.id, status: outcome.status });
  }
  return results;
}

// One backlog row for the event, and a QUEUED run-history row per matched automation (the ids the
// worker later runs into), in one transaction.
async function enqueueMatchedAutomationEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>, matched: any[]) {
  const executions = matched.map((automation) => ({ automationId: String(automation.id), executionId: randomUUID() }));
  const queuedAt = new Date().toISOString();
  await withTransaction(user, async (client) => {
    await execute(
      `insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', 0, now())`,
      [randomUUID(), user.tenantId, { id: user.id, tenantId: user.tenantId, name: user.name ?? null, email: user.email ?? null }, eventType, entityType, entityId, jsonbParam(record), jsonbParam(executions)],
      client,
    );
    for (const item of executions) {
      await saveAutomationExecution({
        id: item.executionId, tenantId: user.tenantId, automationId: item.automationId, entityType, entityId, status: "QUEUED",
        context: { eventType, queuedBy: "TENANT_EVENT_RATE_LIMIT", queuedAt }, log: { steps: [] }, workflow: null, startedAt: queuedAt,
      }, client);
    }
  });
  return executions.map((item) => ({ automationId: item.automationId, status: "QUEUED", reason: "TENANT_EVENT_RATE_LIMIT" }));
}

// Queues an event without trying to run it now (the smoke test; later, an import option to run
// its automations afterwards).
export async function queueAutomationEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>) {
  if (!user.tenantId) return [];
  const matched = await matchingAutomations(user.tenantId, eventType, record);
  return matched.length ? enqueueMatchedAutomationEvent(user, eventType, entityType, entityId, record, matched) : [];
}

type BacklogEvent = {
  id: string;
  tenantId: string;
  actor: TenantUser;
  eventType: string;
  entityType: string;
  entityId: string;
  record: Record<string, unknown> | null;
  executions: Array<{ automationId: string; executionId: string }> | null;
  attempts: number;
};

// Worker job automation.processEventBacklog (every 15 s). Workspaces take turns, the one waiting
// longest first: up to sliceSize events from each, round after round, until maxEvents. Each event
// first takes a slot from the workspace's per-minute budget (shared with live events); when it is
// used up the workspace waits for the next tick.
export async function processAutomationEventBacklog(options: { tenantId?: string; maxEvents?: number; sliceSize?: number } = {}) {
  const maxEvents = options.maxEvents ?? 600;
  const sliceSize = options.sliceSize ?? 25;
  const tenants = await queryAsSystem<{ tenantId: string }>(
    `select b."tenantId"
       from "AutomationEventBacklog" b
       join "Tenant" t on t.id = b."tenantId" and t.status = 'ACTIVE'
      where (b.status = 'PENDING' or (b.status = 'PROCESSING' and b."leaseExpiresAt" <= now()))${options.tenantId ? ' and b."tenantId" = $1' : ""}
      group by b."tenantId"
      order by min(b.seq) asc`,
    options.tenantId ? [options.tenantId] : [],
  );
  let active = tenants.map((row) => row.tenantId);
  let processed = 0;
  let failed = 0;
  while (active.length && processed + failed < maxEvents) {
    const stillWaiting: string[] = [];
    for (const tenantId of active) {
      let taken = 0;
      while (taken < sliceSize && processed + failed < maxEvents) {
        const budget = await checkRateLimit({ key: automationRateKey(tenantId), limit: AUTOMATION_EVENTS_PER_MINUTE, windowSeconds: 60 });
        if (!budget.allowed) break;
        const event = await claimBacklogEvent(tenantId);
        if (!event) break;
        taken += 1;
        if (await runBacklogEvent(event)) processed += 1;
        else failed += 1;
      }
      if (taken === sliceSize) stillWaiting.push(tenantId);
      if (processed + failed >= maxEvents) break;
    }
    active = stillWaiting;
  }
  return { processed, failed };
}

// Claims the workspace's OLDEST unfinished event, and only if no other worker holds it: events of
// one workspace run one at a time, in order. Two workers racing for the same row: Postgres re-checks
// the status/lease condition under the row lock, so only one update matches.
async function claimBacklogEvent(tenantId: string) {
  return queryOneAsSystem<BacklogEvent>(
    `update "AutomationEventBacklog" b
        set status = 'PROCESSING', attempts = b.attempts + 1, "leaseExpiresAt" = $2
      where b.id = (select id from "AutomationEventBacklog"
                     where "tenantId" = $1 and status in ('PENDING', 'PROCESSING')
                     order by seq asc limit 1)
        and (b.status = 'PENDING' or b."leaseExpiresAt" <= now())
      returning b.id, b."tenantId", b.actor, b."eventType", b."entityType", b."entityId", b.record, b.executions, b.attempts`,
    [tenantId, new Date(Date.now() + AUTOMATION_BACKLOG_LEASE_MS).toISOString()],
  );
}

// Runs each automation the event matched, into the QUEUED run row made when it was queued.
async function runBacklogEvent(event: BacklogEvent): Promise<boolean> {
  const user: TenantUser = { ...event.actor, tenantId: event.tenantId };
  const executions = Array.isArray(event.executions) ? event.executions : [];
  const finish = (error: string | null) => executeAsSystem(
    `update "AutomationEventBacklog" set status = 'DONE', "processedAt" = now(), "leaseExpiresAt" = null, "lastError" = $2 where id = $1`,
    [event.id, error],
  );
  if (event.attempts > AUTOMATION_QUEUE_MAX_ATTEMPTS) {
    // The worker kept stopping while running this event: close what is still queued, visibly.
    for (const item of executions) {
      await executeAsSystem(
        `update "AutomationExecution" set status = 'FAILED', "completedAt" = now(), error = 'AUTOMATION_QUEUE_ABANDONED' where id = $1 and status = 'QUEUED'`,
        [item.executionId],
      );
    }
    await finish("AUTOMATION_QUEUE_ABANDONED");
    return false;
  }
  const automationsOn = await isFeatureEnabledForTenant(event.tenantId, "automationEnabled");
  let allOk = true;
  for (const item of executions) {
    // Already run on an earlier try of this event (the worker stopped part-way through it).
    const current = await queryOneAsSystem<{ status: string }>(`select status from "AutomationExecution" where id = $1`, [item.executionId]);
    if (current && current.status !== "QUEUED") continue;
    const automation = automationsOn
      ? await queryOneAsSystem<any>(
          `select id, name, trigger, workflow, "isActive" from "AutomationV2"
            where id = $1 and "tenantId" = $2 and "isActive" = true and "deletedAt" is null and "publishedVersion" > 0`,
          [item.automationId, event.tenantId],
        )
      : null;
    const closeAs = (status: "CANCELLED" | "SKIPPED", error: string) => saveAutomationExecution({
      id: item.executionId, tenantId: event.tenantId, automationId: item.automationId, entityType: event.entityType, entityId: event.entityId,
      status, context: { closedFromQueue: true }, log: { steps: [] }, workflow: null, startedAt: new Date().toISOString(), error,
    });
    if (!automation) {
      await closeAs("CANCELLED", "AUTOMATION_NOT_ACTIVE");
      continue;
    }
    if (await recordRunCapReached(event.tenantId, automation, event.entityType, event.entityId)) {
      await closeAs("SKIPPED", "MAX_EXECUTIONS_PER_RECORD");
      continue;
    }
    const outcome = await runAutomationInSegments({
      user, automation, entityType: event.entityType, entityId: event.entityId, record: event.record ?? {},
      executionId: item.executionId, context: { eventType: event.eventType, ranFromQueue: true },
    });
    if (outcome.status === "FAILED") allOk = false;
  }
  await finish(allOk ? null : "One or more automations failed; see their run history");
  return allOk;
}
```

`src/lib/server/job-registry.ts`, in `operationalEntries` after `"automation.processDue"`:

```ts
  "automation.processEventBacklog": {
    name: "automation.processEventBacklog",
    queueClass: "operational",
    isRecurring: true,
    // "Shortly after" (owner decision 16): a queued event waits at most about 15 s beyond its turn.
    repeatMs: 15_000,
    isTenantScoped: false,
    description: "Runs automation events queued above a workspace's per-minute limit (processAutomationEventBacklog), in order, taking turns between tenants.",
  },
```

`scripts/worker.ts`: change line 26 to `import { processAutomationEventBacklog, purgeArchivedAutomations } from "@/lib/repositories/automations-postgres";`, and add after `"automation.processDue": …,`:

```ts
  "automation.processEventBacklog": () => processAutomationEventBacklog({ maxEvents: 600 }),
```

`src/lib/server/housekeeping.ts`: add to `HOUSEKEEPING_RULES` after the `TenantAppDelivery` rules:

```ts
  // A3-13: queued automation events, once run (each run is in AutomationExecution).
  { table: "AutomationEventBacklog", label: "processed automation events", where: `status = 'DONE' and "processedAt" < now() - interval '7 days'` },
```

`src/lib/automation-run-errors.ts`:

- in `describeAutomationRunError`, before `return error;`, add:

```ts
  if (error === "AUTOMATION_NOT_ACTIVE") return "Not run: the automation was switched off or archived before its turn came.";
  if (error === "MAX_EXECUTIONS_PER_RECORD") return "Skipped: this record has already been through this automation the most times its settings allow.";
  if (error.startsWith("AUTOMATION_QUEUE_ABANDONED")) return "Stopped: the background worker was interrupted while running this too many times.";
```

- and append:

```ts
// Run status as run history shows it (owner decisions 15-17: RUNNING while a run waits for a
// webhook, QUEUED while it waits for its turn above the per-minute limit).
export function automationRunStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "QUEUED": return "Queued (rate limit)";
    case "RUNNING": return "Running";
    case "WAITING": return "Waiting";
    case "COMPLETED": return "Completed";
    case "FAILED": return "Failed";
    case "CANCELLED": return "Not run";
    case "SKIPPED": return "Skipped";
    default: return String(status ?? "");
  }
}
```

`src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx`: add `automationRunStatusLabel` to the `@/lib/automation-run-errors` import, and replace the badge text `{exe.status}` with `{automationRunStatusLabel(exe.status)}`. The badge keeps its neutral colour for every status other than Completed and Failed.

- [ ] **Step 4: run, expected pass**

```
npm run db:migrate:local                       # applies 0156
npx vitest run tests/automations-postgres.test.ts tests/automation-run-errors.test.ts tests/job-registry.test.ts tests/housekeeping.test.ts
```
→ migration applied; all pass.

- [ ] **Step 5: Verify**

```
npx tsc --noEmit -p .
npm run lint:crm
npm run test
psql "$DATABASE_URL" -c '\d "AutomationEventBacklog"'   # table, both partial indexes, RLS policy
```

The worker starts the new repeatable job: `npm run worker` (or the deployed worker's log) prints `automation.processEventBacklog` among the registered jobs. A3-14 (amended) proves against Postgres that:
- an event queued behind waiting events stays queued;
- each queued event shows a QUEUED run;
- the worker runs all of them in order and empties the queue.

What workspaces notice:
- After a very large import, automation runs past the per-minute limit show as **Queued (rate limit)** in run history, and then run within about the next ten minutes for a 10,000-lead import, in import order. Nothing is skipped.
- While the queue drains, new events of that workspace (a form lead, an edit) wait behind it, so automations still happen in the order things happened. Other workspaces are not held up.
- A queued run whose automation was switched off before its turn shows "Not run" with the reason.

---
### Task A3-14: Real-database smoke test for the automation engine  (fixes: proves BE-12, BE-1, BE-3, BE-4, SEC-6, BE-5, BE-32 end to end)

> **Amended after owner decisions 3, 15 + 17 and 16:** the smoke test also proves, against Postgres:
> - **Decision 3:** a non-admin's live create is refused, and their draft is saved.
> - **Decisions 15 + 17, "wait":** a webhook step to an internal address fails without a call, the run is FAILED at that step, and the lead **keeps** the change made by the step before it.
> - **Decisions 15 + 17, "background":** the run completes and the delivery sits in `WebhookOutbox`, pointing at the run and the step. Delivering it fails at once with one logged attempt, sets the run's error, and notifies the workspace admin.
> - **Decision 16:** an event queued behind waiting events stays queued, each queued event shows a QUEUED run, and the backlog worker runs them all in order.
>
> Three other changes:
> - The smoke role becomes a real workspace admin (Admin & Settings = Full, A1-2), because only admins publish now and only admins get the delivery notification.
> - A3-10c refuses an internal webhook address at save time, so the internal-address automations are written straight to the row, as an automation saved before this release would be.
> - 28 checks instead of 16.

**Why:** The unit tests mock the database, and the bugs here are about real Postgres behaviour: aborted transactions, a `COMMIT` that is really a `ROLLBACK`, two connections racing for the same row, foreign keys to `User`. This smoke test runs the real code against local Postgres. CI runs every `scripts/*-smoke.ts` automatically.

**Files:**
- Create: `scripts/automation-engine-smoke.ts`

**Interfaces:** Consumes the exports built in A3-1…A3-13:
- `withTransaction`, `bestEffort`;
- `createAutomationForTenant`, `runAutomationsForEvent`, `processDueAutomationJobsForTenant`;
- `queueAutomationEvent` and `processAutomationEventBacklog` (A3-13);
- `processWebhookOutboxRow` (A3-10b);
- `createCommissionRuleForTenant`.

- [ ] **Step 1: write the smoke test** (it is the test; it fails until A3-1…A3-13 are done)

```ts
/**
 * Local-only real-database check for the phase-A automation engine fixes:
 *   - BE-12: a statement error swallowed inside a transaction makes withTransaction throw
 *     TRANSACTION_ROLLED_BACK (instead of "succeeding" with nothing saved); bestEffort keeps it alive;
 *   - BE-1: update steps can't name system columns; allowed and custom fields are written, and the
 *     audit row of a form-triggered run is attributed to the automation's author;
 *   - BE-3: two overlapping "process due" calls run a delayed step once; a step that keeps failing
 *     with a database error ends FAILED after three attempts; an abandoned claim is recovered;
 *   - BE-4: "calculate commission" records the partner's commission once, however often it runs;
 *   - SEC-6 / decisions 15 + 17: a "wait" webhook step to an internal address fails without being
 *     called, and the run keeps what the step before it did; a "background" one lets the run finish,
 *     is queued in WebhookOutbox, fails at once when delivered, and reaches run history and the admin;
 *   - decision 3: only workspace admins create live automations; others save drafts;
 *   - BE-32 / decision 16: events above the per-minute limit queue up and run in order.
 * Temporary tenant, removed afterwards. Run: npx tsx scripts/automation-engine-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { withTransaction } from "../src/lib/db/transaction";
import { bestEffort } from "../src/lib/db/transaction-safety";
import { createAutomationForTenant, processAutomationEventBacklog, processDueAutomationJobsForTenant, queueAutomationEvent, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { processWebhookOutboxRow } from "../src/lib/server/webhook-outbox";
import { createCommissionRuleForTenant } from "../src/lib/server/commission";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, pattern: RegExp, label: string) => {
    await assert.rejects(run, (error: any) => pattern.test(String(error?.message)), label);
    checks++;
  };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Automation engine smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const addUser = async (label: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `${label}.${id.slice(0, 8)}@smoke.invalid`, label, roleId]);
      return id;
    };
    const adminId = await addUser("Admin");
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject] = [await object("lead"), await object("opportunity")];
    const newLead = async () => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke lead', now())`, [id, tenantId, leadObject]);
      return id;
    };
    const live = (name: string, trigger: string, nodes: Array<{ id: string; data: Record<string, unknown> }>) =>
      createAutomationForTenant(admin, {
        name, trigger: { type: trigger },
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, ...nodes], edges: nodes.length ? [{ source: "trigger", target: nodes[0].id }] : [] },
      });

    // BE-12: a swallowed error inside a transaction is no longer a silent "success".
    const leadA = await newLead();
    await rejects(() => withTransaction(admin, async (tx) => {
      await tx.query(`update "Lead" set company = 'lost' where id = $1`, [leadA]);
      await tx.query("select 1/0").catch(() => undefined);
    }), /^TRANSACTION_ROLLED_BACK$/, "a transaction aborted by a swallowed error throws instead of reporting success");
    await withTransaction(admin, async (tx) => {
      await bestEffort(tx, "smoke", (c) => c!.query("select 1/0"));
      await tx.query(`update "Lead" set company = 'kept' where id = $1`, [leadA]);
    });
    check((await q(`select company from "Lead" where id = $1`, [leadA])).rows[0].company === "kept", "bestEffort contains the failure and the transaction commits");

    // BE-1: fields.
    await rejects(() => live("Bad field", "SMOKE_FIELDS_BAD", [{ id: "u", data: { type: "update_lead", updates: [{ field: "tenantId", value: randomUUID() }] } }]),
      /^AUTOMATION_FIELD_NOT_WRITABLE:Lead\.tenantId$/, "a live automation can't set a system column");
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "updatedAt") values ($1, $2, $3, 'intake_term', 'Intake term', 'TEXT', true, now())`, [randomUUID(), tenantId, leadObject]);
    const fieldsAutomation = await live("Fields", "SMOKE_FIELDS", [{ id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "Acme School" }, { field: "lead.intake_term", value: "Fall 2027" }] } }]);
    const leadB = await newLead();
    const formRun = await runAutomationsForEvent({ id: "public-form", tenantId }, "SMOKE_FIELDS", "LEAD", leadB, { id: leadB });
    check(formRun[0]?.status === "COMPLETED", "a form-triggered update run completes");
    check((await q(`select company from "Lead" where id = $1`, [leadB])).rows[0].company === "Acme School", "the allowed field is written");
    check((await q(`select "valueString" from "CustomFieldValue" where "recordId" = $1`, [leadB])).rows[0]?.valueString === "Fall 2027", "the custom field is written to CustomFieldValue");
    const audit = (await q(`select "userId", diff from "AuditLog" where "entityId" = $1 and action = 'AUTOMATION_UPDATE'`, [leadB])).rows[0];
    check(audit?.userId === adminId && audit.diff.automationId === fieldsAutomation.id && audit.diff.triggeredBy === "public-form", "the audit row is attributed to the automation's author");

    // BE-3: one run for two overlapping "process due" calls.
    const queueRow = async (automationId: string, resumeNodeId: string, extra: { status?: string; attempts?: number; lease?: boolean } = {}) => {
      const id = randomUUID();
      const leadId = await newLead();
      await q(`insert into "AutomationQueue" (id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", attempts, "leaseExpiresAt", "createdAt", "updatedAt")
               values ($1, $2, $3, $4, 'LEAD', $5, $6, $7, $8, now() - interval '1 minute', $9, $10, now(), now())`,
        [id, tenantId, adminId, automationId, leadId, JSON.stringify({ id: leadId }), JSON.stringify([resumeNodeId]), extra.status ?? "PENDING", extra.attempts ?? 0, extra.lease ? new Date(Date.now() - 60_000).toISOString() : null]);
      return id;
    };
    const queueState = async (id: string) => (await q(`select status, attempts, "lastError" from "AutomationQueue" where id = $1`, [id])).rows[0];
    const runsFor = async (queueId: string, status?: string) => Number((await q(`select count(*)::int n from "AutomationExecution" where context->>'queueId' = $1 ${status ? "and status = $2" : ""}`, status ? [queueId, status] : [queueId])).rows[0].n);
    const notifyAutomation = await live("Delayed notify", "SMOKE_NEVER", [{ id: "notify", data: { type: "notify_user", userId: adminId, title: "Smoke" } }]);
    const onceId = await queueRow(notifyAutomation.id, "notify");
    await Promise.all([processDueAutomationJobsForTenant(admin, 10), processDueAutomationJobsForTenant(admin, 10)]);
    check((await queueState(onceId)).status === "COMPLETED" && (await runsFor(onceId)) === 1, "two overlapping ticks run a delayed step once");

    // BE-3: a step that fails with a database error ends FAILED after three attempts.
    const poisonAutomation = await live("Poison", "SMOKE_NEVER", [{ id: "task", data: { type: "create_task", title: "x", ownerId: "no-such-user" } }]);
    const poisonId = await queueRow(poisonAutomation.id, "task");
    for (let tick = 1; tick <= 3; tick++) {
      await processDueAutomationJobsForTenant(admin, 10);
      const state = await queueState(poisonId);
      check(state.attempts === tick && /foreign key/i.test(String(state.lastError)), `attempt ${tick} is counted with its error`);
      await q(`update "AutomationQueue" set "runAt" = now() - interval '1 minute' where id = $1`, [poisonId]);
    }
    check((await queueState(poisonId)).status === "FAILED" && (await runsFor(poisonId, "FAILED")) === 3, "after three failures the step is FAILED, each attempt in run history");
    await processDueAutomationJobsForTenant(admin, 10);
    check((await queueState(poisonId)).attempts === 3, "a FAILED step is not picked up again");

    // BE-3: an abandoned claim (the process died mid-run) is recovered.
    const abandonedId = await queueRow(notifyAutomation.id, "notify", { status: "RUNNING", attempts: 1, lease: true });
    await processDueAutomationJobsForTenant(admin, 10);
    const recovered = await queueState(abandonedId);
    check(recovered.status === "COMPLETED" && recovered.attempts === 2, "a claim whose lease ran out is run again");

    // BE-4: the commission is recorded once.
    const partnerId = await addUser("Partner");
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", status, "updatedAt") values ($1, $2, $3, 'Smoke Partners Pvt', 'ACTIVE', now())`, [randomUUID(), tenantId, partnerId]);
    await createCommissionRuleForTenant(admin, { name: "Flat", ruleType: "FLAT", value: 5000 });
    const opportunityType = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [opportunityType, tenantId, opportunityObject]);
    const opportunityId = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", title, amount, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, 'Smoke deal', 120000, $6, now())`,
      [opportunityId, tenantId, opportunityObject, await newLead(), opportunityType, partnerId]);
    await live("Commission", "SMOKE_COMMISSION", [{ id: "c", data: { type: "calculate_commission" } }]);
    for (let run = 0; run < 2; run++) await runAutomationsForEvent(admin, "SMOKE_COMMISSION", "OPPORTUNITY", opportunityId, { id: opportunityId });
    const ledger = (await q(`select "commissionAmount", "createdBy" from "CommissionLedger" where "opportunityId" = $1 and "entryType" = 'EARNED'`, [opportunityId])).rows;
    check(ledger.length === 1 && Number(ledger[0].commissionAmount) === 5000, "the commission is recorded once, however often the automation runs");

    // Owner decision 3: only workspace admins make an automation live; others save drafts.
    const editorRoleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Editor', '{"recordAccess":"ALL","modules":{"automations":"full","integrations":"full"}}', now())`, [editorRoleId, tenantId]);
    const editorId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Editor', 'x', $4, now())`, [editorId, tenantId, `editor.${editorId.slice(0, 8)}@smoke.invalid`, editorRoleId]);
    const editor = { id: editorId, tenantId, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { automations: "full", integrations: "full" } } } } as any;
    const editorWorkflow = { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] };
    await rejects(() => createAutomationForTenant(editor, { name: "Editor live", trigger: { type: "SMOKE_EDITOR" }, workflow: editorWorkflow }),
      /^AUTOMATION_PUBLISH_FORBIDDEN$/, "a non-admin can't create a live automation");
    const editorDraft: any = await createAutomationForTenant(editor, { name: "Editor draft", asDraft: true, trigger: { type: "SMOKE_EDITOR" }, workflow: editorWorkflow });
    check(editorDraft?.isActive === false && Number(editorDraft.publishedVersion) === 0, "…but can save a draft");

    // An automation saved before this release can hold a webhook address the save-time check now
    // refuses (A3-10c); such a workflow is written straight to the row. Steps run one after another.
    const liveWithRawWorkflow = async (name: string, trigger: string, nodes: Array<{ id: string; data: Record<string, unknown> }>) => {
      const automation: any = await live(name, trigger, []);
      const edges = nodes.map((node, index) => ({ source: index === 0 ? "trigger" : nodes[index - 1].id, target: node.id }));
      await q(`update "AutomationV2" set workflow = $1 where id = $2`, [JSON.stringify({ nodes: [{ id: "trigger", data: { type: "trigger" } }, ...nodes], edges }), automation.id]);
      return automation;
    };

    // SEC-6 and decisions 15 + 17, "wait for the response": an internal address is refused without
    // being called; the run stops at that step and keeps what the step before it did.
    await liveWithRawWorkflow("Internal hook", "SMOKE_HOOK", [
      { id: "before", data: { type: "update_lead", updates: [{ field: "company", value: "Kept before the hook" }] } },
      { id: "w", data: { type: "webhook", url: "http://127.0.0.1:9/collect", method: "POST" } },
      { id: "after", data: { type: "update_lead", updates: [{ field: "company", value: "Never written" }] } },
    ]);
    const hookLead = await newLead();
    const hookRun = await runAutomationsForEvent(admin, "SMOKE_HOOK", "LEAD", hookLead, { id: hookLead });
    check(hookRun[0]?.status === "FAILED" && hookRun[0]?.error === "AUTOMATION_WEBHOOK_UNSAFE_URL", "a webhook step to an internal address fails without being called");
    check((await q(`select company from "Lead" where id = $1`, [hookLead])).rows[0].company === "Kept before the hook", "the change made before the failing webhook is kept (no rollback)");
    const hookRuns = (await q(`select status, "executionLog" from "AutomationExecution" where "entityId" = $1`, [hookLead])).rows;
    const lastStep = hookRuns[0]?.executionLog?.steps?.at(-1);
    check(hookRuns.length === 1 && hookRuns[0].status === "FAILED" && lastStep?.node === "w" && lastStep?.status === "FAILED", "one run row, FAILED at the webhook step");

    // Decisions 15 + 17, "send in the background": the run carries on; the outbox worker tries the
    // delivery; its final failure reaches run history and the workspace admin.
    await liveWithRawWorkflow("Background hook", "SMOKE_BG_HOOK", [
      { id: "w", data: { type: "webhook", url: "http://127.0.0.1:9/collect", method: "POST", deliveryMode: "background" } },
      { id: "after", data: { type: "update_lead", updates: [{ field: "company", value: "Ran after the queued hook" }] } },
    ]);
    const bgLead = await newLead();
    const bgRun = await runAutomationsForEvent(admin, "SMOKE_BG_HOOK", "LEAD", bgLead, { id: bgLead });
    check(bgRun[0]?.status === "COMPLETED" && (await q(`select company from "Lead" where id = $1`, [bgLead])).rows[0].company === "Ran after the queued hook",
      "a background webhook doesn't hold up the run");
    const bgExecution = (await q(`select id from "AutomationExecution" where "entityId" = $1`, [bgLead])).rows[0];
    const delivery = (await q(`select id, status, "automationNodeId" from "WebhookOutbox" where "automationExecutionId" = $1`, [bgExecution.id])).rows[0];
    check(delivery?.status === "PENDING" && delivery.automationNodeId === "w", "the delivery waits in the outbox, pointing back at the run and step");
    await processWebhookOutboxRow(delivery.id);
    const deliveryAfter = (await q(`select status, "retryCount", "attemptLog" from "WebhookOutbox" where id = $1`, [delivery.id])).rows[0];
    check(deliveryAfter.status === "FAILED" && deliveryAfter.retryCount === 1 && deliveryAfter.attemptLog[0]?.result === "AUTOMATION_WEBHOOK_UNSAFE_URL",
      "a refused address fails at once, and the try is logged");
    const runError = (await q(`select error from "AutomationExecution" where id = $1`, [bgExecution.id])).rows[0].error;
    const adminNotices = (await q(`select count(*)::int n from "Notification" where "userId" = $1 and data->>'type' = 'automations.webhookDeliveryFailed'`, [adminId])).rows[0].n;
    check(runError === "AUTOMATION_WEBHOOK_DELIVERY_FAILED:1:AUTOMATION_WEBHOOK_UNSAFE_URL" && adminNotices === 1, "run history shows the failed delivery and the workspace admin is notified");

    // BE-32 / decision 16: events above the limit queue up and run shortly after, in order. (Without
    // Redis the per-minute limit never trips, so the first events are queued directly.)
    await live("Backlog", "SMOKE_BACKLOG", [{ id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "Ran from the queue" }] } }]);
    const backlogLeads = [await newLead(), await newLead(), await newLead()];
    for (const leadId of backlogLeads.slice(0, 2)) await queueAutomationEvent(admin, "SMOKE_BACKLOG", "LEAD", leadId, { id: leadId });
    const behind = await runAutomationsForEvent(admin, "SMOKE_BACKLOG", "LEAD", backlogLeads[2], { id: backlogLeads[2] });
    check(behind[0]?.status === "QUEUED", "while events are queued, a new event queues behind them");
    const queuedRuns = (await q(`select count(*)::int n from "AutomationExecution" where "entityId" = any($1::text[]) and status = 'QUEUED'`, [backlogLeads])).rows[0].n;
    check(queuedRuns === 3, "each queued event shows a QUEUED run in the automation's history");
    const drained = await processAutomationEventBacklog({ tenantId });
    const ranInOrder = (await q(`select "entityId", status from "AutomationExecution" where "entityId" = any($1::text[]) order by "completedAt" asc`, [backlogLeads])).rows;
    check(drained.processed === 3 && ranInOrder.every((row) => row.status === "COMPLETED") && ranInOrder.map((row) => row.entityId).join() === backlogLeads.join(),
      "the worker runs every queued event, in the order they happened");
    const stillQueued = (await q(`select count(*)::int n from "AutomationEventBacklog" where "tenantId" = $1 and status <> 'DONE'`, [tenantId])).rows[0].n;
    const updatedLeads = (await q(`select count(*)::int n from "Lead" where id = any($1::text[]) and company = 'Ran from the queue'`, [backlogLeads])).rows[0].n;
    check(stillQueued === 0 && updatedLeads === 3, "the queue is empty and every lead got the automation");

    console.log(`automation-engine-smoke: ${checks} checks passed`);
  } finally {
    // The commission ledger is append-only (a trigger blocks deletes): removed over the direct
    // connection with triggers skipped, as archive-items-smoke does.
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      await direct.query(`delete from "CommissionLedger" where "tenantId" = $1`, [tenantId]);
      await direct.query("commit");
    } finally {
      await direct.end();
    }
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```

> Executor notes: (1) `createCommissionRuleForTenant`'s input type is `CommissionRuleInput` (`commission.ts:16-27`); if it requires more fields at run time, add them. (2) If `"Opportunity"` or `"Lead"` has another NOT NULL column without a default on your schema, copy the insert from `scripts/activity-scope-smoke.ts:90,100`. (3) `Notification.userId` must be a real user — that's why the notify step names `adminId`.
>
> (4) The webhook checks need no network. `127.0.0.1` is refused by the SSRF guard before any call, in both modes, so the background delivery's first try is final (a refused address is never retried).
>
> (5) Without `REDIS_URL` the per-minute limit never trips, which is why the backlog checks queue their first events with `queueAutomationEvent`. With Redis set, the fresh tenant is far below 1,000 events a minute either way.
>
> (6) The backlog worker joins `"Tenant"` on `status = 'ACTIVE'`. The smoke tenant gets the column's default (`'ACTIVE'`, `base-schema.sql:2130`).

- [ ] **Step 2: run, expected failure (only if run before A3-1…A3-13, including A3-10a–c)** — e.g. `Cannot find module '../src/lib/db/transaction-safety'`, or the first check fails because `withTransaction` resolves.

- [ ] **Step 3: implementation** — none; this task only adds the test.

- [ ] **Step 4: run, expected pass**

```
npm run db:migrate:local
npx tsx scripts/automation-engine-smoke.ts
```
→ `automation-engine-smoke: 28 checks passed`, exit code 0.

- [ ] **Step 5: Verify (whole section)**

```
npx tsc --noEmit -p .                 # no errors
npm run lint:crm                      # no new warnings
npm run test                          # all green
for f in scripts/automation-engine-smoke.ts scripts/automation-drafts-smoke.ts scripts/archive-items-smoke.ts scripts/archive-owner-smoke.ts scripts/module-switches-smoke.ts scripts/session-revocation-smoke.ts; do npx tsx "$f" || echo "FAILED: $f"; done   # each prints "... checks passed", no FAILED lines
npx tsx scripts/automation-workflow-audit.ts     # report prints, exit 0
psql "$DATABASE_URL" -c "select count(*) from \"Tenant\" where name = 'Automation engine smoke'"   # 0 (cleaned up)
```

---
## Decisions

> **Amended after owner decisions 3, 12–17 (answered 2026-12-03):** every question this section asked has been answered. They are recorded below, with the global decision numbers from `PHASE_A_STOP_SHIP_PLAN.md` §5, instead of the open questions D1–D7. The section's old D4/D6 (webhook failure and outbox) are global decisions 15 + 17, its old D5 (events above the limit) is decision 16, and its old D7 (who may publish) is decision 3; all four are answered and removed as questions. Two new questions (N1, N2) came out of the amendments.

### Answered

| Section question | Global # | Answer | Where |
|---|---|---|---|
| D1 — who may add or change webhook and app-action steps | 12 | Admins and Integrations = Full. With decision 3 only admins can make any workflow live, and every admin has integrations access, so no separate check is built | A3-11 |
| D2 — existing automations that will start failing | 13 | Report only (`automation-workflow-audit.ts` without `--deactivate-invalid`) | A3-5 |
| D3 — when a partner commission is "already recorded" | 14 | Once per opportunity and partner; again only after a full reversal | A3-8 |
| D4 + D6 — what a failing webhook does; moving the call out of the transaction | 15 + 17 | **Per-step choice, in phase A.** "Wait for the response" (default, and every existing step): inline call, 10 s, no redirects, made with no transaction open; on failure the run stops at that step and **keeps** what earlier steps did. "Send in the background": queued in the outbox, retried (5 tries over about an hour), final failure in run history and to admins | A3-10a, A3-10b, A3-10c |
| D5 — events above 1,000 a minute | 16 | **Queue the overflow in phase A**; it runs shortly after, in order, and nothing is skipped | A3-13 |
| D7 — who may publish automations | 3 | **Workspace admins only** (Admin & Settings = Full); others build drafts | A3-11 |

### Still open

**N1 — Journeys under "admins only publish" (decision 3).** A journey's workflow is an automation. Launching, resuming and restoring a version (`marketing-journeys.ts:156,224`) switch that automation on or change its workflow, and its steps are published in the automation builder. With A3-11 as written, all of these now need a workspace admin, even for a role with Journeys "manage".
- (a) Same rule: admins only, as planned. A journey messages its whole audience, which is the same risk as an automation.
- (b) Journeys keep their own permission: a role with Journeys "manage" may launch, resume and restore journey automations. This needs `marketing-journeys.ts` to pass a "journey" flag that A3-11 accepts, and the builder publish route to recognise journey-owned automations (about half a day).
- **Recommendation: (a)** for launch. Also map `AUTOMATION_PUBLISH_FORBIDDEN` to a 403 with A3-11's message in the journey routes, which today would answer 500. That is a one-line change per route, to do alongside A3-11 if (a) is confirmed.

**N2 — A "wait" webhook inside "Run another automation" (A3-10a).** A sub-automation runs inside its parent's step and transaction, so its "wait" webhook is called in place. That holds the parent's transaction (one pooled connection and its row locks) open for up to 10 s. The outcome for the customer is unchanged: on failure the run stops and the earlier steps are kept.
- (a) Accept for phase A, as planned. It is rare, capped at 10 s, and the same as every webhook today, minus the minutes-long hang.
- (b) Refuse at publish a "Run another automation" step whose target has a "wait" webhook (the target can change later, so this check is never complete).
- (c) Let pauses travel up through nested runs (about a day; phase B).
- **Recommendation: (a).** Revisit with (c) if a customer builds such chains.

## Risks / notes for the executor

> **Amended after owner decisions 3, 15 + 17 and 16:** deploy order, cross-section effects, the outbox and backlog risks, the connection-pressure note and the test-file note are updated below.

- **Deploy order:**
  1. Run A3-5's report on production.
  2. Apply migrations **0154, 0155, 0156**.
  3. Deploy the code to **web and worker together**.

  Every migration is additive, so old code ignores the new columns and table:
  - A3-12's claim reads `"leaseExpiresAt"`;
  - A3-10b writes and reads the new `WebhookOutbox` columns;
  - the new worker job (`automation.processEventBacklog`) reads `AutomationEventBacklog`.

  Ship A3-6 only together with A3-7…A3-9, and A3-10a, A3-10b and A3-10c together.
- **Cross-section effects (for the coordinator):**
  - **A6-2a must come before A3-10a.** It has no dependencies of its own.
  - **A6-2c's allow-list:** `automations-postgres.ts` no longer has a bare `fetch(` after A3-10a, so remove its entry (it was "count: 1, guarded inline by A3-10"). `webhook-outbox.ts` keeps its count of 2: the subscription paths are unchanged, and the automation path calls `safeOutboundFetch`.
  - **A4-13** edits the due-row select in `processDueAutomationJobsInternal` and `processWebhookOutbox`. Apply its `Tenant` join to A3-12's `select id from "AutomationQueue" …` (A3-10a keeps that select unchanged) and to `processWebhookOutbox`'s due select (A3-10b changes only the loop body). A3-13's backlog worker already joins `Tenant` on `status = 'ACTIVE'`.
  - **Global §4 and §7:**
    - "Only admins or Integrations = Full can add webhook steps" becomes "only workspace admins can publish automations";
    - the webhook outbox and the queueing of events above the limit move from "Not in phase A" into A3;
    - the global migration list gains 0155 and 0156 for A3.
- **Long suspensions (A4-13, decision 22b):** A4-13's amendment cancels `AutomationQueue` and `WebhookOutbox` rows that are more than 7 days overdue when a long-suspended workspace is reactivated. A3-13's overflow queue is its own table, `AutomationEventBacklog`, so **A4-13's cut-off must include it**: on reactivation, mark that workspace's PENDING/PROCESSING backlog rows older than 7 days DONE (`"lastError" = 'Cancelled: workspace was suspended'`) and close their QUEUED `AutomationExecution` rows as `CANCELLED`. Background-webhook rows (A3-10b) are already covered, because they live in `WebhookOutbox`.
- **Outbox delivery is at least once.**
  - A background delivery whose worker dies after the HTTP call but before it records the result is sent again when its lease (5 min) runs out.
  - A "wait" call on a resumed delayed step is repeated if the worker dies during the call.
  - Both carry the same `x-webhook-id` every time; tell customers who receive webhooks to drop repeats by that header.
- **A run interrupted between segments.** A run that crashed while waiting for a "wait" webhook keeps its earlier, committed steps and stays **Running** in run history:
  - a run from a live event or an enrolment is not resumed (follow-up: a sweep that closes RUNNING rows older than an hour as FAILED "interrupted");
  - a delayed-step resume is resumed from its checkpoint by A3-12's lease recovery.
- **Events queued by the limit are run with the record as it was when the event happened** (as live events are). A record deleted in between is still run against, and the steps that look the record up skip it, as today.
- **The per-minute limit needs Redis.** Without `REDIS_URL` `checkRateLimit` always allows, so nothing ever queues. Production has Redis (BullMQ needs it). Each backlog event takes one slot from the same budget as live events, so a workspace stays at 1,000 a minute in total. A denied check (and a check that finds the queue empty at the end of a slice) also takes a slot; that error is within one slice (25) per tick.
- **Backlog order is per workspace, across all automations.** One slow event, for example a "wait" webhook that takes 10 s, holds up that workspace's later queued events, by design (order), but never other workspaces'. With a 15 s tick and 600 events a tick, a 10,000-event import drains in about 10 minutes when its automations are quick.
- **Run actor (A3-3 `resolveAutomationActor`).** Runs triggered by public forms (`"public-form"`), provider webhooks and SLA timers (`"system"`) or the worker fallback (`"automation-worker"`) have no real user. `AuditLog.userId`, `CommissionLedger.createdBy`, `GamificationPointsLedger.createdBy`, `Task.createdBy` and `Activity.createdBy` all reference `"User"`. The new writes use the resolver. Queued events keep the original actor (`AutomationEventBacklog.actor`), so this behaves the same.

  **Pre-existing, not fixed here:** `create_task`, `add_activity`, `apply_task_playbook` and `add_opportunity` still insert `createdBy = user.id`, so under those users they fail (now loudly, with A3-6). The follow-up is one line each: `const actor = await resolveAutomationActor(user, automationId, client)`, then use `actor.id`. Recommended to fold into A3-3 if time allows.
- **Same-connection gaps that remain:**
  - `add_to_list`/`remove_from_list`, all `cases.*` steps, `escalate_case`'s notification and `call_app_action` call other repositories without the run's client. They run on another connection, can't see the run's uncommitted changes, and commit even if the run later fails. This is the same class as BE-2 (form submissions, section A2).
  - A3-7's `distributeRecord(…, { tx: client, afterCommit })` is reused by the BE-2 fix.
  - The background webhook row is on the run's client (A3-10b), so it is not in this list.
- **Field permissions not applied.** Automation updates don't go through `updateLeadForTenant`/`updateOpportunityForTenant`. So per-role read-only and hidden field rules, and the `LEAD_UPDATED` side effects (webhooks, NBA refresh, report rollups), don't run for automation changes, the same as today. Routing through the repositories needs them to accept a client and an "automation" actor; phase B. Also, `assign_owner`/`ownerId` values aren't checked to be users of the same workspace.
- **Points can be awarded twice** if a run repeats (a retried delayed step), unless the workspace sets the gamification anti-gaming "duplicate event window". Suggest that customers using "Award points" set it (for example 1,440 minutes); a per-run idempotency key is phase B.
- **Module checks read through RLS.** `isModuleEnabledForTenant` (the distribution step, the gamification and payouts checks, and the Automations check for background deliveries and queued events) reads without a client. That is fine while `ENFORCE_TENANT_RLS` is off, which it is everywhere today. If it is ever switched on, worker paths have no ambient tenant and these checks would read "disabled", so steps and deliveries would skip or cancel. Follow-up: a system read for module state in worker paths.
- **SSRF:** automation webhooks now go through A6-2a's `safeOutboundFetch` in both modes, including DNS pinning after decision 30. `call_app_action` → `invokeAppAction` is moved onto the same helper by A6-2b. With decision 3, only admins can make either live.
- **Webhook "Body (JSON)" field** in the builder (`step-settings-dialog.tsx:794-797`) is saved but never used by the engine, which always sends `{ entityType, entityId, record }`. Unchanged here; follow-up: hide the field or support templated bodies.
- **Connection pressure:** a top-level "wait" webhook no longer holds a database connection during the call. The only exception is a "wait" webhook inside "Run another automation" (decision N2), at most 10 s. The ops suggestion stands for whoever owns deploy config: set `idle_in_transaction_session_timeout = '60s'` on the app role.
- **Test file growth:** `tests/automations-postgres.test.ts` gains top-level mocks for distribution, commission, gamification, badges, `automation-webhook`, `webhook-outbox`, the outbound guard and rate-limit, plus `jsonbParam` on the db mock. Keep each new mock's reset in the top-level `beforeEach`, or later tests inherit `mockResolvedValueOnce` leftovers. A3-10a's tests override the `withTransaction` mock and restore it in `afterEach`.
- **Line numbers** in this section are from 2026-12-03. The webhook branch moved by about 5 lines after the phone-format change, so the amended tasks quote the re-read numbers. A3-3…A3-13 all edit `automations-postgres.ts`, so later tasks should find code by the quoted text, not the numbers.
- **No git steps** anywhere: the owner commits.
