# G5 log-redaction rollout report (2026-12-13)

Follow-up to `G5_REDACTION_REPORT.md` ("Not covered": raw server-side `console.*` calls). State: **implemented and tested in the working tree only**. Not deployed, not committed, no database used. Shared records (PROGRESS, AGENT_HANDOFF, TRACEABILITY, NEXT_AGENT_PROMPT, ledgers) were not edited, as instructed.

## Approach

- Scope: every `console.error/warn/log/info/debug/trace` in `src/**` files without a `"use client"` directive, plus `scripts/worker.ts`.
- Each call that printed an error object, `error.message`, or a payload now passes that value through the shared redactor from `src/lib/log-redaction.ts`. A one-line wrap: `redactForLog(error)`, `redactForLog(<message expression>)` or `redactForLog({ ...payload })`.
- Where a message was cut with `.slice(n)`, the redactor now runs **before** the slice: `redactForLog(error.message).slice(0, n)`. A cut can then never leave half a credential that the patterns no longer match.
- Messages, event names, field names and log levels are unchanged. Nothing else changed, so non-secret output is byte-identical: the redactor keeps Errors as Errors, with the same prototype, message and stack.
- `scripts/worker.ts` already used `redactForLog` on every error log, so it was not changed. Its remaining `console.log` calls print only job names, ids and counts.

## Files changed: 29 (28 edited, 1 new)

Each edited file also gained `import { redactForLog } from "@/lib/log-redaction";`. `query.ts` imports `redactText` instead.

| # | File | Call sites (line numbers after the edit) |
|---|---|---|
| 1 | `src/instrumentation.ts` | 42 `[instrumentation] Error while closing DB pool:` → `redactForLog(error)`. A static import is safe here because the module is pure, with no Node dependencies |
| 2 | `src/app/api/opportunities/route.ts` | 63 `Opportunity create failed` |
| 3 | `src/app/api/forms/route.ts` | 32 `Form create failed` |
| 4 | `src/app/api/leads/route.ts` | 62 `Lead create failed` |
| 5 | `src/app/api/activities/route.ts` | 65 `Activity create failed` |
| 6 | `src/app/api/auth/forgot-password/route.ts` | 26 `[forgot-password] reset email failed` (message expression) |
| 7 | `src/app/api/auth/login/route.ts` | 133, 154, 175 `AUTH_LOGIN_FAILED`: the payload object is wrapped (stage, userId, email). No key matches the denylist, so output is unchanged |
| 8 | `src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route.ts` | 57 `` `Plivo ${label} failed` ``, 116 `Plivo webhook failed` |
| 9 | `src/lib/server/communications.ts` | 1253, 1260, 1268 `Message activity failed` |
| 10 | `src/lib/server/report-pdf.tsx` | 147 `REPORT_TABLE_REACT_PDF_FAILED`, 273 `DASHBOARD_TAB_REACT_PDF_FAILED` |
| 11 | `src/lib/server/invoice-pdf.tsx` | 275 `PARTNER_INVOICE_REACT_PDF_FAILED` |
| 12 | `src/lib/server/module-impact.ts` | 48 `` [module-impact] … failed `` |
| 13 | `src/lib/server/platform-audit.ts` | 380 `PLATFORM_AUDIT_WRITE_FAILED` `error` (redact, then slice 200) |
| 14 | `src/lib/server/module-emergency.ts` | 121 `PLATFORM_AUDIT_WRITE_FAILED` `error` (redact, then slice 200) |
| 15 | `src/lib/server/secret-access.ts` | 184 `SECRET_ACCESS_ALERT_FAILED`, 213 `SECRET_ACCESS_FLUSH_FAILED` (redact, then slice 120) |
| 16 | `src/lib/server/secret-key-check.ts` | 80: the `log()` helper now prints `JSON.stringify(redactForLog({ ts, level, msg, ...fields }))`. It covers every `SECRET_KEYRING_*` and `SECRET_KEY_CHECK_*` line, and no current field name matches the denylist. Also 97 `SECRET_KEYRING_INVALID.detail` and 115 `SECRET_KEY_CHECK_DEFERRED.error`, both redact-then-slice |
| 17 | `src/lib/server/scim-http.ts` | 32 `SCIM_UNHANDLED_ERROR` |
| 18 | `src/lib/server/inbuilt-reports.ts` | 1981 `[data-quality] scheduled scan failed…`, 4456 `[case-analytics] snapshot refresh failed…` |
| 19 | `src/lib/server/crm.ts` | 1523, 1540, 1551 `Lead list audit log failed` |
| 20 | `src/lib/server/create-records.ts` | 43 `Post-create processing failed` |
| 21 | `src/lib/server/marketing-communications.ts` | 719 `Campaign launch batch failed`: the `error` field |
| 22 | `src/lib/server/module-health.ts` | 284 `` [module-health] … check failed ``, 353 `[module-health] notify failed`, 376 `` [module-health] tenant … failed `` |
| 23 | `src/lib/repositories/retention-postgres.ts` | 210 `` [retention] enforcement failed… `` |
| 24 | `src/lib/repositories/forms-postgres.ts` | 964 `Form submission follow-up failed` |
| 25 | `src/lib/repositories/automations-postgres.ts` | 53 `AUTOMATION_AFTER_COMMIT_FAILED`, 2174 `AUTOMATION_RUN_CRASHED`, 2351 `AUTOMATION_BACKLOG_EVENT_CRASHED`, 2564 `AUTOMATION_STALE_RUN_SWEEP_FAILED`: the `error` field in each |
| 26 | `src/lib/repositories/leads-postgres.ts` | 530 `Voice bot enquiry call not queued` |
| 27 | `src/lib/db/transaction-safety.ts` | 38 `BEST_EFFORT_FAILED` `error` field |
| 28 | `src/lib/db/query.ts` | 67 `SLOW_QUERY`: the SQL text is passed through `redactText` before the 300-character cut (`truncated` also feeds the `reportWarning` message, and Sentry `beforeSend` redacts that anyway) |
| 29 | `tests/log-redaction-guard.test.ts` (new) | Guard test, described below |

Total: 43 `console.*` calls changed, plus the two `secret-key-check` field values.

## Call sites deliberately left as they are

| Site | Reason |
|---|---|
| `src/lib/server/logger.ts:22–24` (`logEvent`) | The line is already redacted by `redactForLog` before `JSON.stringify` |
| `scripts/worker.ts` 279, 300, 306, 324, 329, 483 | Already wrapped by the G5 slice |
| `scripts/worker.ts` 275, 360, 461, 469 | Job name/id, heartbeat counts, start-up and shutdown text only |
| `src/lib/server/voice-providers.ts:613` `CLAUDE_REQUEST_FAILED` | Already uses `redactText` on the provider message. `code`, `status` and `type` are scalars |
| `src/lib/server/voice-providers.ts:626` `CLAUDE_TOOL_NOT_USED` | Tool name and stop reason only |
| `src/lib/server/settings-check.ts:65,69,70,73` | Fixed messages listing setting **names** and rule descriptions. `checkSettings` never puts a setting's value in a message. Allowlisted in the guard with this reason |
| `src/lib/server/secret-access.ts:200` `SECRET_ACCESS_COUNTERS_DROPPED` | A number only |
| `src/lib/repositories/automations-postgres.ts:2277` `AUTOMATION_BACKLOG_FULL` | Tenant id and event type only |
| `src/instrumentation.ts:36` | Signal name only |
| Client code: `"use client"` files under `src/components/**`, `src/app/dashboard/**`, `src/hooks/**`, `src/providers/**`, and `src/lib/api.ts` (`debugLog`, browser-only, behind `NEXT_PUBLIC_API_DEBUG`) | Browser-only, out of scope. Browser errors that reach Sentry are redacted by `client-error-reporting.ts` |

No call site that needed a fix was in a forbidden file. `apps/communications/**`, `packages/**`, `scripts/lib/**` and the `comm-*` modules were not scanned or edited, as instructed. They are outside this task's scan scope (`src/` and `scripts/worker.ts`).

## Out of scope: stored error text (not logs, not changed)

- `scripts/worker.ts:321`: dead-letter row `errorMessage: error?.message` (`recordJobDeadLetter`, `src/lib/server/job-dead-letter.ts`).
- `scripts/worker.ts:293–294`: the user notification `message` and `data.error` built from `error.message` for failed imports and exports.
- `scripts/worker.ts:386`: `notifyFailedTransfer` writes `error.message` (cut to 300 characters) into `ExportRequest.error` and the import job's error column.
- `src/lib/server/marketing-communications.ts:688`: campaign `lastError` from `error.message`.
- `src/lib/server/marketplace-events.ts:97,101`: `TenantAppHealth."lastError"`.
- `src/lib/server/tenant-suspension.ts:112,153`: `AutomationQueue."lastError"` (fixed reason text).
- `src/lib/server/inbound-webhooks.ts:271,288,298`: `InboundWebhookEvent.errorMessage`, which also stores the inbound `payload`.
- `src/lib/server/ai-assistant.ts:728,805,914`: AI usage `errorMessage` (`aiFailureLogMessage`).
- `src/lib/repositories/marketplace-postgres.ts:1491–1524`: automation-action run `errorMessage` and `responseBody`.
- `src/lib/server/webhook-outbox.ts`, `marketplace-sync.ts`, `scim.ts`: delivery, sync and provisioning `errorMessage` columns.
- Failed automation executions: `saveFailedAutomationExecution({ error: message })` in `automations-postgres.ts`.

## Guard test: `tests/log-redaction-guard.test.ts`

The test parses the TypeScript AST with the `typescript` devDependency, so comments, strings and regex literals cannot fool it. No new dependency was added.

- **Files scanned:** `src/**/*.ts(x)` without a `"use client"` directive, plus `scripts/worker.ts`.
- **Calls checked:** every `console.{error,warn,log,info,debug,trace}` that is called, including as a branch of a parenthesised `cond ? console.log : console.error` callee. Each call's arguments are checked.
- **What counts as risky:** an argument fails when it reads either of these outside a `redactForLog(…)`/`redactText(…)` call:
  - an identifier named like an error or payload: `e`, `err`, `error`, `errors`, `*Error`, `*Err`, `cause`, `reason`, `message`, `body`, `rawBody`, `headers`, `payload`, `response`, `res`, `request`, `req`, `detail(s)`;
  - a `.message`, `.stack`, `.body`, `.headers`, `.response` or `.payload` property.
- **Not counted:**
  - the operands of `instanceof` and `typeof`;
  - chains ending in a scalar property: `.status`, `.statusCode`, `.code`, `.name`, `.type`, `.id`, `.length`, `.ok`;
  - object-literal keys.
- **By reference:** `console.*` passed as a value, such as `.catch(console.error)`, always fails.
- **Allowlist:** `ALLOWLIST` maps `"<file> | <flagged name>"` to a reason. It currently has 2 entries, both for `settings-check.ts`. A second test fails if an allowlist entry no longer matches anything, so stale entries cannot pile up.
- **Self-tests:** 2 scanner tests: 8 snippets that must be flagged and 7 that must pass, including comment and string text that mentions `console.error(error)`.

By its rules, the scan flags every site in the "Files changed" table that logged an error value or message. This was checked against the rules, not by re-running the scan on the old files.

Three wraps are defence in depth that the scan would **not** have required, because they read no error-named value:

- the `AUTH_LOGIN_FAILED` payloads;
- the `SLOW_QUERY` SQL text;
- the `secret-key-check` `log()` helper's `...fields`.

After the edits, the repository scan finds nothing outside the allowlist.

## Existing tests

No existing test needed a change. The tests that spy on `console` all passed unchanged (9 files, 235 tests, including `log-redaction.test.ts`):

- `transaction-safety`
- `db-query`
- `inbuilt-reports-postgres`
- `automations-postgres`
- `secret-keyring`
- `audit-log-impersonation`
- `telephony-call-update-route`

The redactor changes output only when a credential-shaped value is present, and no test logs one.

## Verification (Node v24.24.0, 2026-12-13)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | Exit 0, no errors |
| `npx eslint` on the 29 changed or new files | Exit 0 |
| `npm run lint:crm` (`eslint src tests scripts`) | Exit 0 |
| `npx vitest run tests/log-redaction-guard.test.ts` | 4/4 passed |
| Full `npx vitest run` (once) | Exit 0. 402/402 files passed, 4957/4957 tests passed (79.25 s) |

Limits: no build (`next build`) was run, and nothing was deployed. Other agents were editing the tree at the same time, so these results describe the tree at the time of the run.
