# Automations

## What it is

Workflow automations (AutomationV2 builder at `/dashboard/automations-v2`) triggered by record create/update, status/stage changes, form submissions, calls, email engagement and schedules, with conditions and steps: update field, create task/opportunity/case, add to list, assign/distribute, send email/SMS/WhatsApp, webhook ("wait" or "background"), app actions, run another automation, wait/delay, wait for engagement, split test, call with voice bot, case steps, commission/points/badges. Module key AUTOMATIONS. Journeys (multi-step marketing flows) are in [marketing.md](marketing.md).

## How it works

- Engine `automations-postgres.ts` runs in segments (`runAutomationInSegments`); events above the per-minute limit are **queued** in an event backlog (0156) instead of dropped; queue rows have leases (0154); webhook steps either wait inline (10 s timeout; failure stops the run at that step and keeps earlier steps' values) or go to the webhook outbox with retries (0155); GET webhooks fixed; run history shows errors.
- Step types are validated against a server allow-list (voice-bot wave A). System-started runs act as the automation's author (B18); add-opportunity picks a valid stage (B19).
- Email steps can use an approved template version (checked at go-live, rechecked at send, WORKFLOW intent with a stable idempotency key) or plain text; engagement triggers (delivered, opened, clicked, bounced, "Marked as spam", unsubscribed) fire exactly once per event per automation from `CommunicationMessageEvent` + `LeadContactFlagChange` via a per-workspace cursor; "Wait for engagement" step; journey throttle and quiet hours on the SES path; delayed fallback only on a confirmed failure (WP-3N, migration 0202).
- **WhatsApp template step** ([whatsapp.md](whatsapp.md#automations)): sends every template type; login codes only from here, at any hour; the first message goes from the step's number, else the workspace's default. Automations are not held to field rules (owner, 25 Dec 2026). "Update a field" on many records can leave them out when an admin ticks that box ([core-records](core-records.md)).
- Merge placeholders `{{…}}` in message steps (phase A decision 44). Writable fields are allow-listed (`automation-writable-fields.ts`).
- Long workspace suspension (> 7 days) cancels overdue steps and webhooks (0160).

## Owner decisions

- **27 Dec 2026, assignment rules:** "Fewest open records: stop counting closed records. The maximum per person uses the same count, so it changes too." Agent capacity's hours and limits apply to automatic assignment ([telephony.md](telephony.md)); working hours use the team page's list when a person has no main team ([access-permissions.md](access-permissions.md)).
- Phase A (3–4 Dec 2026): **3** publishing automations: admins only (journeys: admins or Marketing = Full); **5** apply assignment rules to form leads; **6** model-score conditions match nothing; **12** webhook and app-action steps published by admins; **13** automations that will fail: report only; **14** commission once per opportunity and partner; **15 + 17** per-step webhook mode "wait" (stop on failure, keep earlier steps) or "background" (outbox, retries), nested "wait" inside "Run another automation" accepted (N2); **16** queue events over the per-minute limit; **19** unsubscribe link in automation emails; **22** suspension rules; N1 journeys launched by admins or Marketing = Full.
- Round 1 (3 Oct 2026): form/automation archive and delete limited to the creator or an admin; builder Steps tab; draft autosave, explicit Publish, versions (decision 29).
- Voice-bot decision 26 (27 Oct 2026): the five unwired steps (distribute lead/opportunity, calculate_commission, award_points, evaluate_badges) left for later — **the 14 Dec UI review found execution branches for all five in `automations-postgres.ts` (U01 DONE-SOURCE)**; runtime behaviour not certified.
- WP-3N (14 Dec 2026, coordinator accepted): scanner/automated events ignored by open/click triggers and the wait step by default (builder switch to include them).

## Done

| Item | Status | Release |
|---|---|---|
| **Fewer technical words (27 Dec 2026):** the first step on the canvas says when the automation starts ("New lead", never `LEAD_CREATED`; `stepName` in `src/components/automations/trigger-types.ts`); recommended actions choose the list, owner and stage by name instead of an ID; the empty start box in task deadlines shows "Not tracked" in full | implemented locally | not committed |
| Triggers wired into lead/opportunity/activity create/update; AutomationV2 builder; enrolment (0032) | deployed | Jul–Oct 2026 |
| Phase A A3 (engine, webhooks wait/background, event backlog, migrations 0154–0156), FIX-A batch | deployed | `c606f5e` |
| B18/B19 system automations | deployed | `c606f5e` |
| WP-3N workflow integration (0202), engagement jobs | deployed | `sha-7eafaae` |
| MF-02: Frequency limits page wording covers automations | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| **Step picker and assignment rule (23–24 Dec 2026):** "Add automation step" has a search box and nine groups in two columns (`step-groups.ts`); the assignment rule window has five tabs and no inner scroll; its bin is "Archive" | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Assignment rules count open records only (27 Dec 2026):** "Fewest open records" and the maximum per person leave out closed records; a team's working hours also hold for people who are only on its team page list; Agent capacity is followed, and the test run says why a person was passed over. `distribution-engine.ts`, `scripts/assignment-capacity-smoke.ts`, `tests/distribution-engine-postgres.test.ts` | implemented locally, locally tested | — |

## Pending

- `processDueAutomationJobs` reads automations without a tenant context — must be fixed before `ENFORCE_TENANT_RLS=true` (phase F; G-W16).
- Unsubscribe triggers carry no campaign/link context (needs a message reference in the unsubscribe token) (WP-3N).
- Rolling a workspace back to LEGACY email makes template steps fail until switched to text (release note).
- Runtime certification of the five previously unwired steps (U01) (UI review).
- Phase A parked minors (status unverified): M1 migration 0160 isn't re-run safe; M3 backlog double execution after a lease expiry; M4 long-suspension cut-off misses abandoned RUNNING/SENDING claims; M5 `isSystemError` misclassifies data errors; M6 form fills take a second pooled connection mid-transaction; M7 side effects outside the run's transaction (`add_to_list`, case steps); `escalate_case` followed by another case step can self-wait (FIX-A report; final-review data-automations).
- BE-32 automations above 1,000 events/minute were silently dropped (now queued — verify for large imports); BE-19 overlapping ticks / timeouts don't stop work; ~~BE-16 sweeps stuck on skipped rows~~ (25 Dec 2026, local: tasks, cases, surveys, recommendations, campaign launches, "send another way" steps, app syncs, metrics, voice-bot pages; `scripts/recurring-jobs-smoke.ts`, 25 checks) (audit §4.1, phase F).
- App-action step `{{phone}}` with a format throws on a review-flagged lead (messaging M-9; unverified).
- Application triggers and actions in automations (MH-7, phase E).
- Old checklist (verified 22 Dec 2026): automation performance report done (#286); sub-automations, re-enrolment rules, destructive-action approval left; UX-46 selectors locally tested 23 Dec 2026 — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).
- Jobs that can still leave rows waiting, only with hundreds of workspaces (audit of all scheduled jobs, 25 Dec 2026): `automation.processEngagement` (over 200 workspaces), `communications.lowCreditAlerts` (over 500 credit accounts), `communications.executeCampaignRuns` (200+ runs waiting), `communications.expandCampaignAudiences` (five runs waiting for a snapshot), `dataQuality.processScheduledScan`, `cases.refreshAnalyticsSnapshots`, `retention.enforce`, `modules.processHealth` (20 to 50 workspaces that always fail).

## Known issues / risks

- Bulk do-not-contact changes don't fire lead-updated automations.

## Where the code is

`src/lib/repositories/automations-postgres.ts`, `src/lib/server/{automation-*.ts,webhook-outbox,automation-engagement}.ts`, `src/app/dashboard/automations-v2/`, `src/components/automation/`, `src/components/automations/`. Migrations 0032, 0154–0156, 0160, 0202. Tests `tests/automations-postgres.test.ts`; smokes `scripts/automation-*`.

## Older sources

`phase-a/a3-automations.md`, `phase-a/work-log/final-review/data-automations.md`, `reports/FIX-A-report.md`, `communications-phase-0/B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md`, `communications-p3/reports/WP-3N-REPORT.md`, `UI_BACKEND_PARITY_AND_ML_AUDIT.md` (U01), `VOICE_BOT_PLAN.md` §11.
