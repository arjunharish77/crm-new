# P3 WP-3M (reduced): safe CSV/API import into existing CRM records, with the do-not-contact flags (report)

**Date:** 14 December 2026. **Scope:** P3_PLAN WP-3M as reduced by owner decision **P3-Q16 (c)**: campaigns go only to existing CRM records, so there are no external recipients. The external-recipient registry, recipient lists, consent-evidence columns, attestation, history linking and the API batch-add of §6.13 are **out of scope**. What remains is making the CRM's own lead import, lead API and website push carry the four do-not-contact flags safely. Those flags come from the P2 owner decision "simple do-not-contact flags" (P2 LEDGER, last entries; `docs/communications-p2/reports/DNC-FLAGS-REPORT.md`): Do not Email / Call / SMS / WhatsApp, default false because website leads arrive with consent, and Do not Email is set automatically for a suppressed address.

**State:**
- **Implemented and tested locally.** The tests were unit and route tests, plus a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes, run as 3 runs (the last 2 passed). The cluster was removed afterwards, and the generated database/role count was 0:0.
- **Not** reviewed, committed, applied to the normal dev database, deployed or production-activated. Nothing sends: no send path was touched.
- No git write, no `npm install`, no AWS, VPS, Docker or Redis.
- **Not touched:**
  - `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`;
  - `comm-senders.ts`, `comm-send-intent.ts` (WP-3J), `communications.ts` and the automation/journey files (WP-3N), the WP-3L files;
  - `job-registry.ts`, `scripts/worker.ts`;
  - the LEDGER and HANDOFF files.

## 1. The rules (one module, used everywhere)

The rules live in `src/lib/contact-flag-intake.ts`, which has no server imports. The import screen, the import worker, the API routes and the tests all share it.

| Rule | Behaviour |
|---|---|
| Accepted CSV values | `true`/`false`, `yes`/`no`, `1`/`0`, in any case, with surrounding spaces ignored. A parsed JSON boolean, or the numbers 1/0, are also accepted. |
| Accepted API values | JSON booleans only. `null` or an omitted field counts as blank. A string such as `"yes"` is refused (400): words are for files. |
| Any other value | Fails **that row**. The reason names the column, the rejected value (first 40 characters) and the accepted values. Nothing is written for the row. |
| Blank cell | Leaves the flag unchanged on an update, and false on a create. |
| No edit permission | The cell is **skipped with a reason** and the rest of the row is imported. A skipped cell is ignored completely, so even an unaccepted value in it doesn't fail the row. |
| Intake only adds restrictions | `true` turns a flag on. `false` never clears a flag that is already on (outcome `KEPT_ON`). Turning a flag off stays with the do-not-contact action: the lead card or bulk "Do not contact", which also resets the person's unsubscribe (P2). |

Each flag gets one of these outcomes: `SET`, `ALREADY_ON`, `OFF`, `KEPT_ON` or `NOT_EDITABLE`.

**Writer:** `src/lib/server/contact-flag-intake.ts` `applyFlagIntakeToLead`. It runs in the caller's transaction, locks the row, turns flags on and writes one append-only `LeadContactFlagChange` row per flag turned on.

**History without a migration:** 0197's source list has no IMPORT or API value, so:
- an import writes `BULK` with actor = the importer, `sourceRef` `import:<job>` and `batchId` = the job;
- the API and the website push write `USER` with actor = the key's creator, the signed-in user or the inbound webhook's actor, and `sourceRef` `api-key:<key>`, `api:leads` or `inbound-webhook`.

`flagChangeLabel` turns these into card labels such as "Imported from a CSV file" and "Sent with the lead by your website (inbound webhook)". The card receives only the reference's kind, never the job or key id.

## 2. What was built

### 2.1 Lead CSV import (spec 1, 3, 5)

**Mapping:** the four flags are mappable targets in Settings › Integrations › Import CSV, under `IMPORT_FIELDS.LEAD`. The existing auto-match maps a header such as "Do not Email". The downloadable template lists them.

**Worker** (`processImportJob` in `crm.ts`), for each row:
1. Take the flag cells out of the mapped payload, so they never reach the ordinary columns.
2. Validate them against the importer's leads field permissions (`fieldPermissionMap`; the importer is reloaded with their role and permission templates).
3. Then run the existing duplicate logic:

| Duplicate mode | What happens |
|---|---|
| **Create (no match)** | `createLeadForTenant(..., { contactFlags })`. Inside the insert transaction, the existing suppressed-address rule runs first (P2 Q3), then the intake. A suppressed lead's `false` cell is reported `KEPT_ON`, and both appear in the report. |
| **Update duplicates** | `updateImportedRecord(..., intake)`. In the same transaction, the suppressed-address rule runs (it is now also applied to an imported lead that is *updated*), then the intake. Merging keeps the stricter value. The flags turned on are added to the update's AuditLog diff. |
| **Skip duplicates** | Unchanged: nothing is written. The report says "Its do-not-contact values were not applied (the row was skipped)". |
| Ambiguous match | The existing rule is kept: exact email, first match. |

**Preview:** an unaccepted value counts as a failing row, with the reason. Skipped cells are counted in `flagCellsSkipped`, and the first 10 are listed (`sampleWarnings`) in the dialog.

### 2.2 Lead API and website push (spec 2)

| Endpoint | Who may set the flags | History |
|---|---|---|
| `POST /api/leads` (session) | The user's leads field permissions | USER, `api:leads` |
| `PATCH /api/leads/{id}` (session) | The same. Only turns flags on; `false` on a flag that is on gives `KEPT_ON`. Clearing is `PUT /api/leads/{id}/contact-flags` | USER, `api:leads` |
| `POST /api/v1/leads` (API key) | **The key's scope** (`apiKeyFlagAccess`): `leads: "full"`, or an object scope with `create` (or `update`). An object scope can withhold the flags with `"contactFlags": false`; each sent flag is then reported `NOT_EDITABLE`. The strict zod schema now has the four fields, and a non-boolean gets "doNotX must be true or false" | USER (the key's creator), `api-key:<id>` |
| `POST /api/v1/leads-with-opportunity` | Same, for the `lead` object | same |
| `POST /api/integrations/inbound/leads/{tenantId}` (signed website push) | All four. The signed webhook is a workspace credential set up by an admin. A non-boolean value is a `VALIDATION` rejection (the event is logged REJECTED) | USER (the webhook's actor), `inbound-webhook` |

**Response:** when any flag was sent, the response adds `contactFlagResults`, for example `{ "doNotEmail": "SET", "doNotSms": "NOT_EDITABLE" }`. With no flags, the response is unchanged. Idempotency hashes include the flags.

**Docs:** `docs/CRM_CREATE_API.md` documents the fields, the scope rule and the results.

### 2.3 Downloadable import report (spec 4)

**Storage:** migration **0203** adds `"ImportJob"."report"`:
- jsonb, nullable, no default, so there is no table rewrite;
- a shape check refuses a malformed value;
- the column is idempotent and is added by the non-superuser owner.

The report is compact: `[row, outcome C/U/S/F, record id, reason, notes]` per row, plus `gaps` and `processedUntil`. It holds **no row data**: row numbers, record ids, reasons and notes only. Stored values stay raw.

**Endpoint:** `GET /api/integrations/csv/jobs/{id}/report`, admins only like the other import job routes. It returns CSV with header `Row, Outcome, Record ID, Reason, Notes`, CRLF line ends, `no-store`, `nosniff` and attachment disposition. **Every cell goes through `csvQuotedCell`** (`csv-safe.ts`).

**Every row is listed.** Besides Created / Updated / Skipped / Failed:
- "Not processed" for rows after a cancel or stop;
- "Not recorded" for rows a resumed run couldn't account for;
- for imports from before this change: their failures, with the rest marked "Not recorded".

**UI:** a "Report" button on finished jobs in Recent Imports.

**While an import runs:** the counts and resume point are still saved every 25 rows. The growing report is saved only every 500 rows (`IMPORT_REPORT_SAVE_ROWS`); in between, the SQL keeps the saved copy, so a 50,000-row import doesn't rewrite it 2,000 times. If a run stops between saves, the rows from the last report save to the resume point become a recorded gap. `failStaleImportJob` also keeps the partial report.

**Not in the jobs list:** the jobs list (`IMPORT_JOB_COLUMNS`) doesn't carry the report.

### 2.4 Auto-flag on import and API create (spec 5)

The suppressed-address rule (`applySuppressedAddressToLead`) already ran in `createLeadForTenant`, which serves imports and API creates.

**Verified:**
- unit tests;
- natively, in both RLS modes: an imported lead whose address is on the suppression list got Do not Email (SUPPRESSED_ADDRESS, SYSTEM, `suppression:<id>`), and an API create with that address in mixed case with spaces got it too, alongside the requested flag.

**Added:** an imported lead matched by **Update duplicates** now gets the rule too. Previously, the import update path never ran it.

### 2.5 Opportunity import (spec 6): flags go to the linked lead

**Choice:** apply to the linked lead, not ignore. The opportunity import already requires `leadId`, so the lead is explicit. The columns appear as "Do not Email (linked lead)" and so on.

**Rules:** the same rules apply, using the importer's **leads** field permissions (as the P2 bulk action does). They are applied after the opportunity row is written, for both a create and an Update-duplicates match. The history goes through the opportunity (`viaEntityType` OPPORTUNITY). An unaccepted value fails the row before the opportunity is written.

**No linked lead:** the opportunity is imported, and the report says the flags were not applied.

**Activities:** flag columns can't be chosen for activity imports. If they appear anyway, they are ignored with a note.

**Limit:** the linked-lead write is its own transaction after the opportunity's. If it failed, the opportunity would stay and the row would be reported failed.

### 2.6 Found and fixed: P3M-F1, the import worker under `ENFORCE_TENANT_RLS=true`

**The bug:** `processImportJob` runs in the worker with **no tenant context**. With row security enforced, every query without an explicit client ran on the restricted login with an empty workspace:
- the duplicate lookup found nothing, so Skip/Update duplicates silently created duplicates;
- the mapping write did nothing;
- the final status update returned no row, so the job stayed PROCESSING until the lease ran out and was then re-run, creating rows again.

This predates WP-3M. The native check found it.

**Fix:** after the claim (which stays a system query), the rest of the job runs in `runWithTenantContext` for the job's own workspace, user and role (`processClaimedImportJob`). The RLS=true pass of the native check proves duplicates are found and the job completes.

## 3. Judgement calls (for review)

1. **Intake never clears a flag** (import, API, PATCH, website push). This is the literal "merge keeps the stricter value", applied to every intake. It stops a stale CSV or integration from re-enabling contact. Clearing remains the audited do-not-contact action, which also resets the person's unsubscribe.
2. **Skip duplicates applies no flags.** This keeps Skip's meaning: no change to existing records, and no approval needed. The report flags each such row, so an admin can re-run with Update duplicates (which needs approval) or use bulk "Do not contact".
3. **Invalid value fails the row; no permission skips the cell.** This follows the brief's wording. The permission check comes first, so a field the importer can't edit never fails a row.
4. **API keys: the scope decides.** Key actors carry no role, so field-level permissions don't apply to any key-written field. The key's `leads` scope is used, with an opt-out `contactFlags: false`, which has no UI switch yet: the keys page only creates `full` / `read`.
5. **The signed inbound webhook may set all four.** It is a workspace credential configured by an admin, and the DATA_PLATFORM module gate stays.
6. **No new flag sources.** History rows use `BULK`/`USER` plus a `sourceRef` convention instead of changing 0197's check constraint.
7. **Migration 0203 is needed.** Storing a per-row report in `errors`/`stats` would put it in every poll of the jobs list (50 jobs), and `progress` is the resume state. A nullable column is metadata-only.
8. **Session PATCH reports `contactFlagResults`** in the lead response. The UI never sends flags through PATCH; the contextual forms send only mapped fields.

## 4. Release notes

- **Order:** apply **0203 before the new CRM image**. The image writes `report` when an import finishes or is marked failed; without the column, the final update fails and the job is retried. The old image ignores the column.
- **Grants (B2-6):** none new. The table-level grants on `ImportJob` cover the column. The restricted runtime login already needs SELECT/INSERT on `LeadContactFlagChange` (from the P2 do-not-contact work).
- **Behaviour change** from P3M-F1: imports now run in their workspace's context, so with `ENFORCE_TENANT_RLS=true` they use the restricted login for their writes. This is the intended model.

## 5. Tests and evidence

Logs are in the session scratchpad, files `p3m-*.log`.

| Check | Result |
|---|---|
| New tests (4 files, 71 tests) | `tests/wp3m-contact-flag-intake.test.ts` (parsing, blank semantics, permission skips, merge-keeps-true, API fields, key scope, labels, the writer) · `tests/wp3m-import-report.test.ts` (CSV safety, gaps, not processed, legacy jobs, route headers/404/403) · `tests/wp3m-import-flags.test.ts` (worker: create, invalid row, permission skips, suppressed address, Skip, Update merge + audit diff + auto-flag on update, opportunity → linked lead, stored report, report save cadence, preview) · `tests/wp3m-lead-api-flags.test.ts` (session POST/PATCH, v1 leads incl. withheld scope and strict schema, leads-with-opportunity, inbound validation and capture). All pass. With `import-governance` and `log-redaction-guard`: 95/95 (`p3m-vitest-final.log`) |
| Related and existing suites | 32 files, **485/485** (`p3m-vitest-related-2.log`): `import-governance`, `inbound-webhooks`, `api-key*`, `csv-safe`, `dnc-*`, `leads-crud`, `leads-postgres`, `lead-atomic-writes`, `duplicate-rules`, `module-gate-audit`, `data-platform-module-gate`, `legacy-routes`, `log-redaction-guard`, `log-redaction` and others |
| Native check `scripts/wp3m-import-native-check.ts` | **PASS, 16 checks, both RLS modes** (`p3m-native-2.log`, final `p3m-native-3.log`). The first run (`p3m-native-1.log`) passed RLS=false and found P3M-F1 in RLS=true. Disposable PG 16.14 under the scratchpad `p3m-pg`, 127.0.0.1:55791, `unix_socket_directories=''`, scram for TCP. The chain below 0203 was bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js` (URLs explicit and asserted: loopback, guarded port, generated database) and hardened (HARDENED). 0203 was applied by the non-superuser owner: still HARDENED, check 20 ok, skipped on a rerun, idempotent file, shape check refuses bad values. The RLS=true pass asserts `current_user` is the restricted login. Generated DB/role count 0:0. No password in any log. The cluster was stopped and deleted, and the port is free |
| `npx tsc --noEmit -p .` | No error in any file of this change (`p3m-tsc-2.log`). Errors remain only in other agents' in-progress files: `comm-email-reports.ts` and `tests/automation-engagement-rules.test.ts` (earlier also `communications.ts` → missing `automation-engagement`) |
| eslint on the 24 changed/new TS files | exit 0 (`p3m-eslint.log`; list in `p3m-changed-files.txt`) |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0. No new setting |

**What the native check proves, per mode (fresh workspaces each time):**
- **Lead import:** yes/1/TRUE turn flags on; blank/no/0/false leave them off; a `maybe` row fails alone with the reason; one BULK history row per flag (the importer, `import:<job>`, batch = job).
- **Suppressed address:** a lead imported with a suppressed address gets Do not Email (SUPPRESSED_ADDRESS), and its `false` cell is kept on.
- **Permission skips:** an importer whose template makes Do not Email read-only and Do not SMS hidden: those cells are skipped with reasons (even a garbage value in the hidden one), Do not Call applies, and the job is COMPLETED.
- **Duplicates:**
  - Update duplicates on a lead with Do not Email: `no` keeps it on and `yes` turns on Do not SMS, with an audit diff;
  - workspace B's lead with the same address is untouched;
  - Skip duplicates applies nothing.
- **Opportunity import:** the linked lead gets the flag, with history via OPPORTUNITY.
- **Report:**
  - one CSV line per row with the right outcome, notes and reason;
  - a row with `=1+1` is stored raw and exported without any formula-leading cell;
  - another workspace gets `null`;
  - the jobs list has no `report`.
- **API create** with a mixed-case suppressed address: Do not Email is set automatically, the requested flag is applied, and `false` is reported KEPT_ON.

## 6. Not done, not run, and limits

- **Not run:**
  - `next build`;
  - a browser pass of the mapping dialog, preview warnings, report button and card labels (no jsdom in the repo);
  - the full vitest suite;
  - `db-restricted-login-smoke.ts`.
- **CRM form builder** (`/api/public/forms/.../submit`) doesn't map the flags, so website forms built in the CRM create leads with all four false. This matches the owner decision (consent taken on the website). Adding a form-builder field type was not in scope.
- **Marketplace app endpoints** (`/api/v1/apps/leads`) don't accept the flags. Sent flags are ignored, as before.
- **The keys page** has no switch for `contactFlags: false`. The scope can only be set through the API today.
- **Skip duplicates** never applies flags (§3.2). Ambiguous email matches keep the existing first-match rule.
- **Imports fire no events for flag changes:** imports (creates use `bulkCreate`) and the intake fire no separate LEAD_UPDATED automation or webhook for a flag change. Create/update events carry the final flags.
- **LEDGER and HANDOFF:** not updated (off-limits). The coordinator should record this slice, P3M-F1, migration 0203 and the release order.
