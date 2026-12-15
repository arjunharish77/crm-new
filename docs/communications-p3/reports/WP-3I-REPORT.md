# P3 WP-3I (A/B tests and resends): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3I and §6.10, spec §14 (A/B and resend rules), and the owner's per-run budget ruling (P3-12) applied to WP-3F's engine. It also covers the automation `split_test` finding.

**Owner decisions applied:**
- **Q7:** tracking is on by default for marketing. Opens and clicks are only meaningful when tracking is on, so the opens and clicks metrics, and every resend, need `trackingMode = ON`.
- **Q10:** the author picks the winner. An optional rule (highest rate at the end of the window) is always labelled *"Selected by rule (highest … rate after N hours), not proof that it is better."* Nothing claims significance.
- **Q11:** resends to non-openers are **unlimited**. Each resend is a new run linked to the original, and the caveat must be acknowledged on every request.
- **Q14:** there is no default frequency limit, so none is added. A frequency limit a tenant sets belongs in the shared WP-H eligibility loader, which the send intent applies.
- **P3-12:** the budget cap applies **per run**. Follow-up runs (remainders and resends) spend from their original run's budget.
- **"Do not Email" (P2 ledger, last entry):** eligibility is re-checked at send by the send intent, at intent and again at claim, through the shared loader. The e2e proves leads flagged after the test, and after a resend was requested, are excluded with `DO_NOT_EMAIL`.

**State:**
- **Implemented and tested locally:** unit tests plus a native e2e on a disposable PostgreSQL 16 and a throwaway Redis, with the **real communications service** and the loopback SES stand-in, run in **both `ENFORCE_TENANT_RLS` modes**.
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated. Nothing reached SES.
- No git write, `npm install`, AWS, VPS or Docker. `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `comm-send-intent.ts`, `comm-preferences.ts`, `communications.ts`, the analytics/report files, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and the HANDOFF were not touched.

## 1. Design

### 1.1 Variants (2–5) and the frozen settings

**The draft:** `MarketingCampaign."abTest"` (new jsonb column) holds:
- variants B–E: subject, template, sender (any of them may differ from A; sender variants are allowed by the spec);
- `testPercent`: 10–50, or 100, which splits the whole audience with no remainder;
- `metric`: CLICKS, OPENS or CONVERSIONS;
- `windowHours`: 4–168;
- `winnerRule`: MANUAL (the default) or HIGHEST_RATE;
- a **seed** the server generates on the first A/B edit and keeps across edits. It is never accepted from a request or shown by the API.

Variant A stays in the campaign's own subject, template and sender columns. A change to the A/B settings is a material edit: an approved campaign goes back to DRAFT. The DB trigger `marketing_campaign_ab_frozen` refuses the change outside DRAFT.

**Submitting freezes it into the version:**
- `content.variants` holds A..E with even integer weights (50/50, 34/33/33, …); WP-3A's `MarketingCampaignVariant` rows are written for each variant.
- `content.abTest = { schema: 1, testPercent, metric, windowHours, winnerRule, seed }`, so the predeclared metric and window are part of the content hash.
- Single-variant versions are unchanged: no `abTest` key, and the same hash as before.

**Submit validation** (`abDraftErrors`):
- 2–5 variants with keys B, C, D, E in order;
- each variant needs a subject, and a template or the campaign body;
- no two variants may be identical;
- opens and clicks need tracking ON;
- the conversions rule is refused until WP-3L enables conversions (`AB_RULE_METRIC_UNAVAILABLE`);
- a remainder phase is refused on recurring campaigns (100 % splits are allowed);
- the seed must be present;
- **variant E is refused until the send intent accepts it** (`AB_VARIANT_KEY_UNSUPPORTED:E`; see §6).

The references to variant templates and senders are checked against this workspace. WP-3D's audience freeze already reads all variants for field permissions.

### 1.2 Stable randomised buckets (P3-E4)

- **The formula:** `bucket = first 8 bytes of HMAC-SHA256(key = seed, message = runId + "\n" + SHA-256(normalisedAddress)) mod 10,000`. It is deterministic, so expanding or assigning again gives every recipient the same bucket. The e2e recomputes all 1,000 buckets independently and finds **0 mismatches**.
- **Test group:** buckets below `testPercent × 100`, split into equal bucket ranges per variant in version order. The rest are **held**.
- **When it happens:** assignment runs **after eligibility**, on WP-3D's EXPANDED run, before its first chunk. Every variant therefore has the same eligibility rules.
- **How it runs:** in bounded batches of up to 1,000 rows, at most 5 per turn, under the run lock. Test rows keep `READY` with their `variantKey`; held rows become `status = HELD` (eligible, never dispatched by this run). A `VARIANTS_ASSIGNED` run-history row records `{assigned: {A, B, …}, holdout}`.
- **The key includes the run id**, as the brief specifies. Each recurring occurrence therefore shuffles independently. A remainder reuses its test run's buckets.

### 1.3 Dispatch: one intent per chunk and variant

- **One variant per chunk:** each chunk is a single variant, sent with that variant's template or subject and its **sender**. The chunk's recipients and the outbox rows carry the variant (`campaign.variantKey`, the existing WP-3F field).
- **Alternation:** A/B runs rotate between the variants that still have ready rows (`lastVariant` is kept in `dispatchState`), so no variant is systematically sent earlier. The e2e checks that chunks alternate A, B.
- **Warm-up per sender domain:** the warm-up allowance is read for the chunk's own sender domain.
- **Start checks per domain:** the run-start checks now pass the gate and reputation for **every variant's sending domain**.
- **Crash recovery** keeps working: a chunk's variant is read back from its frozen recipients.

### 1.4 Test, then remainder

1. **The test run completes** (`completeRunIfSettled`). An A/B test run with held rows, ending COMPLETED or PARTIAL, gets **one** `REMAINDER` run:
   - it is created DUE, with parent = the test run;
   - `releaseAt` = the end of the window, which runs from the test run's completion for `windowHours`;
   - `statusReason` is `AWAITING_WINNER`;
   - a unique index allows one remainder per test run.
2. **The campaign stays RUNNING**, because a DUE run is active. The author is notified ("A/B test sent", with the end of the window).
3. **At window end the start job picks the remainder up:**
   - **HIGHEST_RATE rule:** it computes the results up to the end of the window and picks the **strictly** highest rate. A tie, no data or an unavailable metric means no pick. The pick is recorded with its "not proof" label (`WINNER_SELECTED`) and the author is notified.
   - **Otherwise (MANUAL, or the rule couldn't choose):** the author is asked once (`COMM_CAMPAIGN_AB_PICK_WINNER`) and the remainder is **parked** (`releaseAt` + 100 years).
4. **The author picks:** `POST …/ab-winner { action: "select", variantKey, early?, reason? }`.
   - Choosing before the window ends is refused with `AB_WINDOW_OPEN` (409, with `earliestAt`) unless `early: true`, which is recorded.
   - The choice stores the counts and rates the author saw, sets `releaseAt = now` and is audited.
   - `{ action: "skip" }` sends nothing more. The remainder is CANCELLED and the campaign follows the test run's outcome.
5. **The remainder starts** like any DUE run:
   - the run-start re-checks run;
   - its recipients are **materialised from the parent's held rows**, never from a second expansion. This happens in bounded batches of 2,000; the run stays DUE until they are all written;
   - it then goes straight to EXPANDING with `cursor.phase = EXPANDED`, and the WP-3F engine sends the chosen variant.
6. **When the remainder ends**, the campaign takes the worse of the remainder's and the test run's outcomes.
7. **No staleness rule** (Q8) applies to follow-up runs: they are explicit follow-ups, not scheduled occurrences.

### 1.5 Results (no significance claims)

`GET /api/communications/campaigns/[id]/ab-results` returns, per test run:
- the metric and its label (opens are labelled "(estimate)");
- the window `{startsAt, endsAt, ended}`, the test percentage, the holdout and the rule (with its label);
- per variant: assigned recipients, messages (cancelled ones excluded), delivered (DELIVERED or COMPLAINED), unique opens, unique clicks, conversions (`null`), the rate on the variant's **own delivered** messages, and the difference from A in percentage points;
- the remainder and its winner;
- the caveats.

**The caveats** (fixed text, unit-tested):
- always: "This shows what happened in this send. It does not prove that one version is better; differences of this size can happen by chance.";
- for opens: "Opens are estimates…";
- for clicks: "Some clicks come from security scanners…";
- for conversions: "Conversions aren't available yet…" until WP-3L.

A unit test scans every string literal of the service, the engine's notifications, the campaign service and the routes for significance, confidence, p-value, "statistically" and "proven".

### 1.6 Resends to non-openers (Q11)

**Preview:** `GET …/runs/[runId]/resends?basis=NOT_OPENED|NOT_CLICKED` returns:
- the caveat, and the minimum delay;
- `earliestAt`, the estimated recipients now, and the budget left;
- the number of previous resends, whether one is in progress, and `problems`.

**Request:** `POST …/runs/[runId]/resends { basis, sendAt?, acknowledgeCaveat: true }` creates a `RESEND` run:
- DUE at `sendAt`, which defaults to the earliest allowed time;
- `executionOwnerId` = the requester;
- it is audited.

**Rules:**
- **Allowed parents:** ONE_TIME, RECURRING or REMAINDER runs (not a resend of a resend) that are COMPLETED or PARTIAL.
- **Campaign state:** RUNNING, SCHEDULED, COMPLETED or PARTIAL.
- **Version:** the run's version must still be the approved one.
- **Category and tracking:** MARKETING only, and **tracking ON** (`RESEND_REQUIRES_TRACKING`).
- **Reputation:** a workspace or domain that is RESTRICTED or PAUSED blocks the resend (plan §6.11).
- **Budget:** a resend is refused when the original run's budget is exhausted.
- **Caveat:** it must be acknowledged on every request (`RESEND_CAVEAT_NOT_ACKNOWLEDGED`).
- **Timing — minimum delay 24 hours** (`RESEND_MIN_DELAY_HOURS`): a resend starts at least 24 hours after the **latest send of the family** (the original run and its resends that weren't cancelled before starting). Earlier gives `RESEND_TOO_EARLY` (409, with `earliestAt`). Why 24 hours: it is the plan's default, it leaves time for most real opens to arrive, and it stays relevant.
- **One active resend per original run at a time** (`RESEND_IN_PROGRESS`). There is **no count limit**.

**Who gets it.** The audience is computed **at start**, not at request:
- the parent's recipients whose message was accepted and is DELIVERED;
- never bounced or complained anywhere in the family;
- with no OPEN or CLICK (for not-opened), or no CLICK (for not-clicked), on any message of the family to that address.

Suspected automated opens count as opens (conservative). Each person gets the variant they were originally sent. Do not Email and suppression are re-checked by the send intent at intent and claim.

**How it runs:**
- A resend may run while its campaign is COMPLETED, PARTIAL or SCHEDULED. It **never moves the campaign's state**, and doesn't keep a campaign RUNNING.
- Pausing or cancelling a RUNNING or SCHEDULED campaign stops its resends with it.
- **Cancelling one follow-up run:** `POST …/runs/[runId]/cancel` cancels a resend or remainder that hasn't finished. This is the way to stop a resend on a COMPLETED campaign. Queued messages no claim has taken are cancelled with their credits released, through WP-3F's claim-safe writer.

**Approval:** a follow-up sends the **approved version's** content to part of the approved audience within the original run's budget, so it is **not approved again**. The run start re-checks it with `recheckFollowUpApproval`, which is WP-3H's pure recheck where a COMPLETED or PARTIAL campaign still counts as approved for its approved version (same hash and level checks). *Judgement call for the coordinator:* the plan says "approval policies apply to the resend unless it was part of the approved version".

### 1.7 Per-run budget (P3-12): WP-3F changed

- **Before:** WP-3F's `creditsUsedByVersion` summed every run of the approved version. It is replaced by `runBudgetRemaining` → `budgetRootRunId` + `creditsUsedByRunFamily`.
- **The budget family** is the run's root (itself, or the original run for a REMAINDER or RESEND, walked up `parentRunId`) plus every run below it. Each recurring occurrence therefore gets the whole cap. A remainder and the resends of a test run and its remainder share the test run's cap.
- **Native proof (e2e §3):**
  - two occurrences each sent 50 under a cap of 60;
  - a resend of occurrence 1 sent the 10 left and stopped `BUDGET_EXHAUSTED`;
  - captured credits: occurrence 1 + its resend = 60, occurrence 2 = 50.
- **In the A/B scenario** the resend sent exactly the 204 credits left of 1,200, after the test (197) and the remainder (799).

### 1.8 Automation `split_test` (finding fixed here; small)

`automationBranchLabelForNode` used `Math.random()`. It was called twice per step, once to choose the path and once for the step log, so the log could disagree with the path taken.

It now uses `src/lib/automation-split-test.ts`: SHA-256 of (automation id, record type, record id, step id). The same record always takes the same branch of a step, the log matches the path, and a resumed run doesn't re-roll.

Also, `roll < cumulative` replaces `<=`, so a 0 % branch is never chosen. Unit tests cover stability, an even 50/50 within 3 % over 20,000 records, and the absence of `Math.random` in the engine.

WP-3N still owns the journey send step and engagement triggers.

## 2. Migration 0200 (`migrations/0200_communication_campaign_ab_resend.sql`)

**Number:** the brief named 0198, but it is the tenant branding work. I used 0199, and the coordinator renamed it to **0200** because it clashed with WP-3L's `0199_communication_analytics.sql`.

**No dependency on 0199.** 0200 touches only the campaign, run, recipient, variant, run-history and outbox tables. The e2e applies the full chain and asserts that 0199 analytics is recorded as applied before 0200.

**General:** it is additive and idempotent, runs in one transaction (`lock_timeout` 5 s, `statement_timeout` 120 s), works as the non-superuser owner, and creates no role or table.

**Changes:**
- **`MarketingCampaign."abTest"`:** a jsonb object ≤ 16 KB, 1–4 variants, engine campaigns only. Trigger `marketing_campaign_ab_frozen` (`before update of "abTest", "status"`, enabled always) refuses a change outside DRAFT with `CAMPAIGN_CONTENT_LOCKED`. It is a separate trigger, so 0193's guard function isn't redefined again.
- **Variant keys A–E** (looked up by definition and replaced):
  - the variant table check becomes `MarketingCampaignVariant_key_range`;
  - the recipient `p3_values_check` is recreated identically except for the key range. It is added NOT VALID, then validated;
  - the outbox `campaign_variant_check` stays NOT VALID, as 0186 left it.
- **`MarketingCampaignRunEvent` kinds:** adds `VARIANTS_ASSIGNED`, `AWAITING_WINNER`, `WINNER_SELECTED` and `MATERIALIZED`. The constraint becomes `…_kind_range`. The append-only trigger and grants are unchanged.
- **New indexes:**
  - `MarketingCampaignRun_one_remainder_key`: unique on `parentRunId` where `kind = 'REMAINDER'`;
  - `MarketingCampaignRun_parent_idx`;
  - `MarketingCampaignRecipient_followup_source_idx` on `(runId, id)` where status is QUEUED or HELD.
- **RLS and grants:** unchanged, because there is no new table. **The four hardening lists need no change**: there is no new append-only table, and `MarketingCampaignRunEvent` is already in all four.

**Proved natively in both modes:**
- applied by the non-superuser owner after hardening, and still HARDENED;
- a rerun is skipped, and the body re-runs as the owner;
- as the restricted login: the database refuses a second remainder; accepts variant E and refuses F; refuses an A/B change on a COMPLETED campaign; refuses an UPDATE of a `VARIANTS_ASSIGNED` row; and isolates runs and history by workspace.

**Release order:** 0200 must be applied before the CRM image that reads `abTest`. The previous image keeps working: it never reads the column, writes E or writes the new kinds.

## 3. Files

**New:**

| File | What |
|---|---|
| `migrations/0200_communication_campaign_ab_resend.sql` | §2 |
| `src/lib/communication-campaigns/ab-test.ts` | Pure: buckets, assignment, even weights, draft validation, results maths, rule pick and label, window, resend timing and basis, caveats and forbidden wording, `worseOutcome`, `CONVERSION_METRIC_AVAILABLE` |
| `src/lib/server/communication-campaign-followups.ts` | DB half: variant assignment, next variant, remainder creation, follow-up materialisation, resend source and count, budget family, per-variant tallies |
| `src/lib/server/communication-campaign-ab.ts` | Person-facing: results, winner select or skip, resend preview and request, cancel a follow-up run, run list |
| `src/lib/automation-split-test.ts` | Deterministic split roll |
| `src/app/api/communications/campaigns/[id]/ab-results/route.ts` | `GET`: results |
| `src/app/api/communications/campaigns/[id]/ab-winner/route.ts` | `POST`: select or skip |
| `src/app/api/communications/campaigns/[id]/runs/route.ts` | `GET`: runs |
| `src/app/api/communications/campaigns/[id]/runs/[runId]/resends/route.ts` | `GET`: preview; `POST`: request |
| `src/app/api/communications/campaigns/[id]/runs/[runId]/cancel/route.ts` | `POST`: cancel a follow-up run |
| `scripts/comm-campaign-ab-resend-e2e.ts` | Native e2e (§4) |
| `tests/comm-campaign-ab.test.ts` | Pure: 34 tests |
| `tests/comm-campaign-ab-runs.test.ts` | Engine and follow-ups with stand-ins: 15 tests |

**Changed:**

| File | Change |
|---|---|
| `src/lib/server/communication-campaign-execution.ts` | Follow-up start (`startFollowUpRun`: winner, rule, park, materialise; no staleness); A/B assignment before the first chunk; one variant per chunk with rotation and the variant's sender domain; per-run budget; variant on link and recovery; remainder at test completion; resends excluded from the campaign's active runs and transitions; the remainder outcome combined with the test run's; dispatch discovery admits resends on SCHEDULED, COMPLETED or PARTIAL campaigns; the `ASSIGNING` turn |
| `src/lib/server/communication-campaign-run-control.ts` | `VersionFacts.variants` / `abTest`, `variantFacts`; start checks per variant sender domain; `recheckFollowUpApproval`; `cancelRuns` (campaign-wide or by ids; `onCampaignCancelled` delegates); new run-event kinds |
| `src/lib/server/communication-campaigns.ts` | `abTest` column (seed kept server-side, not shown); A/B validation at submit, with the intent's accepted keys (`sendIntentVariantKeys`, read from `sendIntentRequestSchema`); variant references; new error codes; `withCampaignAccess`, `campaignAuditor`, `parseCampaignInput` |
| `src/lib/server/communication-campaigns-http.ts` | `earliestAt` in error bodies |
| `src/lib/communication-campaigns/version.ts`, `schemas.ts` | Variants B–E, `abTest` in the draft and the version; request schemas (`abTest`, `abWinnerSchema`, `resendSchema`, `runCancelSchema`) |
| `src/lib/repositories/automations-postgres.ts` | Deterministic `split_test` |
| `scripts/comm-campaign-execution-e2e.ts` (WP-3F) | Port guard also accepts WP-3I's ports (55740–55749, Redis 6400); per-run budget comment |
| `tests/comm-campaign-run-control.test.ts`, `tests/comm-campaign-intent-links.test.ts` (WP-3F) | Updated for `cancelRuns` and `VersionFacts.variants` |

## 4. Checks run

Node was taken from the given PATH. Logs are in the scratchpad: `/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/p3i-*.log`.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 (`p3i-tsc-4.log`; after the rename too) |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 22 changed or new TS files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting) |
| WP-3I tests + affected suites + `log-redaction-guard` (36 files: all `comm-campaign-*`, approvals, approval inbox, audiences, automations, migrate runner, harden script, schema governance, inbuilt reports, WP-J send intent, job registry, migrations-applied) | **507/507 passed** |
| `scripts/comm-campaign-ab-resend-e2e.ts`, `ENFORCE_TENANT_RLS=true` (disposable PG16 :55740, `unix_socket_directories=''`, SCRAM; Redis 127.0.0.1:6400) | **PASS, 12 checks** (`p3i-e2e-true-4.log`); generated DB/role count 0:0 |
| The same, `ENFORCE_TENANT_RLS=false` | **PASS, 12 checks** (`p3i-e2e-false-4.log`); generated DB/role count 0:0 |

**Not run:**
- the full vitest suite;
- WP-3F's own e2e: its port guard now allows a re-run on these ports, but it was not run. Its budget scenario (one run) is unchanged under per-run accounting;
- a browser;
- real SES;
- loads beyond about 2,500 recipients.

### 4.1 What the e2e proves

Each mode applied the full chain: WP-3L's 0199 analytics is applied before 0200 (asserted from `SchemaMigration`). The run with `ENFORCE_TENANT_RLS=true` did tenant work on the NOBYPASSRLS runtime login; the run with `false`, on the app login. The figures below are from the `true` run; the `false` run differs only in the bucket counts (A 103, B 101, 796 held).

1. **Migration:** 0200 applied by the non-superuser owner after hardening; still HARDENED; a rerun skipped; the body re-runs as the owner.
2. **Submit:** 2 variants frozen with weights 50/50, differing in subject, template and sender. The metric CLICKS and the 4-hour window are frozen in the version with the server's seed; the API doesn't show the seed. The database refuses an A/B change outside DRAFT.
3. **Buckets:** 1,000 eligible leads → A 101, B 106, 793 held (the `false` run: 103 / 101 / 796). Every bucket and variant equals an independent recomputation from (run, address hash, seed).
4. **Test phase:**
   - single-variant chunks alternating A, B;
   - each snapshot has its own variant's subject, button text and sender (`news@` / `admissions@`);
   - the real service sent each message once;
   - test run COMPLETED with `abHoldout` 793;
   - the REMAINDER was DUE until window end (±5 s), and the campaign stayed RUNNING.
5. **Results:** DELIVERY projected for every message; clicks A 5, B 15; opens A 30, B 25.
   - delivered, unique clicks and opens are exact; rates on each variant's own delivered messages; the difference from A shown;
   - the first caveat is the fixed text; the window is still open; no significance wording;
   - another workspace's manager gets `CAMPAIGN_NOT_FOUND`.
6. **Winner:**
   - choosing early is refused with `AB_WINDOW_OPEN` (with `earliestAt`), and the Approve-only user gets `FORBIDDEN`;
   - at the moved window end the author is notified once and the remainder parked; not picked again;
   - the author picks B (manual, `early: false`); a second pick gets `AB_WINNER_ALREADY_CHOSEN`.
7. **Remainder:**
   - 793 rows materialised from the held rows; 789 sent version B;
   - **4 leads flagged Do not Email after the test were excluded `DO_NOT_EMAIL` at send**;
   - 996 distinct recipients across both phases, nobody twice; campaign COMPLETED.
8. **Resend to non-openers of the remainder:**
   - preview: estimated = delivered − 340 engaged; budget left = 1,200 − used; the caveat text; `earliestAt` = remainder finish + 24 h;
   - refused without the caveat acknowledged (`RESEND_CAVEAT_NOT_ACKNOWLEDGED`), too early (`RESEND_TOO_EARLY` with `earliestAt`), and a second request while one is active (`RESEND_IN_PROGRESS`);
   - not started before its time;
   - after the delay was moved, 10 late openers and 3 new Do not Email leads were left out at start or send;
   - **204 sent = exactly the A/B run family's remaining budget**, then `BUDGET_EXHAUSTED` → PARTIAL;
   - never to an opener, a clicker or a Do not Email lead; each person got version B; the real service sent each once;
   - the campaign stayed COMPLETED; the next preview gives `RESEND_BUDGET_EXHAUSTED` and earliest = this resend's finish + 24 h.
9. **Per-run budget, recurring:** cap 60, 50 leads.
   - occurrence 1 sent 50 (COMPLETED; the campaign stayed RUNNING for occurrence 2);
   - occurrence 2 sent **50** on its own cap. Per-version accounting would have allowed 10;
   - campaign COMPLETED;
   - resend of occurrence 1 (30 non-openers): 10 sent → PARTIAL `BUDGET_EXHAUSTED`;
   - captured credits: occurrence 1 + resend = 60, occurrence 2 = 50;
   - a resend of occurrence 2 was cancelled on its own; cancelling a main occurrence gives `RUN_NOT_CANCELLABLE`.
10. **Tracking OFF:** a resend is refused with `RESEND_REQUIRES_TRACKING`. The run list shows ONE_TIME, REMAINDER and RESEND.
11. **Restricted login:**
    - a second REMAINDER for the same test run is refused;
    - variant E is accepted and F refused;
    - an A/B change on a COMPLETED campaign is refused (`CAMPAIGN_CONTENT_LOCKED`);
    - a `VARIANTS_ASSIGNED` history row can't be updated;
    - another workspace sees 0 runs and 0 history rows.

The cluster (PG 16 :55740), Redis :6400 and storage were removed afterwards.

**Opens and clicks are a stand-in.** The CRM has no SES open/click ingestion yet: `comm.provider_event_inbox` accepts neither type. The e2e therefore writes PROVIDER OPEN/CLICK rows straight into `CommunicationMessageEvent`, the table the projection's timeline hook writes them to. Everything else is real: the send intent, the service, the DELIVERY projection, credits and DNC.

**Recurring occurrences are simulated:** WP-3A's submit still refuses recurrence. The second occurrence's run is inserted the way WP-3E's materialiser writes one.

**The 4-hour window and the 24-hour delay are moved, not waited:** `releaseAt` and the window end are moved into the past by SQL.

## 5. Job entries

**None new.** Follow-up runs start in WP-3F's `startDueCampaignRuns`, and variant assignment happens in its dispatcher. Both are already in `communications.executeCampaignRuns` (`processCampaignExecution`). No change is needed in `job-registry.ts` or `scripts/worker.ts`.

## 6. What other packages need

### WP-3L (analytics)

- **Conversions:** `loadVariantTallies` (`communication-campaign-followups.ts`) returns `conversions: null`. WP-3L should:
  - supply distinct attributed conversions per (run, variant), from `LAST_ELIGIBLE_COMMUNICATION_CLICK v1` touches carrying the run and variant;
  - flip `CONVERSION_METRIC_AVAILABLE` in `ab-test.ts`.

  The conversions rule and rate then work, and the caveat switches to "attributed, not caused".
- **Opens and clicks:** A/B results and the resend audience read **PROVIDER `OPEN`/`CLICK` rows in `CommunicationMessageEvent`** (per outbox message, with `occurredAt`). The SES Open/Click ingestion must write them there (the comm inbox's `eventType` check and the projection need the two types). Without it, rates are 0 and every delivered recipient counts as a non-opener.
- **Dimensions:**
  - `CommunicationOutbox.campaignRunId` + `campaignVariantKey`, now A–E;
  - run `kind` (ONE_TIME, RECURRING, REMAINDER, RESEND) with `parentRunId`;
  - `MarketingCampaignRecipient.bucket` / `variantKey`; held A/B rows are `status = HELD` with a NULL variant.
- **Rollups:** a campaign's totals sum all its runs, including remainders and resends. Variant rollups should group by `campaignVariantKey`. Test-phase comparisons should use only the **test run** (the remainder sends one variant, so including it biases the comparison).
- **Messages cancelled by a pause** remain excluded from denominators, as before.
- **Run history kinds:** `VARIANTS_ASSIGNED` (details `{assigned, holdout, testPercent, windowHours, winnerRule}`), `AWAITING_WINNER`, `WINNER_SELECTED` (`{variantKey, early, metric}`), `MATERIALIZED`.
- **Run fields:** `reasons.winner` on the remainder holds `{variantKey, method: MANUAL|RULE, label, selectedBy, selectedAt, early, resultsAtSelection}`. `reasons.basis` / `sequence` are on resends.

### WP-J owner (`comm-send-intent.ts`, off-limits here)

For a fifth variant, change the campaign field's pattern: `variantKey: z.string().regex(/^[A-D]$/)` → `z.string().regex(/^[A-E]$/)`, and update the assertion in `tests/comm-campaign-intent-links.test.ts` that expects "E" to be refused.

The database already accepts E (0200). Submit detects the change automatically (`sendIntentVariantKeys`) and stops refusing variant E.

### WP-3O (UI)

- the A/B editor (variants, test %, metric, window, rule);
- the results view, always showing the caveats array;
- the winner chooser, with an "early" confirmation when `AB_WINDOW_OPEN`;
- the resend dialog: preview `problems`, the caveat, a required acknowledgement checkbox, `earliestAt`;
- the runs list, and cancelling a follow-up run;
- show `earliestAt` from 409s.

### WP-3G (dry run)

A per-variant allocation estimate is `testPercent / variants` of the eligible recipients, with the rest held. Use `assignBucket` for an exact preview if a run id exists.

### WP-3K

Resends and remainders are refused or held by the same reputation checks: a RESTRICTED workspace holds all marketing.

### WP-3N

The journey `split_test` is now deterministic. Journey send steps and engagement triggers remain.

## 7. Limits and open points

- **Variant E** waits for the one-line WP-J change (§6).
- **Opens and clicks are not ingested yet** (§6, WP-3L). Until they are, resends treat every delivered recipient as a non-opener, so the "not opened" set is the whole delivered set. The caveat says opens are unreliable, but the coordinator should consider gating resends until ingestion ships.
- **No new approval for follow-ups** (§1.6): to confirm.
- **A resend on a COMPLETED campaign** can be stopped only with the run-cancel route; there is no pause for it. A remainder exists only on non-recurring campaigns.
- **A test run that FAILED** gets no remainder: its held recipients are never sent, and the count is shown as `abHoldout`.
- **Buckets include the run id** (brief), so the same person may get different variants on different recurring occurrences. The plan's alternative (recipient-keyed, stable across runs) would be a one-line change in `assignVariantsBatch`.
- **Records:** this folder's LEDGER and HANDOFF were not updated, by instruction. Suggested notes: D08 (A/B and resends) implemented and locally tested; T14 (resend and remainder lifecycle) locally tested; T01 (follow-up runs isolated) locally tested.
