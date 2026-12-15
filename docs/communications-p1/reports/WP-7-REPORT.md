# WP-7 report: SES adapter, failure taxonomy, send-mode guard, SDK smoke (P1-3.1, P1-3.2)

**Date:** 13 December 2026. **State:** implemented locally and tested locally. It has not been reviewed, committed, wired, deployed or integration-tested.

- No AWS call was made, by the code or by any test. Every SDK request in the tests goes to a loopback stand-in or is stopped before the transport.
- No git write, no npm install, no VPS or production change.
- Only new files were added: `apps/communications/src/ses/`, `tests/communications-service/ses/` and this report.

## 1. Files (all new)

**Source: `apps/communications/src/ses/`**

| File | Purpose |
|---|---|
| `settings.ts` | `loadSesSettings(env, { commEnv, awsRegion })`, `assertSesSettings`, address helpers, `describeSesSettings` (safe to log). |
| `guard.ts` | The send-mode guard as a pure function: `evaluateSendGuard`, `classifyRecipient`. |
| `errors.ts` | The failure taxonomy: `classifySesError`, `SES_ERROR_NAME_RULES`, `sesFailure`. |
| `adapter.ts` | `createSesAdapter`. It does not import the SDK; it talks to AWS through an injected `SesApi`. |
| `sdk-client.ts` | `createSesSdkClients`: binds the real `SESv2Client` and `STSClient`, with endpoint, credential and retry safety. Also `pinRequestHost` and `productionHosts`. **This is the only file that imports the SES and STS SDKs.** |
| `readiness.ts` | `createSesReadinessCheck` / `checkSesReadiness`: an optional `ses` readiness check that never calls AWS. |
| `index.ts` | Barrel for the folder. No existing barrel was changed. |

**Tests: `tests/communications-service/ses/`**

| File | Tests |
|---|---|
| `settings.test.ts` | 9 |
| `guard.test.ts` | 7 |
| `errors.test.ts` | 39 |
| `adapter.test.ts` | 27 |
| `sdk-smoke.test.ts` | 18 |
| `readiness.test.ts` | 4 |
| `fixtures.ts` | Shared fixtures (no tests) |

Total: **99 tests**, run by `test:comm` because they sit under `tests/communications-service`.

## 2. Adapter API

```ts
createSesAdapter({ settings, api, log, onAlert?, now?, callDeadlineMs? = 15000, accountMaxAgeMs? = 15 min }) → {
  send(req: SesSendRequest): Promise<SesSendResult>;
  accountStatus(): Promise<{ ok: true; status } | { ok: false; failure }>;   // GetAccount; the limiter is WP-6
  verifyIdentity(): Promise<{ ok: true } | { ok: false; failure }>;          // STS account check, done lazily once
  pausedReason(): string | null;  resume(): void;  lastAccountStatus();
}
SesSendRequest = { scope: "PLATFORM"|"TENANT", category: "AUTHENTICATION"|"SYSTEM", workload: "auth"|"transactional",
                   intentRef, attemptId, to, subject, text, html?, from?, replyTo?, configurationSet?, test? }
SesSendResult  = { outcome: "ACCEPTED", providerMessageId, configurationSet, tenantName, recipientKind, networkCallMade: true }
               | { outcome: "REJECTED"|"TRANSIENT"|"UNKNOWN_ACCEPTANCE", failureClass, errorCode, guardReason?, retryable,
                   retryAfterSeconds?, networkCallMade, pauseSending, alert, providerErrorName, configurationSet }
createSesSdkClients({ settings, credentials, connectTimeoutMs? = 3000, requestTimeoutMs? = 10000 }) → { ses, sts, api }
```

`outcome` uses the contract vocabulary (`OutcomeReport`). `failureClass` adds detail: `RETRYABLE`, `PERMANENT`, `CONFIGURATION` and `UNKNOWN_ACCEPTANCE`, plus three that are refused before any network call: `GUARD`, `INVALID_REQUEST` and `PAUSED`.

**What every `SendEmail` request contains (proven against the real SDK in the smoke):**
- **API:** SESv2 `SendEmail` with **Simple** content (the plan's choice; the IAM policy allows only `ses:SendEmail`).
- **TenantName:** from `COMM_SES_TENANT_NAME`.
- **ConfigurationSetName:** chosen from configuration:
  - AUTHENTICATION uses `…_AUTH`;
  - SYSTEM uses `…_SYSTEM`;
  - `test: true` uses `…_TEST`.
- **From:** `"<COMM_SES_FROM_NAME> <address>"`. The address comes from `COMM_SES_FROM_AUTH` or `COMM_SES_FROM_SYSTEM` by category and is never chosen by the caller. A caller-supplied `from` must equal the approved address, otherwise the send is refused with `SES_FROM_NOT_APPROVED`.
- **Recipient:** exactly one.
- **Content:** subject, text and optional HTML, all with `Charset: "UTF-8"`.
- **Tags:** `crm_scope=P`, `crm_intent`, `crm_attempt`, `crm_workload`, `crm_env`. Names and values match `[A-Za-z0-9_-]` and are at most 256 characters, within SES limits. They never contain an address, token or tenant id.
- **Never present:** Raw MIME, custom headers, `ConfigurationOverrides` and `ListManagementOptions`. So the adapter cannot add open or click tracking, and the platform configuration sets have none.

**Refused before any network call:**
- `TENANT` scope → `DOMAIN_UNVERIFIED` (D03).
- Category and workload don't match (AUTHENTICATION↔auth, SYSTEM↔transactional) → `SES_REQUEST_INVALID`.
- An id that is not tag-safe → `SES_TAG_INVALID`.
- CR/LF in the subject → `SES_SUBJECT_INVALID`.
- Empty text → `SES_BODY_INVALID`.
- A Reply-To other than the configured one → `SES_REPLY_TO_NOT_APPROVED`.
- A configuration set that differs from what the CRM claimed → `SES_CONFIGURATION_SET_MISMATCH`.

**Account and region on every send:**
- The client region must equal the configured region, which in production must be `ap-south-1`. Otherwise the send fails with `SES_REGION_MISMATCH`, and the adapter latches paused and raises an alert.
- Before the first SES call, STS `GetCallerIdentity` must return `COMM_SES_EXPECTED_ACCOUNT_ID`. The result is cached until `resume()`.
  - A mismatch → `SES_ACCOUNT_MISMATCH`. This is a configuration failure: it pauses and alerts, and SES is never called.
  - An STS network failure → `TRANSIENT` with `SES_IDENTITY_UNVERIFIED`. This is safe because SES was not called.

**Logs:** only codes, `intentRef`, `attemptId`, configuration set, mode and timings. Never recipients, subjects, bodies or the provider's message text. Tests check this.

## 3. Failure taxonomy (`errors.ts`)

> **Changed at wiring (13 December 2026, see reports/WIRING-WP7-WP8-REPORT.md):** (1) modelled SES 5xx (`InternalServiceErrorException`, `InternalFailure`, `ServiceUnavailable(Exception)`) are now **UNKNOWN_ACCEPTANCE** (code `SES_SERVICE_ERROR`, not retryable); (2) **CONFIGURATION** failures report **TRANSIENT** (held, retryAfter 300 s, pause + alert) instead of REJECTED; (3) `AccountSuspendedException`/`SendingPausedException` are a new class **ACCOUNT_PAUSED** reporting **TRANSIENT** (held, own codes, pause + `SES_ACCOUNT_PAUSED` alert). The table below is the original WP-7 state.

| Class → outcome | SDK name / condition | errorCode | Notes |
|---|---|---|---|
| RETRYABLE → TRANSIENT | `TooManyRequestsException`, `ThrottlingException`, `Throttling`, `LimitExceededException`, unnamed 429 | `SES_THROTTLED` (retryAfter 1 s) | |
| RETRYABLE → TRANSIENT | `InternalServiceErrorException`, `InternalFailure`, `ServiceUnavailable(Exception)` | `SES_SERVICE_ERROR` (5 s) | Modelled 5xx only (see open question 2) |
| RETRYABLE → TRANSIENT | `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL` | `SES_NETWORK_UNREACHABLE` | No connection existed |
| RETRYABLE → TRANSIENT | Smithy connect timeout ("did not establish a connection"), `ETIMEDOUT` with `syscall=connect` | `SES_CONNECT_TIMEOUT` | |
| RETRYABLE → TRANSIENT | TLS certificate or handshake codes, `ERR_SSL_*` | `SES_TLS_FAILURE` (30 s) | HTTP is written only after the handshake |
| PERMANENT → REJECTED | `MessageRejected` | `SES_MESSAGE_REJECTED` | |
| PERMANENT → REJECTED | `BadRequestException`, `ValidationException`, `InvalidParameterValue`, `SerializationException` | `SES_INVALID_REQUEST` | A BadRequest whose message mentions a tenant or configuration set becomes CONFIGURATION, `SES_TENANT_CONFIGURATION` |
| PERMANENT → REJECTED, **pause + alert** | `AccountSuspendedException`, `SendingPausedException` | `SES_ACCOUNT_SUSPENDED`, `SES_SENDING_PAUSED` | Alert `SES_ACCOUNT_PAUSED` |
| CONFIGURATION → REJECTED, **pause + alert** | `AccessDeniedException`, `AccessDenied`, unnamed 403 | `SES_ACCESS_DENIED` | Alert `SES_CONFIGURATION` |
| CONFIGURATION | `UnrecognizedClientException`, `InvalidClientTokenId`, `InvalidSignatureException`, `SignatureDoesNotMatch`, `IncompleteSignature`, `MissingAuthenticationToken`, `ExpiredTokenException` | `SES_AUTH_FAILED` | |
| CONFIGURATION | `CredentialsProviderError` | `SES_CREDENTIALS_UNAVAILABLE` | |
| CONFIGURATION | `NotFoundException` (configuration set, tenant or identity missing) | `SES_RESOURCE_NOT_FOUND` | |
| CONFIGURATION | `MailFromDomainNotVerifiedException` | `SES_MAIL_FROM_NOT_VERIFIED` | |
| CONFIGURATION | STS account ≠ expected; client region ≠ configured | `SES_ACCOUNT_MISMATCH`, `SES_REGION_MISMATCH` | Decided by the adapter; SES is not called |
| UNKNOWN_ACCEPTANCE | Smithy request timeout (`ETIMEDOUT`), socket inactivity timeout, any other `TimeoutError` | `SES_REQUEST_TIMEOUT` | Never retried; never SMTP |
| UNKNOWN_ACCEPTANCE | `ECONNRESET`, `EPIPE`, `ECONNABORTED`, premature close, "socket hang up" | `SES_CONNECTION_RESET` | |
| UNKNOWN_ACCEPTANCE | `AbortError` (the adapter's deadline) | `SES_ABORTED` | |
| UNKNOWN_ACCEPTANCE | Unmodelled 5xx (for example a 502 HTML page) | `SES_UNEXPECTED_STATUS` | |
| UNKNOWN_ACCEPTANCE | Unparseable 2xx / 2xx without `MessageId` | `SES_UNPARSEABLE_RESPONSE`, `SES_ACCEPTED_WITHOUT_MESSAGE_ID` | |
| UNKNOWN_ACCEPTANCE | Anything else | `SES_UNCLASSIFIED` | Default; never retryable |

**Pausing after a failure:**
- After any failure marked pause (configuration, account paused, account or region mismatch), the adapter **latches itself paused**.
- While paused, every later `send` returns `TRANSIENT` / `SES_SENDER_PAUSED` with **no network call**. The latch clears only with `resume()` or a container restart. So no caller can retry blindly.
- Alerts go to `onAlert`. The default is an error log line `ses_alert`.

**Retries and timeouts in the SDK binding (`sdk-client.ts`):**
- `maxAttempts: 1`.
- Connect timeout 3 s.
- Request timeout 10 s with `throwOnRequestTimeout: true`. Without it, @smithy 4.x only logs a warning.
- An adapter deadline of 15 s as a backstop.

## 4. Send-mode guard

Evaluated inside `adapter.send` before identity, region or any network call, so no caller can bypass it.

| `COMM_SES_SEND_MODE` | Simulator (`*@simulator.amazonses.com`, exact domain) | Staff (exact `COMM_SES_TEST_RECIPIENTS`) | Anyone else |
|---|---|---|---|
| `off` (default) | refused `TRANSIENT SES_SEND_MODE_OFF`, `pauseSending` | refused | refused |
| `simulator` | allowed | `REJECTED PROVIDER_UNSUPPORTED` | `REJECTED PROVIDER_UNSUPPORTED` |
| `allowlist` | allowed | allowed | `REJECTED PROVIDER_UNSUPPORTED` |
| `live` + `COMM_SES_LIVE_CONFIRM=yes-send-to-real-recipients` | allowed | allowed | allowed only if the last `GetAccount` is ≤ 15 min old with `ProductionAccessEnabled` **and** `SendingEnabled`; otherwise `SES_LIVE_BLOCKED` |

- **`live` without the confirmation:** `loadSesSettings` and `createSesAdapter` throw `SES_LIVE_NOT_CONFIRMED`, so the process cannot start. A wrong confirmation value is `SETTING_INVALID`.
- **Test configuration set (`test: true`):** only simulator or staff recipients may use it, in every mode, including live (`SES_TEST_SET_RECIPIENT_NOT_ALLOWED`).
- **Malformed recipients:** CR/LF, lists and display names → `SES_RECIPIENT_INVALID`.

## 5. Endpoint and credential safety

- **Credentials:** always the explicit provider passed in, `createAwsCredentials("sender")`. It is required (`SES_CREDENTIALS_REQUIRED`), so the default chain is never used. The smoke shows SigV4 `Credential=<sender key>/…/ap-south-1/ses/aws4_request` and `…/sts/aws4_request`.
- **Endpoint and region in production:**
  - A custom endpoint is refused (`SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION`), in both settings and the client factory.
  - The region must be `ap-south-1` (`SES_REGION_NOT_ALLOWED`).
- **Configured endpoints:** `ignoreConfiguredEndpointUrls: true`, so `AWS_ENDPOINT_URL*` and a config file `endpoint_url` are ignored. This is tested with those variables set, and the clients still target `https://email.ap-south-1.amazonaws.com` and `https://sts.ap-south-1.amazonaws.com`. FIPS and dual-stack are off.
- **Host pin:** a `finalizeRequest` middleware refuses any request whose host or protocol is not the regional host over https. Outside production the pinned host is the loopback endpoint.
- **Outside production:** `COMM_SES_ENDPOINT` accepts only a loopback `http(s)://127.0.0.1|localhost|[::1]:port` with no path, query or credentials.

## 6. Settings (new; read by `loadSesSettings`; all must be added to `communications.env.example`)

| Setting | Default | Production value / note |
|---|---|---|
| `COMM_SES_SEND_MODE` | **`off`** | Values: off, simulator, allowlist, live. **Conflicts with `config.ts`**, which has no `off` and defaults to `simulator` (see wiring). |
| `COMM_SES_LIVE_CONFIRM` | empty | Must be exactly `yes-send-to-real-recipients` for `live`. Any other non-empty value is refused. |
| `COMM_SES_TEST_RECIPIENTS` | empty | Already documented. Same rules (at most 50, exact, lowercased). |
| `COMM_SES_TENANT_NAME` | none (required unless off) | `unnatify-platform` |
| `COMM_SES_CONFIGURATION_SET_AUTH` | none (required unless off) | `unnatify-prod-platform-auth` |
| `COMM_SES_CONFIGURATION_SET_SYSTEM` | none (required unless off) | `unnatify-prod-platform-system` |
| `COMM_SES_CONFIGURATION_SET_TEST` | none (required unless off) | `unnatify-prod-platform-test`. The three sets must be distinct. |
| `COMM_SES_FROM_AUTH` | none (required unless off) | `no-reply@auth.unnatify.com` |
| `COMM_SES_FROM_SYSTEM` | none (required unless off) | `notifications@notify.unnatify.com` |
| `COMM_SES_FROM_NAME` | `Unnatify` | Printable ASCII, at most 64 characters (Q5) |
| `COMM_SES_REPLY_TO` | empty (no Reply-To) | The monitored support mailbox once input I4 is answered |
| `COMM_SES_EXPECTED_ACCOUNT_ID` | none (required unless off) | `433464105528` |
| `COMM_SES_ENDPOINT` | empty | Loopback stand-in only. Refused in production. |

## 7. Wiring the coordinator must add (not done here, by instruction)

1. **`config.ts`:**
   - Add `off` to `SES_SEND_MODES` and make it the default.
   - In the sender branch, either call `loadSesSettings(env, base)` and store it as `sender.ses`, or drop the duplicate `sesSendMode` / `sesTestRecipients` parsing.
   - Until then, `COMM_SES_SEND_MODE=off` makes `loadConfig` throw `SETTING_INVALID`.
2. **`deploy/vps/communications.env.example`:**
   - Document the 11 new settings above.
   - Change the `COMM_SES_SEND_MODE` comment to default `off`.
   - **`npm run env:check` fails until this is done.** It lists exactly those 11 names.
3. **`tests/communications-service/import-boundary.test.ts`:**
   - Add `@aws-sdk/client-sesv2` and `@aws-sdk/client-sts` to `ALLOWED_PACKAGES`. WP-8's `@aws-sdk/client-sqs` is already failing the same assertion.
   - Rename the "(no SES/SQS SDK yet)" test.
   - **That one test fails until this is done.** Today it reports WP-8's `events/sqs-client.ts` first; my `ses/sdk-client.ts` imports the same kind of package and fails the same check.
4. **`service.ts`, sender role:**
   ```ts
   const ses = loadSesSettings(env, config);
   const { api } = createSesSdkClients({ settings: ses, credentials: createAwsCredentials("sender", { secretsDir }) });
   const adapter = createSesAdapter({ settings: ses, api, log, onAlert });
   ```
   - Add `createSesReadinessCheck({ settings: ses, secretsDir: config.secretsDir, adapter })` to readiness.
   - Log `describeSesSettings(ses)` at boot.
   - Building the clients makes no network call.
5. **WP-6 dispatcher:**
   - Call `adapter.accountStatus()` every 5 minutes. It feeds the limiter and authorises live mode.
   - Map `SesSendResult` to `OutcomeReport` (`outcome`, `errorCode`, `retryAfterSeconds`, `providerMessageId`).
   - Honour `pauseSending`.
   - Never re-queue `UNKNOWN_ACCEPTANCE`, and never fall back to SMTP.
   - Route `onAlert` to the A03 platform alert outbox when that path exists. Until then it is a log line.
6. **WP-5 / contracts:** `intentRef` and `attemptId` must be `[A-Za-z0-9_-]{1,128}` to be valid SES tags. The contract's `opaqueId` also allows `:` and `.`, which the adapter refuses with `SES_TAG_INVALID`. Either tighten the contract or generate ids without those characters.
7. **WP-8 / projection:** correlation tag names are `crm_scope`, `crm_intent`, `crm_attempt`, `crm_workload` and `crm_env`.

## 8. Test results (Node 24, exact)

| Command | Result |
|---|---|
| `npx vitest run tests/communications-service/ses` | **6 files, 99 tests passed** |
| `npm run typecheck:comm` | exit 0 |
| `npx tsc --noEmit -p .` | exit 0 |
| `npx eslint apps/communications/src/ses tests/communications-service/ses` | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run test:comm` | 24 files, **278 passed, 1 failed**: `import-boundary` "bare imports …" (wiring item 3; first reported for WP-8's `events/sqs-client.ts`; mine fails it the same way) |
| `npx vitest run` (full suite, once) | 419 files, **5251 passed, 1 failed** (the same import-boundary test) |
| `npm run env:check` | **fails**, listing the 11 new `COMM_SES_*` settings (wiring item 2) |

**What the smoke proves with the real SDK** (`@aws-sdk/client-sesv2` and `client-sts` 3.1179.0, loopback stand-in, fake keys from a temp credentials file):
- SigV4 scopes for ap-south-1 `ses` and `sts` with the sender key.
- The body fields listed in section 2.
- `GetAccount` parsing.
- These HTTP errors map to the right class:

  | HTTP status | Error name | Class |
  |---|---|---|
  | 400 | `MessageRejected` | PERMANENT |
  | 429 | `TooManyRequestsException` | RETRYABLE |
  | 403 | `AccessDeniedException` | CONFIGURATION |
  | 404 | `NotFoundException` | CONFIGURATION |
  | 400 | `SendingPausedException` | PERMANENT, with pause |
  | 500 | `InternalServiceErrorException` | RETRYABLE |

- Exactly one HTTP request per send (no SDK retry).
- These end as UNKNOWN_ACCEPTANCE:
  - a 502 HTML page;
  - a garbage 200;
  - an empty 200;
  - a request the server received and then hung on (SDK `requestTimeout`; also the adapter deadline);
  - a socket reset after the request was received.
- Connection refused is RETRYABLE.
- A guard refusal sends no HTTP request.
- Production ignores `AWS_ENDPOINT_URL*`.
- The host pin refuses other hosts and http.

**Not validated:** any real SES or STS behaviour, IAM conditions, real error shapes from AWS (the stand-in imitates the restJson `x-amzn-errortype` form), and TLS paths.

## 9. Deviations from the plan text

- **File names:** the plan suggested `apps/communications/src/adapters/ses.ts`, `ses-errors.ts`, `send-guard.ts` and `packages/communication-contracts/src/provider.ts`. Files went under `ses/` as instructed, and no contracts file was added, because `packages/**` was off-limits. `SesApi`/`SesAdapter` cover the P1 `ProviderAdapter` subset (`send`, `accountStatus`).
- **Smoke location:** P1-3.2 is a vitest test (`sdk-smoke.test.ts`), not `scripts/comm-ses-sqs-smoke.ts`, because `scripts/**` was off-limits and this keeps it in `test:comm`. The SQS half belongs to WP-8.
- **Taxonomy:** the plan put `NotFoundException` and `MailFromDomainNotVerifiedException` under REJECTED. Per this task they are CONFIGURATION, with pause and alert.
- **Simulator in `off` mode:** the plan's `simulator` default became `off`, per the task.

## 10. Open questions (for the owner or coordinator)

1. **What happens to the message that hit a CONFIGURATION failure?** It currently reports `REJECTED`: fail closed, so that one message fails and the adapter pauses. Later messages wait, refused locally as `TRANSIENT`/`SES_SENDER_PAUSED`. The alternative is to hold it as retryable after the operator's fix.
2. **Modelled SES 5xx errors** (`InternalServiceErrorException`, `ServiceUnavailable`) are RETRYABLE, per this task. The plan text says "5xx without a definitive SES code → UNKNOWN", and unmodelled 5xx follow that. The trade-off is a possible duplicate versus a lost auth mail. Confirm.
3. **`ses:FromAddress` with a display name:** From is sent as `Unnatify <no-reply@auth.unnatify.com>`. Confirm, during the pending negative IAM tests and staff canary, that the IAM condition evaluates only the address part. If it does not, the display name has to go, which is a code change.
4. **STS `GetCallerIdentity` for the account check:** IAM cannot deny it, and it adds an outbound call to `sts.ap-south-1.amazonaws.com` once per process. Acceptable?
5. **Live-mode confirmation:** is the phrase `yes-send-to-real-recipients` acceptable? Should staff and simulator recipients stay allowed in `live` even while the account snapshot is stale? They are allowed today.
6. **Reply-To:** input I4 is still open, so no Reply-To is sent until `COMM_SES_REPLY_TO` is set.

Suggested LEDGER line: "WP-7 implemented locally and locally tested (99 SES tests; real-SDK smoke against a loopback stand-in; no AWS call). Not wired, committed or deployed. Wiring: config.ts `off` mode and SES settings, communications.env.example (11 settings), import-boundary allowlist, service.ts sender wiring. See reports/WP-7-REPORT.md."
