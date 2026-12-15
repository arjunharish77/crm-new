# G5 log/Sentry redaction report (2026-12-13)

Scope: G5_CREDENTIAL_CONTRACT.md §3.6 rule 2 and the §4.4 "Redaction" unit tests. State: **implemented and unit-tested in the working tree only**. Not deployed, not committed, no database used.

## Files changed

| File | Change |
|---|---|
| `src/lib/log-redaction.ts` (new) | The one redactor. Pure, no imports. Exports `redactForLog`, `redactText`, `redactSentryEvent`, `redactBreadcrumb`, `isRedactedKey`, the constants and the limits |
| `src/lib/server/logger.ts` | `logEvent` passes the whole line through `redactForLog` before `JSON.stringify` |
| `src/lib/server/error-reporting.ts` | `sentryOptions().beforeSend` = `redactSentryEvent(scrubEvent(event))`; `beforeBreadcrumb` drops console crumbs as before and redacts the rest |
| `src/lib/client-error-reporting.ts` | Browser Sentry: `beforeSend` returns `redactSentryEvent(event)` after the existing scrub; `beforeBreadcrumb` redacts kept crumbs |
| `scripts/worker.ts` | Job-failure, notify-failure, dead-letter-failure, redis-error and fatal `console.error` calls log `redactForLog(error)`; the `job.failed` JSON line's `error` is `redactForLog(error?.message)` |
| `src/lib/server/voice-providers.ts` | `CLAUDE_REQUEST_FAILED` `reason` (the provider's error message) goes through `redactText`. Code, status and type are logged as before |
| `tests/log-redaction.test.ts` (new) | 63 tests |

The module is in `src/lib/`, not `src/lib/server/`, because the browser Sentry init imports it too. It has no Node dependencies and no regex lookbehind, so older Safari can still parse it.

## Where the redactor is applied (every call site)

1. `logEvent` (`src/lib/server/logger.ts`). This covers all 4 current callers: `http.ts:309` (route error reference), `telephony-disposition-push.ts:76,79`, `dispositions.ts:380`.
2. Server Sentry `beforeSend` and `beforeBreadcrumb` via `sentryOptions()`. Both server inits use it: web (`src/instrumentation.ts:21`) and worker (`scripts/worker.ts:411`). `reportError` and `reportWarning` tags are covered because they become event tags.
3. Browser Sentry `beforeSend` and `beforeBreadcrumb` (`src/lib/client-error-reporting.ts`).
4. Worker raw console logs (`scripts/worker.ts`): the 6 sites listed above.
5. Claude provider error log (`voice-providers.ts`, `CLAUDE_REQUEST_FAILED`).

The Sentry redaction walks the whole event: `message`, `exception.values[].value`, stack text, `extra`, `contexts`, `tags`, `request` (url, headers, data), `breadcrumbs` and `user`. It runs after the existing scrub, so headers are still reduced to `user-agent` and cookies, body and query are still removed. `sdkProcessingMetadata` (SDK-internal, never sent) is passed through by reference.

## Patterns

- **Keys** (case-insensitive substring, any depth, in objects, arrays and Error own properties): `secret|token|password|passwd|authorization|api[-_]?key|credential|signature|cookie|__enc|private[-_]?key`. The value becomes `"[redacted]"` and the key is kept.
- **Values**, masked whole or inside longer strings:
  - `v2:<keyId>:<b64>:<b64>:<b64>:<b64>` (6 parts);
  - `v1:<b64>:<b64>:<b64>` (4 parts);
  - any string that starts with `v1:` and has 4 colon parts, or starts with `v2:` and has 6, regardless of characters;
  - `AKIA`/`ASIA` followed by 16 `[A-Z0-9]`, with no alphanumeric on either side;
  - `Bearer`, `bearer` or `BEARER` followed by a token of at least 8 characters;
  - `Basic` or `BASIC` followed by a base64 token of at least 8 characters that has a digit, `+`, `/` or `=`, or a capital after its first letter. This lets prose such as "Basic validation" or "Basic Authentication" through.
- **Structure:**
  - cycles become `"[circular]"`; shared, non-cyclic references are still printed in full;
  - depth limit 20, then `"[truncated]"`;
  - node budget 20,000;
  - arrays capped at 1,000 items, followed by a `"[truncated] N more"` entry;
  - strings capped at 100,000 characters, masked first and cut second.
- **Fidelity:** the output is JSON-equivalent to the input apart from redactions (`toJSON` is honoured and Dates are kept). Errors stay real Errors with the same prototype, a masked message and stack, and non-enumerable `name`, `cause` and `errors`, so `console.error(label, err)` prints the same apart from redactions. The input is never mutated, and the redactor never throws.

## Behaviour notes (intentional)

- Key matching is a substring match, as the spec wording says. Any future field named, for example, `credentialVersion`, `max_tokens` or `hasSecret` is also logged as `"[redacted]"`. No current `logEvent` field or Sentry tag matches (checked by grep).
- `logEvent` with a cyclic field used to throw inside `JSON.stringify`. It now writes `"[circular]"`.
- Lower-case `bearer` followed by an 8+ character word in prose would be masked. This is a deliberate false positive that favours security.

## Existing tests

No existing test asserted a secret-shaped log value, so no existing test was changed. The only other `logEvent` test, `telephony-disposition-push.test.ts`, mocks the logger.

## Verification (Node v24.24.0, run 2026-12-13)

| Check | Result |
|---|---|
| `npx vitest run tests/log-redaction.test.ts` | 63/63 passed |
| `npx tsc --noEmit` | Exit 2. 13 errors, **none in changed files**: 5 in `src/app/dashboard/settings/integrations/phone-system/call-updates-tab.tsx` and 8 in `tests/phone-system-call-updates.test.ts`, about `webhookSecret`/`previousWebhookSecret` missing on `TelephonyDraft`. This is the concurrent telephony-settings work, which I was told not to touch |
| `npx eslint` on the 7 changed or new files | Clean (exit 0) |
| `npm run lint:crm` | Clean (exit 0) |
| Full `npx vitest run` (once) | 374 files: 372 passed, 2 failed. 4605 tests: 4601 passed, 4 failed. 3 failures are in `tests/phone-system-call-updates.test.ts` (header masking ×2, "shows the secret URL…"), from the same concurrent telephony-settings change. 1 failure is `tests/export-formats.test.ts` "produces a real workbook…", which took 5350 ms (a timeout under full-suite load) and passes alone (10/10 on rerun). None involve the changed files |

## Not covered or left open

- **Raw `console.*` calls outside the worker.** About 60 server-side sites (for example `communications.ts` "Message activity failed", the Plivo webhook route's `Plivo … failed`, `automations-postgres.ts`, `marketing-communications.ts`, `report-pdf.tsx`) log `error.message` or error objects directly, not through `logEvent`. I found none that logs provider request or response headers, bodies or `secretConfig`. A grep for `headers`, `body`, `authorization` or `secretConfig` near a `console.*` call came back empty. They were not rewritten for two reasons: a broader rewrite changes many files, and `communications.ts` and the Plivo route are being edited by concurrent telephony/G5 agents. Recommended follow-up: one-line `redactForLog(...)` wraps, or moving these sites to `logEvent`.
- **Non-log stores of provider error text.** These are not logs, so they are out of this slice's scope: the dead-letter row `errorMessage` (`recordJobDeadLetter`), user notifications built from `error.message` in the worker, and provider `lastError` columns.
- **Third-party logs:**
  - Next.js's own error printing for unhandled route errors;
  - BullMQ and ioredis internal logs;
  - the Python `voice-bot/` and `ml-service/` services;
  - Postgres server logs;
  - Docker log drivers.

  None of these pass through the redactor. Sentry's `onRequestError` capture is covered by `beforeSend`.
- **Other agents' scope.** The secret-scanning source test ("no literal `v1:` outside the crypto module") and the export-guard test in §3.6 rule 4 were not part of this slice. The test fixtures in `tests/log-redaction.test.ts` contain fake `v1:`/`v2:` strings; a future source scan should exclude test files or this file.
- Shared records (`PROGRESS`, `AGENT_HANDOFF`, `TRACEABILITY`, `NEXT_AGENT_PROMPT`, ledgers) were not edited, as instructed.
