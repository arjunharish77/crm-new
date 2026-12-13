# B16 / B17: communication producers

**12 December 2026 — P0 local implementation, P0-30.** This slice reviewed every path that queues a message through `queueCommunicationForTenant`. Requirements touched: D04/D08/D19/D21 and T01/T11/T12/T25 prerequisites; all D01–D23/T01–T30 remain mandatory. No migration, schema, environment, dependency, production, normal-development database, provider or website change.

## Caller map (actual code, 12 December 2026)

Every producer goes through `queueCommunicationForTenant` in [communications.ts](../../src/lib/server/communications.ts). In one transaction, that function:
- runs suppression and opt-out checks, plus fatigue/exclusion windows for marketing and automation;
- checks template tenant, channel and approval;
- reserves the monthly allowance;
- inserts the outbox row and message activity;
- records a SUPPRESSED event and the immediate fallback.

Delivery-time quiet hours and throttles are applied by the B10 worker.

| Producer | Actor passed | Supplied client | Provider/sender from | Before this slice |
|---|---|---|---|---|
| Manual record message ([manual-messages.ts](../../src/lib/server/manual-messages.ts), `POST /api/communications/outbox`) | Signed-in user; recipient must be the record's own address (A4-9/10) | Own transaction | Never caller-supplied | OK |
| AI confirm-and-send ([ai-assistant.ts](../../src/lib/server/ai-assistant.ts)) | Signed-in user | Own | Not supplied | OK |
| Automation / journey send step ([automations-postgres.ts](../../src/lib/repositories/automations-postgres.ts)) | Run actor | Run transaction | Not supplied | OK. A system-triggered run passes the system actor, now handled (B17) |
| Case automation acknowledgement/response | Run actor (system for system-triggered runs) | Savepoint (`bestEffort`) | Not supplied | Failed for system runs (B17) |
| Case macro reply ([case-macros-postgres.ts](../../src/lib/repositories/case-macros-postgres.ts)) | Signed-in user | Own | Not supplied | OK |
| Report schedule email ([report-schedules-postgres.ts](../../src/lib/repositories/report-schedules-postgres.ts)) | Schedule owner | Own, per recipient | Not supplied | OK (B10 covers the worker side) |
| Marketing campaign launch and test send ([marketing-communications.ts](../../src/lib/server/marketing-communications.ts)) | Campaign actor with change source CAMPAIGN | One transaction per recipient (A4-7) | **Campaign row** | References never validated (B16) |
| Case survey job ([case-survey-postgres.ts](../../src/lib/repositories/case-survey-postgres.ts)) | `{ id: "system" }` | None; marker written separately | Not supplied | **Always failed and was swallowed** (B17) |
| Worker final-failure fallback (`processCommunicationOutbox`) | `{ id: "system" }` | None | Not supplied | **Always failed and was swallowed** (B17) |
| Inbound case auto-acknowledgement ([case-inbound-postgres.ts](../../src/lib/repositories/case-inbound-postgres.ts)) | `{ id: "system" }` | None | Not supplied | Unreachable: inbound case creation itself failed (B17) |

## Measured gaps (before any change)

A new native probe, [communication-producer-check.ts](../../scripts/lib/communication-producer-check.ts), ran in the generated PG16.14 harness. Expanded ID-only audit exited **2 for B16 and B17**.

**B16: campaign save and queue-time references.**
- **Cross-tenant overwrite (legacy mode = how production runs):** `upsertMarketingCampaignForTenant` used `insert … on conflict (id) do update` with no tenant condition. A tenant admin who sent another workspace's campaign ID:
  - skipped the "started campaigns are locked" rule, because the tenant-scoped lookup found nothing;
  - overwrote that **running** campaign's content, audience, sender and provider;
  - attached a step row to it.

  Restricted mode blocked it, with a raw RLS error. The attacker needs the foreign campaign's random UUID, so this is not trivially exploitable, but it is exactly the forged-ID case T01 requires us to deny.
- Foreign or wrong-channel `senderIdentityId`, `providerConfigId` and `templateId` were accepted at campaign save. The global FKs only check that the ID exists in some workspace. A foreign or mismatched sender or provider was also accepted at queue time. The worker scopes its lookups by tenant, so nothing leaked across workspaces, but the message silently went out from the default sender/provider.
- Campaign save was several separate statements. An injected step-insert failure left the campaign with the new body and **0 steps**.

**B17: system-originated messages.** The fake `"system"` id was written into columns that reference `"User"(id)`, so the foreign keys rejected it:
- **Inbound email/message to case is broken in production:** `captureInboundCaseMessage` failed on `Case_createdBy_fkey`. No case was created and no acknowledgement was sent. Replies into existing threads (`CaseComment.authorId`) and inbound attachments (`FileObject.createdBy`) used the same fake id.
- **Case surveys:** `CommunicationOutbox_createdBy_fkey` rejected every survey message. The error was swallowed after the `CaseSurveyResponse` marker had already been written, so the case looked surveyed and was never retried. In restricted mode the marker insert itself failed RLS (no tenant scope).
- **Worker final-failure fallback:** a message that finally failed never queued its configured fallback; the error was swallowed.

## Contract now

- **System actor.** [system-actor.ts](../../src/lib/server/system-actor.ts) holds the `"system"` label for work no person started. It is never a credential and never comes from input.
  - `actorUserId(user)` returns `null` for nullable creator/author columns: `CommunicationOutbox.createdBy`, the message activity creator (which then falls back to the record owner), `Case.createdBy`, `CaseComment.authorId` and `FileObject.createdBy`.
  - `AuditLog.userId` is NOT NULL, so `writeCaseAuditLog` records system work against the case owner, else the workspace's first active user, with `metadata.actor = "SYSTEM"`. This is the same rule as the phase A app-writes ruling and message activities.
- **Survey job.** For each case, the `CaseSurveyResponse` marker and its message commit together in one tenant transaction (system actor). The transaction locks the case row and rechecks that no marker exists, so overlapping runs survey a case once.
  - A queue failure rolls back both, so the case is retried next run.
  - A permanently unsendable recipient (`PhoneValidationError`, for example an invalid phone) is marked without a message, so it is not retried every run.
- **Worker fallback and inbound auto-ack** queue through `systemActor(tenantId)`. They stay best effort, but they now succeed.
- **Campaign save** ([marketing-communications.ts](../../src/lib/server/marketing-communications.ts)):
  - **Supplied ID:** a campaign ID that isn't this workspace's → `MARKETING_CAMPAIGN_NOT_FOUND` (404) before any write. The upsert also carries `where "MarketingCampaign"."tenantId" = excluded."tenantId"`, and `POST /api/marketing/campaigns` drops any body `id` (create only; edits use PUT).
  - **One transaction:** campaign row, steps and approval reset are saved together. The transaction locks the row and rechecks the locked status: started campaigns stay locked, and the approval reset uses the status under the lock.
  - **Steps:** replaced as a set with new IDs. Nothing references step IDs.
  - **References:** provider, sender, campaign template and each step template must be this workspace's on the channel they are used for. Otherwise `COMMUNICATION_PROVIDER_NOT_FOUND`, `SENDER_IDENTITY_NOT_FOUND` or `COMMUNICATION_TEMPLATE_NOT_FOUND` (400, mapped centrally in `serverError`).
  - **Multi-channel drip:** a step on a different channel than the campaign's uses that channel's defaults, not the campaign channel's sender/provider.
- **Queue time:** a supplied `providerConfigId` or `senderIdentityId` must be this workspace's on the message's channel. This is the same rule the sender upsert (0165 slice) already enforced.

## Verification (Node 24.24.0, disposable PostgreSQL 16.14)

- **Before:** expanded ID-only audit exit **2 / B16, B17**, with the observations above in both modes, except where noted.
- **After:**
  - Default focused harness exit **0**, with 22 PASS lines. `checkCommunicationProducers` now runs by default.
  - Expanded ID-only audit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**.
  - Historical producer **2 / B07 only**.
  - All B01–B15/A02–A04 controls pass.
- **Native scenarios (both modes):**
  - forged foreign (running) campaign ID refused, with no change and no stray steps;
  - four foreign or wrong-channel references refused at save, and three at queue time;
  - valid DRIP save with two steps;
  - injected step failure rolls back body and steps;
  - real `dispatchCaseSurveys` queues the survey with a null creator;
  - an invalid-phone case is marked and not messaged;
  - a real worker tick queues the final-failure fallback with a null creator;
  - real `captureInboundCaseMessage` creates the case and queues the auto-ack with a null creator.
- **Unit:** full **360 files / 4,344 tests**. New: `tests/communication-producers.test.ts` (14). TypeScript, ESLint on changed files and `npm run lint:crm` pass.
- **Smokes:** seven smokes that touch the changed code ran **against a separate migrated disposable database**, not normal dev. All URLs were pinned there and Redis was cleared. Results: campaign-drafts 7, case-points-fixes 15, contextual-prefill 12, snippet-expansion 6, system-activity 27, template-approval 15, usage-limits 22. usage-limits first failed because it expects at least one existing User (true of a dev DB); one placeholder tenant/user was seeded and it passed. That database was then dropped.
- **Fixture corrections during the slice, none weakening a product assertion:**
  - unique case type, status, priority and macro names per mode;
  - missing restricted-mode grants (CaseSlaPolicy, CaseAssignmentLog, FileObject);
  - the probe restores `TenantUsageCounter`. Its queued messages had consumed tenant A's monthly allowance, which made the later B04 usage probe's reservation fail (the first after-change expanded/historical runs exited 1 for that reason).
- **Cleanup:** generated databases/roles **0:0**; cluster stopped and deleted.

## Limits and what stays open

- These are real SQL/domain calls, not browser, proxy, provider or ingress tests. No production build, image or remote CI run. Inbound capture is exercised directly; the HMAC route is covered separately by B11.
- **System-triggered automations** still run as the system actor and were not reviewed step by step:
  - `COMMUNICATION_*` delivery events;
  - `CASE_SLA_WARNING`;
  - `CASE_SATISFACTION_SUBMITTED`;
  - `CASE_CREATED` from inbound.

  Their send steps now work. Other steps that write a User-referencing column (tasks, notes, assignments) may still fail. This is the next Group 1 review.
- Template approval at launch, sender verification (D03) and sender RBAC (D04/T11) are spec P2 work, not added here. Campaign-level authorization is unchanged (admin-only routes).
- `processKnowledgeSource` (voice-bot null-context transaction), service principals/grants and release groups 2–7 remain open. **P0 incomplete; P1 not started.**
