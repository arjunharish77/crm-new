# DKIM verification restart (G-W6) and provisioning leases on the database clock (review M-8): report

**Date:** 14 December 2026. **Approval:** the owner approved the restart on 14 Dec 2026, including `ses:PutEmailIdentityDkimAttributes` in approval A2 (LEDGER, "Owner inputs for the pilot and rollout").

**Extra scope from the coordinator:** P2/P3 review M-8. The provisioning claim, report and lease comparisons now use the database clock.

**State:**
- Implemented and tested locally: unit tests, the loopback SES stand-in through the real SDK, and a disposable PostgreSQL 16.14 cluster (since removed).
- Not normal-dev-applied, not deployed, not production-activated.
- No AWS, VPS, Docker, git write or `npm install`. `apps/unnatividya` was not touched.
- **No migration.**

## 1. Behaviour

**When a restart happens.** Only for a domain in `VERIFICATION_TIMED_OUT`. That state is reached when SES reports DKIM `FAILED`, or when the 72-hour window ends. There are two triggers:

1. **The Tenant Admin chooses "Check again"** (the wizard's Check now button, relabelled for this state).
   - The CRM queues a restart job: a CHECK job with idempotency key `dkim-restart:<domainId>:<ms>`.
   - A pending scheduled check is cancelled in its favour (`SUPERSEDED_BY_DKIM_RESTART`).
   - If a check is already running, nothing is queued and the reply says `CHECK_IN_PROGRESS`.
   - The claim carries `dkimRestart: "REQUESTED"`.
2. **A scheduled check.** A timed-out domain now gets a read-only CHECK every 6 h, for 7 days after the SES window ended (`verificationStartedAt + 72 h + 7 d`). Before this change it got no checks at all.
   - If no restart was requested or performed in the last 6 h, the claim carries `dkimRestart: "IF_DKIM_RECORDS_FOUND"`.
   - The provisioner then restarts only if every DKIM CNAME `<token>._domainkey.<domain>` resolves to the value SES itself returned (`<token>.<SigningHostedZone>`).

**What the provisioner does** (`adapter.restartDkimIfNeeded`, CHECK jobs only; other kinds ignore the field):
- It reads the identity first.
- It calls `PutEmailIdentityDkimAttributes { EmailIdentity, SigningEnabled: true }` **only** when all of these hold:
  - DKIM is `FAILED` or `TEMPORARY_FAILURE`;
  - the identity carries our tags for this workspace;
  - for a scheduled check, the DNS records are found.
- Otherwise it records a `RESTART_DKIM` step as `SKIPPED` with one of these codes:
  - `DKIM_NOT_FAILED`
  - `DKIM_ALREADY_VERIFIED`
  - `IDENTITY_NOT_OURS`
  - `IDENTITY_MISSING`
  - `DKIM_RECORDS_NOT_FOUND`
  - `DKIM_DNS_LOOKUP_FAILED`
- It never sends `SigningEnabled=false`. It never deletes or re-creates anything. The usual pre-call refusals (region, account, platform names) still apply first.

**The bound: at most one restart per domain every 6 hours.** I chose 6 h for three reasons:
- Each restart opens a new 72-hour SES window, so restarting more often finds nothing new.
- DNS changes usually show within a few hours.
- It caps the extra SES writes at 4 a day per domain.

The bound counts every "Check again" that queued a restart, and every restart the provisioner performed. It reads them from the append-only `CommunicationDomainCheck` history (`observed.dkimRestart.outcome` in REQUESTED or RESTARTED), so no job or domain row can reset it. A "Check again" inside the 6 h still runs the advisory DNS. Its reply says `DKIM_RESTART_TOO_SOON` with `nextAllowedAt`.

**State after a restart.** A performed restart moves the domain back to `AWAITING_DNS` with a fresh window:
- `verificationStartedAt = now` (database clock) and `checkCount = 0`;
- the next check runs at 2 minutes, then follows the normal 2/5/10/15/30-minute, then hourly, schedule.

A Tenant Admin's request that finds SES already `PENDING` also gets a fresh window. If SES already confirms everything, the domain goes straight to `VERIFIED`. A failed restart call (for example `SES_ACCESS_DENIED` while A2 lacks the action) reports FAILED; the domain stays timed out and the scheduled checks continue.

**Recorded and audited:**
- **History:** every relevant history row carries `observed.dkimRestart = { trigger: TENANT|SCHEDULED, outcome: REQUESTED|NOT_REQUESTED|RESTARTED|SKIPPED, code?, at, jobId? }`.
- **Tenant request:** `AuditLog` row `COMMUNICATION_DOMAIN_DKIM_RESTART_REQUESTED`, plus the existing `COMMUNICATION_DOMAIN_RECHECKED`, whose `after.dkimRestart` holds the outcome.
- **Performed restart:** a SYSTEM `PlatformAuditLog` row `COMMUNICATION_DOMAIN_DKIM_RESTARTED`, written by the new system job `communications-provisioner`. Before/after hold `state` and `dkimStatus`; metadata holds the domain, trigger and job id.

**Wizard** (`domain-detail.tsx` only; the WP-3O page was not edited):
- A timed-out domain shows **"Verification timed out — add the records, then Check again."** and a **Check again** button.
- The reply's `dkimRestart` drives one line, one of:
  - restart queued;
  - a check is running, try again in a minute;
  - "restarted at X, you can restart again after Y";
  - the default explanation, which also mentions the automatic 6-hourly check.
- The state's help text no longer says "ask your Super Admin". `GET /api/communications/domains/{id}` returns `dkimRestart { lastRestartAt, nextAllowedAt }` for timed-out domains.

## 2. Database clock (review M-8)

`claimProvisioningJobs` and `reportProvisioningResult` read `clock_timestamp()` once per transaction. That value drives:
- the due-job predicate;
- the 5-minute lease;
- the claim fence (`checkCommClaimFence`);
- the attempt and finish timestamps;
- the next-check schedule.

The app-clock `now` parameters were removed. `handleProvisioningOperation(operation, body)` and `reportProvisioningResult(request, { random? })` had no callers passing a time. The campaign leases were left to the other agent, as asked.

**Test:** `tests/comm-domain-provisioning-clock.test.ts`, with a scripted owner connection whose database clock is an hour away from the faked app clock. It checks three things:
- a claim's due parameter and lease come from the database clock;
- a lease live by the database clock is accepted while the app clock is past it;
- a lease expired by the database clock is refused (`CLAIM_EXPIRED`) while the app clock is before it.

Both PG smokes (below) ran the real code on the database clock.

## 3. Files

| File | Change |
|---|---|
| `packages/communication-contracts/src/provisioning.ts` | `DKIM_RESTART_MODES`, `DKIM_RESTARTABLE_STATUSES`, optional claim field `dkimRestart` (CHECK only, sent only when set, like WP-F's flag), step `RESTART_DKIM` |
| `apps/communications/src/provisioning/ses-client.ts` | `restartDkimVerification(domain)`, implemented as `PutEmailIdentityDkimAttributesCommand` with `SigningEnabled: true`. The interface is still create/read plus this one restart; no delete |
| `apps/communications/src/provisioning/adapter.ts` | `restartDkimIfNeeded`; option `dkimResolver` |
| `apps/communications/src/provisioning/dkim-dns.ts` (new) | Provisioner-side DKIM CNAME check (CNAME only; names built from SES tokens and must end with the domain; 2.5 s timeout each, in parallel; errors give LOOKUP_FAILED, so no restart) |
| `apps/communications/src/provisioning/workload.ts` | CHECK + `dkimRestart` runs the restart step before the read |
| `src/lib/communication-domains/schedule.ts` | `DKIM_RESTART_MIN_INTERVAL_MS` (6 h), `TIMED_OUT_CHECK_INTERVAL_MS` (6 h), `TIMED_OUT_CHECK_PERIOD_MS` (7 d), `nextTimedOutCheck`, `decideDkimRestart`, job-key prefix |
| `src/lib/communication-domains/projection.ts` | Scheduled checks for timed-out domains; fresh window on restart |
| `src/lib/server/comm-domain-dkim-restart.ts` (new) | History shape, job-key helpers, `lastDkimRestartAt` |
| `src/lib/server/comm-domain-provisioning.ts` | Database clock; `dkimRestart` at claim; restart projection, history and SYSTEM audit at report |
| `src/lib/server/comm-domains.ts` | "Check again" restart request (bounded, history, audit); `dkimRestart` in detail and in the reply |
| `src/lib/server/platform-audit.ts` | Action `COMMUNICATION_DOMAIN_DKIM_RESTARTED` (SYSTEM, tenant required); system job `communications-provisioner` |
| `src/lib/communication-domains/constants.ts`, `records.ts` | Audit name `DKIM_RESTART_REQUESTED`; help text |
| `src/components/communications/domains/domain-detail.tsx`, `types.ts` | Timed-out state, "Check again", restart line |
| `tests/communications-service/ses-standin.ts` | `PUT /v2/email/identities/{id}/dkim` (true sets PENDING; false gives 400); `failDkim()`; `dkimRestarts` counter |
| Tests | `provisioning-adapter.test.ts` (+8), `provisioning-workload.test.ts` (+4, stand-in), `comm-domain-rules.test.ts` (+7), `comm-domain-ui.test.ts` (+3), new `comm-domain-provisioning-clock.test.ts` (8) |
| `scripts/comm-domain-registry-smoke.ts` | Upgrade tree now holds **every migration from 0173 to the latest** (was 0173 only, which broke at the first claim after WP-F); a DKIM restart block; the feature-off step now makes PENDING jobs due too |
| `docs/communications-p2/p2-1-tenant-domains.md` §4, §7.3 | Dated notes; negative test 7 |
| `docs/communications-p2/RELEASE_RUNBOOK_P2_P3.md` F2, M2, owner inputs, G-W6 | Action added to `ClientIdentities` (identity/*); platform deny unchanged; negative test added; G-W6 closed |

**A2 (F2) as amended:** `ClientIdentities` now lists `ses:PutEmailIdentityDkimAttributes` on `arn:aws:ses:ap-south-1:433464105528:identity/*`. `DenyPlatformResources` still denies `ses:*` on `identity/unnatify.com`, `auth.`, `notify.`, `admin@unnatividya.com`, platform configuration sets and the platform tenant. New negative test: `put-email-identity-dkim-attributes --email-identity auth.unnatify.com` must give AccessDenied. p2-1 §4's draft already listed the action; I added a dated approval note.

## 4. Evidence (Node from the npx cache; logs `dkim-*` in the session scratchpad)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 22 changed files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (70 CRM / 30 service settings documented; no new setting) |
| `npm run test:comm` (no PG/Redis) | 43 files passed, 6 skipped; 528 tests passed, 44 skipped |
| Domain tests (rules, dns, routes, ui, internal routes, clock, platform-audit, platform-comm-resolution, email-setup, sender-rules, four provisioning suites, service) | 15 files, 273 tests passed |
| `scripts/comm-domain-registry-smoke.ts` on disposable PG 16.14 (127.0.0.1:55840, no unix socket, SCRAM) | **PASS**. Upgrade tree `0173 … 0205_comm_tenant_payload_handed_out.sql` (30 migrations) applied by the non-superuser owner; still HARDENED; all skipped on the rerun. The whole original service loop plus the DKIM block passed. Leftover DB/role count 0:0; no secret in the log |
| `scripts/comm-config-sets-smoke.ts`, same cluster (same claim/report code) | **PASS**, 0:0. It prints its known WP-H check-14 note, which is not from this work |

The cluster directory `…/scratchpad/dkim-pg` was stopped and deleted. The dev database was never used.

**The smoke's DKIM block, in order:**
1. PROVISION, then SES `failDkim`, then CHECK: `VERIFICATION_TIMED_OUT`, next check in about 6 h.
2. Scheduled check (`IF_DKIM_RECORDS_FOUND`, records absent): SKIPPED `DKIM_RECORDS_NOT_FOUND`, no PUT.
3. "Check again": restart job queued, pending check CANCELLED, AuditLog row written.
4. Second "Check again" two minutes later: `DKIM_RESTART_TOO_SOON` with `nextAllowedAt`; still one open job.
5. Claim `REQUESTED`: exactly one `PUT …/dkim {SigningEnabled:true}`, `AWAITING_DNS`, DKIM PENDING, `checkCount` 0, newer `verificationStartedAt`, next check in about 2 min, one SYSTEM PlatformAuditLog row (TENANT trigger, TIMED_OUT → AWAITING_DNS).
6. Timed out again, with DNS present: the scheduled check carries **no** restart (inside 6 h); still one restart.
7. SES verifies: `VERIFIED`.
8. The exact 10-row history sequence matched, including the `dkimRestart` entries. No DELETE request.

## 5. Not validated / notes

- **Real AWS.**
  - The SES v2 behaviour (re-enabling signing restarts verification and the status turns PENDING) follows the SDK 3.1179.0 model and the AWS description; the live service was not called.
  - If the read straight after the PUT still shows FAILED, the CRM still moves the domain to AWAITING_DNS (the restart call succeeded). The 2-minute check then settles it.
  - IAM: Access Analyzer and the negative test still have to run in F2.
- **Provisioner DNS.** The scheduled path needs the provisioner container to resolve public names. It already does, to reach `email.ap-south-1.amazonaws.com` over `comm-egress`. This is a deviation from the domain-setup slice's "lookups only in the CRM": the provisioner's signed CRM call has a 2.5 s budget, too short for DNS inside the CRM's report, and there is no CRM scheduler I could touch (`job-registry.ts` and `worker.ts` are off-limits). It is DKIM CNAMEs only, read-only, and tested with an injected resolver; it was not run against real resolvers.
- **No migration.** The tenant's restart request travels as the job's idempotency-key prefix (`dkim-restart:`); the scheduled mode is decided at claim. A dedicated job column would be cleaner if a later migration touches `CommunicationProvisioningJob`.
  - Migration numbers moved while I worked: `0205_comm_tenant_payload_handed_out.sql` now exists (another agent), and 0204 is absent.
  - The runbook's "0171–0203" migration moment needs the coordinator's update.
- **Scope limits.**
  - The restart covers `VERIFICATION_TIMED_OUT` only. A `DRIFTED` domain with DKIM FAILED is not restarted (drift keeps its existing rules).
  - The Super Admin list stays read-only; no restart button.
  - `DOMAIN-SETUP-REPORT.md`'s "Not built" line was left as history.
- **Release.**
  - The provisioner and CRM must ship from the same build: the claim's strict schema gains an optional field and a new step value. An old provisioner refuses a claim with `dkimRestart`, and an old CRM refuses a report with `RESTART_DKIM`.
  - A2 must contain the action before M2, or restarts end `SES_ACCESS_DENIED`. That is visible in the domain's `lastErrorCode` and history; nothing else breaks.
- **Records.** LEDGER and HANDOFF were not edited (off-limits).
