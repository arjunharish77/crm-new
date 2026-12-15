# P3 WP-3H (approvals): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3H and §6.9; spec §14. It also covers three items the coordinator added during the work (§7).

**Owner decisions applied:**
- **Q3:** the rights "Email campaigns: Manage" and "Email campaigns: Approve". Nobody approves or rejects their own campaign.
- **Q4:** no approvals by default and no platform review. Workspace approval rules exist, but they are off by default.
- **P3-05:** legacy campaigns skip approval unless a review is requested. That path is unchanged; policies apply to engine campaigns only (§8).

**State:**
- **Implemented and tested locally.** That covers unit and route tests, the full vitest suite, and a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no `npm install`, no AWS, VPS or Docker work. `apps/unnatividya` was not touched.

**Nothing sends.** No run, recipient, outbox row or send intent is written. Moving a campaign into RUNNING is still refused (`EXECUTION_NOT_AVAILABLE`).

## 1. Design

**Policies (`CommunicationApprovalPolicy`).**
- Only a workspace admin can list, create, change or archive a policy. Each change writes an `AuditLog` row with before and after.
- A new policy is **disabled** unless `enabled: true` is given. With no enabled policy, submit goes straight to APPROVED with basis `NO_POLICY`, as before.
- Conditions, all of which must hold (an empty set means every campaign):
  - `purposes` (the campaign's category);
  - `minRecipients`: the larger of WP-3D's frozen record count and the version's `maxRecipients`. An unknown count counts as a match (fail closed);
  - `minBudgetCredits`;
  - `recurringOnly`.
- Each policy has 1 or 2 levels. Each level's approver rule is `ANY_APPROVER`, `ROLES` or `USERS`, and every rule also needs the Approve right. Named roles and users must belong to the workspace.
- When several policies match, the strictest wins: more levels first, then the lower priority number, then the id.
- A policy's `version` moves on every change (the trigger owns it). Archived policies are final; they are never deleted.

**Evaluation at submit (`communication-campaigns.ts`).** All of this happens in one transaction:
1. validate;
2. freeze the version;
3. freeze the audience (WP-3D, §7.3);
4. evaluate the policies.

The validation step's audit row always records the evaluation: the policy (id, version, name, level count) or `null`, how many policies were enabled, and whether a review was requested.
- **A matching policy:** PENDING_APPROVAL with basis `POLICY`, and one `CommunicationApprovalRequest` bound to `(versionId, contentHash, policyId, policyVersion, policySnapshot, level 1 of N)`.
- **A requested review with no policy:** basis `REQUESTED`, with a one-level `ANY_APPROVER` request. Every engine review now has request rows.

**Decisions.** The transitions route (`approve`/`reject`) and `/api/approvals/decide` both use `decideCampaignApproval`, under the campaign row lock. The checks run in this order:
1. the campaign-level guard: the right, `lockVersion`, the state, no self-approval, and a reason for rejection;
2. the level guard (pure `decideApprovalRequest`): the request is still pending, it is bound to the campaign's **current** version and hash (otherwise `APPROVAL_STALE`), no self-decision, the approver rule (`NOT_DESIGNATED_APPROVER`), and a different person per level (`APPROVER_ALREADY_DECIDED`).

What happens next:
- Approving level 1 of 2 opens level 2. The campaign stays PENDING_APPROVAL and its `lockVersion` doesn't change.
- The last approval moves the campaign to APPROVED, with `approvedBy` set to the last approver.
- A rejection needs a reason and moves the campaign to REJECTED.
- The request update is guarded by its status, so two reviewers can't both win.

**Self-approval is refused at every level, in code and in the database.** The author, the submitter, the version's author and the requester can't approve or reject any level, and the same person can't approve two levels.
- The 0193 request trigger refuses these with `APPROVAL_SELF_DECISION` and `APPROVAL_SAME_APPROVER`.
- The existing 0186 trigger still refuses campaign self-approval.
- A new campaign trigger refuses a `POLICY` approval unless every level is approved for that version and hash, with the last level decided by `approvedBy` (`CAMPAIGN_POLICY_APPROVAL_INCOMPLETE`).

**Invalidation.** Every move back to DRAFT goes through the one transition function: withdraw, reopen, or a material edit of content, audience, schedule, caps or purpose. On each such move:
- open levels are CANCELLED;
- given approvals get `invalidatedAt` and `invalidationReason` (for example `MATERIAL_CHANGE`). They are recorded, never edited away;
- an audit row (`COMM_CAMPAIGN_APPROVAL_INVALIDATED`) is written, and the affected approvers, the author and the submitter are notified.

A resubmission is evaluated again from scratch, and approvals of an earlier hash never count.

**Inbox.** `approval-inbox.ts` gets a new source, `listCampaignApprovalInbox`, beside the legacy list:
- One item per open level. Its `entityId` is the **request id**, so an inbox decision is bound to the version the approver saw.
- An item is listed only for someone who may decide it, so the author doesn't see their own campaign.
- `/api/approvals` and `/api/approvals/decide` now accept `requireInternalUser`. Admins see and decide everything. A non-admin holding the campaign Approve right sees and decides **engine campaign levels only** (Q3). Anyone else gets 403.
- Decide sends an engine request or campaign id to the engine decision, and a legacy campaign id to the legacy path, which stays admin-only.

**Notifications** go through the existing `createUserNotification`, category MARKETING, on the request transaction:
- approvers when a level opens (Approve-right holders matching the rule, minus the people excluded);
- the author and submitter on approval or rejection;
- approvers, author and submitter when an approval is invalidated.

**Template blocker (WP-3B).** WP-3C added `assertTemplateVersionApprovable` to the catalogue, and the template approval route uses it, so I did not duplicate it. WP-3H applies it on the **inbox** template-approval path as well, mapped to 409 `TEMPLATE_HTML_NOT_READY`, with tests.

## 2. The run-time recheck for WP-3F

```ts
// src/lib/server/communication-approvals.ts
recheckRunApprovalForRun(tx, { tenantId, campaignId, runVersionId, audienceCount? }): Promise<RunApprovalRecheck>
// pure part: src/lib/communication-approvals/policy.ts
recheckRunApproval(evidence): { ok: true; basis; contentHash } | { ok: false; reason }
```

**WP-3F must call this at run start**, in the transaction that would take the run out of PENDING. If the result isn't ok, it **holds** the run with the returned reason and starts nothing.

The checks:
1. The campaign is APPROVED, SCHEDULED or RUNNING and has an approval basis.
2. The approved version exists and is the run's version.
3. **The approved hash equals the run version's hash, and that hash is the SHA-256 of the stored content.**
4. For `POLICY` or `REQUESTED`, every level is approved for that hash, not invalidated, by different people, with the last level decided by `approvedBy`. A WP-3A review approved before request rows existed is accepted only if its approver is recorded.
5. A known `audienceCount` is within the approved `maxRecipients`; above it the run is held, never truncated.

Hold reasons: `CAMPAIGN_NOT_APPROVED`, `APPROVED_VERSION_MISSING`, `RUN_VERSION_NOT_APPROVED`, `APPROVAL_HASH_MISMATCH`, `VERSION_CONTENT_HASH_INVALID`, `APPROVAL_INCOMPLETE`, `AUDIENCE_CAP_EXCEEDED`.

## 3. Migration 0193

`0193_communication_campaign_approvals.sql`. Every change is additive and idempotent.
- **Re-application:** the file was applied a second time as the owner, **committed**, and the database was still HARDENED. A rerun of the runner skips it. Tables use `if not exists`; constraints are inline in those tables or added through guarded `do` blocks; indexes use `if not exists`; triggers and policies are dropped and recreated; functions use `create or replace`.
- **The coordinator's re-apply failure** was a name clash: my table check `…_level_check` collided with PostgreSQL's automatic name for the `level` column check, so it failed on the **first** apply. It is renamed `…_level_order`.

Contents:
- `CommunicationApprovalPolicy` and `CommunicationApprovalRequest`, with the 0180 `tenant_scope` policy (enabled, not forced), revoked from PUBLIC and from `comm_service`, and full DML for `crm_app` (check 14). Neither table is append-only, so the hardening lists are unchanged.
- The request guard: initial state, engine campaigns only, the hash must be the version's, level order, decisions final, invalidation once, no delete while the campaign exists, no self-decision, and no same approver.
- `marketing_campaign_policy_approval`.
- `MarketingCampaign."purposeKey"` with a format check (§7.3).
- **`marketing_campaign_guard` redefined in full** (0186 is already applied elsewhere, so it can't be edited): it gains the SCHEDULED → FAILED pair (§7.2) and freezes `purposeKey` outside DRAFT. The BEGIN/END table markers now live here; the state test reads 0193.
- Every function is `SECURITY INVOKER` with a fixed `search_path` and no PUBLIC execute; every trigger is `ENABLE ALWAYS`.

## 4. Files

**New:**
- `src/lib/communication-approvals/policy.ts` (pure)
- `src/lib/server/communication-approvals.ts`
- `src/lib/server/communication-approvals-http.ts`
- `src/app/api/communications/approval-policies/route.ts`
- `src/app/api/communications/approval-policies/[id]/route.ts` (PATCH, and DELETE = archive; admin only)
- `migrations/0193_communication_campaign_approvals.sql`
- `scripts/comm-approvals-smoke.ts`
- `tests/comm-approval-policy.test.ts`
- `tests/comm-approval-routes.test.ts`
- `tests/helpers/comm-approval-memory.ts` (in-memory approval SQL, with the 0193 trigger rules)

**Changed:**

| File | Change |
|---|---|
| `src/lib/server/communication-campaigns.ts` | Policy evaluation and requests at submit; level decisions; closing approvals on DRAFT; the inbox list and decision; `failMissedOneTimeCampaign`; the audience freeze; new sources; `purposeKey`; new error codes |
| `src/lib/server/communication-campaigns-http.ts` | Passes `fields` through |
| `src/lib/communication-campaigns/state-machine.ts` | SCHEDULED → FAILED, system action `occurrence_missed` |
| `src/lib/communication-campaigns/schemas.ts` | FILTER, OPPORTUNITY, `SAVED_VIEW.module`, `purposeKey` |
| `src/lib/communication-campaigns/version.ts` | Optional `purposeKey`, left out when unset so existing hashes are unchanged |
| `src/lib/server/approval-inbox.ts` | Engine source, non-admin approvers, engine dispatch, template HTML check |
| `src/app/api/approvals/route.ts`, `src/app/api/approvals/decide/route.ts` | Access for Approve-right holders; engine and template error mapping |
| `src/lib/server/communication-campaign-schedule.ts` (WP-3E, coordinator-permitted) | **One import and one call:** after the advance, if the run was a SKIPPED ONE_TIME run with no next occurrence, call `failMissedOneTimeCampaign` |
| Tests | `comm-campaign-routes` (harness extended, audiences mocked); `approval-inbox` (engine cases); `comm-campaign-state` (new pair, reads 0193, system-only tests); `comm-campaign-scheduler` (harness handlers, FAILED assertions, idempotent test resets status); `admin-only-routes` (policy routes) |

`marketing-communications.ts` and the WP-J files were **not** touched.

## 5. Checks run

Node 24.24.0 from the given PATH. Logs are in the scratchpad, as `p3h-*.log`.

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 (final run) |
| eslint on every changed or new file | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 |
| WP-3H and affected suites, plus `tests/log-redaction-guard.test.ts` (11 files) | 238/238 passed |
| Full `npx vitest run` | 507 files passed, 8 skipped; 6,555 tests passed, 67 skipped, 1 failed. The failure was `tests/export-formats.test.ts` hitting a 5-second timeout under load (unrelated); rerun alone, 10/10 passed |
| `scripts/comm-approvals-smoke.ts` on disposable PG16.14 (port 55691, loopback, `unix_socket_directories=''`, SCRAM; world = the chain up to 0193, incl. **0189–0191**; P3 migrations applied by the non-superuser owner after hardening) | **PASS.** HARDENED (check 14) kept after the apply, after the committed second apply, and after the skipped rerun. Database rules pass as the restricted login. The service passes in both RLS modes. Generated DB/role count after cleanup 0:0 |
| `scripts/comm-audiences-smoke.ts` (WP-3D) on the same cluster | PASS, including the WP-3A service submit that now freezes the audience |
| WP-3E `comm-campaign-schedule-smoke.ts` | **Fails as written:** its world stops at 0191, so the old guard refuses the new SCHEDULED → FAILED. A scratch copy with `LAST_MIGRATION` set to 0193 **passes**. WP-3E's script was not edited (§8) |

The clusters (55690, then 55691) were stopped and deleted, along with their password files. Every URL was explicit and asserted to be loopback, the cluster's port and the generated database. The dev database was never used.

**What the PG16 run proves, in both modes:**
- no policy, or a disabled one: no approval;
- a two-level policy: the request is bound to the version hash and policy version; approvers are notified and the submitter isn't;
- the author is refused at both levels;
- level 1 is decided through the inbox, and level 2 needs another, named approver;
- the inbox lists legacy and engine campaigns and decides both;
- the recheck passes, then fails after a schedule change, and both approvals are invalidated;
- audit actions are written; tenant isolation holds;
- a missed one-time campaign ends FAILED, and a person can't ask for that step;
- the audience definition hash is present after submit; a FILTER audience on a field the author can't read is refused with `FIELD_NOT_PERMITTED` and nothing is frozen;
- nothing is written to runs, recipients or the outbox.

## 6. Tests added

- **Pure:** off by default; strict bodies; matching and strictest selection; the subject comes from the version; level finality; self-approval refused at both levels (approve and reject); no same approver; approver rules; stale hash; and every recheck reason.
- **Routes and service:** policy CRUD (admin-only, versioned, archived final, audited, approvers must be in the workspace); policy off goes straight to APPROVED; policy on goes PENDING with a hash-bound request; one-level and two-level flows; the database mirror; rejection; invalidation with the recheck; withdraw and audience change; requested reviews; inbox listing of both engines; decide by request id; stale refusal; the author refused in the inbox.
- **Audience freeze, state and scheduler:** the freeze at submit with its hash and purpose; `FIELD_NOT_PERMITTED` refusal that writes nothing; the record count feeding policies; new audience sources; the SCHEDULED → FAILED system step; and the scheduler ending a missed one-time campaign while leaving recurring and DUE campaigns SCHEDULED.

## 7. Coordinator items

1. **0193 idempotent.** Done (§3). Proved on PG16 by a committed second apply plus a skipped rerun, with HARDENED kept.
2. **SCHEDULED → FAILED, `OCCURRENCE_MISSED`.**
   - The pure table and the 0193 guard are both changed. `occurrence_missed` has no right mapping, so any person gets FORBIDDEN, admins included.
   - `failMissedOneTimeCampaign(tx, tenantId, campaignId, { runId?, runReason?, now? })` runs in the caller's transaction. It is audited with actor SYSTEM and the run reason; because `AuditLog` needs a real user, the audit row's user is the campaign's author.
   - WP-3E's materializer calls it as listed in §4.
3. **The audience freeze at submit.**
   - `freezeAudienceDefinition` runs in the submit transaction for every submit. It is idempotent per version, and an unchanged resubmission re-checks the submitter's field access.
   - `AudienceServiceError` becomes 422 `VALIDATION_FAILED` with `errors: [code]` plus `field` or `fields`.
   - The submit response carries `audience: { definitionHash, recordCount }`.
   - `schemas.ts` accepts FILTER, OPPORTUNITY and `SAVED_VIEW.module` (using WP-3D's `filterAstSchema`); `audienceOf` and the content columns map them.
   - `purposeKey` is a campaign column, part of the version content (when set), and passed to the freeze.

## 8. Not done, limits and follow-ups

- **WP-3E's smoke needs a one-line change:** `LAST_MIGRATION = "0193_communication_campaign_approvals.sql"`, because the service now depends on 0193. Verified with a scratch copy; not edited.
- **WP-3D §7.4 (not done):** binding requests to the snapshot `membershipHash` once READY, and showing `recordCountAtFreeze` in the inbox. The count is already used for policy matching.
- **Policies cover engine campaigns only.** Legacy (SMS, WhatsApp) campaigns keep P3-05: no approval unless a review is requested. Tell me if a policy should also apply to legacy campaigns.
- **Approver notifications** read role and user/role permission templates. A right granted only through a sales-group template gets no notification, though deciding still works.
- **UI is not built (WP-3O):** no policy settings page. The inbox page's reject dialog says the reason is optional, but engine rejections need one; the API answers `REASON_REQUIRED`.
- **WP-3H release order:** 0193 must be applied before this CRM image, since submit, decisions and the scheduler use its tables and guard.
- **Records:** HANDOFF, LEDGER, PROGRESS and TRACEABILITY were not updated, by instruction. Suggested TRACEABILITY notes:
  - exit evidence item 6 (approvals): policy matrix (category, recipient count, budget, recurring), self-approval refusal, two levels, invalidation and the run-time recheck locally tested; role/team/template conditions not built;
  - T14: approval invalidated on a material change, locally tested.
