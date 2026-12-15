# Communications P2: plan and index

> **Status, 15 December 2026:** P2 is now **built locally** (implemented locally and locally tested; reviewed once together with P3, fixes not re-reviewed; the P0–P3 final CI-like gate passed locally with the CI job emulated). Nothing is committed, deployed or integration tested, and approvals A1–A3 are still pending. The "this is a plan; nothing in it is built" and "no owner decision has been asked" wording below is the 13 December planning state, kept as written; Q8 has since been superseded by the do-not-contact flags. Current status: [HANDOFF.md](HANDOFF.md); the source of truth is [LEDGER.md](LEDGER.md).

**Written 13 December 2026. Status: this is a plan. Nothing in it is built.** P2 implementation has **not started**. It must not start until the entry criteria in §3 hold (owner decision P0-28: follow the spec order). The one possible exception is the domain-setup slice in §6, and only if the owner approves decision **Q1**. No source, test, migration, AWS resource, IAM change, DNS record or production setting exists because of this document. No owner decision in it has been asked yet.

**Authority:** the approved [engineering specification](../Unnatify_Communications_Engineering_Spec.md). All of D01–D23 and T01–T30 stay mandatory. §20 defines P2. The P2 checklist and exit come from the [phase 0 audit](../COMMUNICATIONS_PHASE_0_AUDIT.md#p2--safe-tenant-email-policy-ledger-and-history). P1 state comes from the [P1 plan](../communications-p1/P1_PLAN.md) (including its "Amended after the AWS reconciliation" block) and the [P1 ledger](../communications-p1/LEDGER.md). Also binding: the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md) and the [G5 credential contract](../communications-phase-0/G5_CREDENTIAL_CONTRACT.md) (answers Q1–Q5). If this plan disagrees with those records, the records win. Correct this plan.

| File | Covers |
|---|---|
| [p2-1-tenant-domains.md](p2-1-tenant-domains.md) | Client domain onboarding: native SES tenant per customer, domain identity, DKIM and MAIL FROM, per-tenant configuration sets, resource associations, provisioner IAM identity (draft policy), durable verification and reconciliation, DNS wizard, ownership registry, customers' existing DNS policies |
| [HANDOFF.md](HANDOFF.md) / [LEDGER.md](LEDGER.md) | Current state and dated log for P2 |

All other P2 items are outlined in §7 of this file. Separate section files for them are written when their work package is next. Their decisions must be answered first.

**Every number of developer-days in this folder is an estimate.** None is a commitment.

---

## 1. Goals

P2 delivers spec §20 "P2" and the nine audit checklist items:

1. **Tenant domains on central SES (D02, D03, D15).** Automated native SES tenant, domain identity, DKIM, custom MAIL FROM, per-tenant configuration sets and resource associations. Durable reconciliation. An account-region-domain ownership registry. A DNS wizard. Customers' existing DNS policies are left untouched.
2. **Senders (D04, D05, D19).** Shared and registered-user senders on verified domains only. Real Reply-To. Action, user, team, record and field permissions. Authorized defaults and basic routing.
3. **Gates (D23, D09).** New Communications features and actions in the existing registries, default off. Inline trial expiry. Platform emergency stop. Enforcement in API, worker, service, export, file and realtime paths. Audit.
4. **Consent (D09, D22).** Recipient, consent, preference and suppression data extended. Old unsubscribe links keep working. Signed preference tokens. RFC 8058 one-click. Revocation is rechecked at dispatch. A safe address-normalization migration.
5. **Ledger (D06; owner decision A01).** In the existing usage and platform-admin screens. Integer minor units. Versioned prices. Included, prepaid and postpaid accounting. Atomic reserve, capture and release. Holds for unknown acceptance. BYO non-debit semantics. Manual adjustment and settlement with audit. Daily reconciliation. No payment gateway.
6. **Send intent (D08 basic, D22).** A guarded `202` intent for individual, basic bulk, existing workflow and API callers. Rendering uses only permitted fields and authorized template versions. All entry points share one policy path.
7. **Sent-content snapshot (D07 part, D11, D13).** The exact rendered, sanitized content with headers, footer and an attachment manifest. Attachments stay off until private storage scanning exists.
8. **Timeline (D13, D14).** One activity per message. Delivery and engagement kept separate. Latest-event timestamp, index and keyset order. Nested history. A safe historical-content modal. Record-authorized realtime updates. Notification rules.
9. **Basic reports and screens (D10 basic, D16 shell).** Acceptance, delivery, errors, credits and reconciliation, with freshness and availability shown. Tenant admin setup screens. A platform health screen.
10. **Tenant business email moves to SES.** Today every tenant business email goes through the legacy B10 worker (SMTP or generic HTTP). P2 moves each tenant to the communications service once its domain is verified and the controls above exist. Decision Q14 sets the pace.

### Not in P2 (stays mandatory, later phases)

Full campaign management, scheduling, A/B, drag-and-drop editor, approval policies beyond today's template approval, reputation thresholds and automatic pauses, analytics and attribution, external recipients, and BYO SES (P3, subject to Q12). WhatsApp (P4–P5). Custom open/click tracking domains (SES defaults until then; spec §8 step 4).

## 2. What P1 and the CRM give P2

### 2.1 From P1 (state as of 13 December 2026)

P1 local implementation **started on 13 December 2026** (P1 ledger). WP-1, WP-4 and WP-2 are in progress. Migrations `0171_communication_lifecycle_platform_intents.sql` and `0172_comm_service_schema.sql` and an `apps/communications/src` skeleton exist in the working tree. **None of this is reviewed, committed, deployed or production-tested.** The table lists what P2 relies on.

| P1 piece | What P2 uses it for | State now |
|---|---|---|
| WP-1 service skeleton (`apps/communications`, `packages/communication-contracts`, config, secret files, health, redacted logs, `COMM_ROLE`) | A third role (`provisioner`, Q2) and tenant-scope sending | In progress, local |
| WP-2 `comm` schema, `comm_service` role, nonce table | Append-only provisioning observations; signed-request replay guard | In progress, local (0172) |
| WP-3 signed internal route wrapper | Provisioning claim/report operations; tenant claim/payload/outcome | Not started |
| WP-4 outbox lifecycle columns, `PlatformMessageIntent`, `CommunicationEventProjection` | Tenant messages reuse the same lifecycle (`dispatcher`, claim fence, `UNKNOWN_ACCEPTANCE`, `deliveryState`) | In progress, local (0171) |
| WP-5 claim/eligibility/payload/outcome | Extended to tenant scope with the full spec §4 chain | Not started |
| WP-6 dispatcher, six workloads, rate budget with auth reserve | Tenant workloads (interactive, transactional, campaign) under the same quota and fairness | Not started |
| WP-7 SES adapter, failure taxonomy, send-mode guard, `@aws-sdk/client-sesv2` | Tenant sends; the provisioner reuses the client factory, account/region check and error taxonomy | Not started; the dependency still needs the owner's install |
| WP-8/WP-9 SQS intake and CRM projection | Tenant events into activities, suppression, ledger and timeline | Not started |
| WP-11 AWS baseline | Topic `unnatify-ses-events`, queue `unnatify-ses-events-queue`, two DLQs, eight alarms, platform tenant `unnatify-platform`, IAM users `unnatify-prod-comm-send` and `unnatify-prod-comm-events` | **Done and verified read-only** (P1 ledger, 2026-12-13). Two negative IAM tests still owed |

**AWS facts P2 builds on** (P1 ledger; never re-ask): account `433464105528`, region `ap-south-1`, SES production access already granted (50,000 recipients per rolling 24 h, 14 per second), account-level suppression for BOUNCE and COMPLAINT, native SES tenant `unnatify-platform` for platform mail only. The topic policy statement `AllowSesPlatformConfigSets` allows publishing only from `configuration-set/unnatify-prod-platform-*`. **Customer configuration sets will be named `unnatify-prod-tenant-*`; that pattern is not yet in the live topic policy** (approval A1 in §13.1). The read-only `deploy/aws/p1/verify-event-pipeline.sh` already accepts both patterns (`deploy/aws/p1/lib.sh`, `CONFIG_SET_PATTERNS`). A provisioner identity was reserved in the P1 runbook review and **has not been created**.

### 2.2 From the CRM today (verified in code on 13 December 2026)

| Area | Path | What exists | What P2 must change |
|---|---|---|---|
| Providers | `CommunicationProviderConfig` (migration 0016; `src/lib/server/communications.ts`) | Types `SMTP` and `GENERIC_HTTP` only; sealed `secretConfig` (G5 `v2` available) | Add adapter/ownership/account/region/credential reference fields; no SES row type yet |
| Senders | `SenderIdentity`; `upsertSenderIdentityForTenant`; `PUT /api/communications/senders` (`requireTenantAdmin`) | Name, address, provider, default, **`isVerified` taken from the request body** (audit F09, still open). F02 cross-tenant upsert fixed in P0 (tenant predicate, advisory lock, migration 0165 `NOT VALID` FK) | Bind to a verified domain; verification comes only from SES; user/team permissions; Reply-To |
| Domains | none | No domain or SES tenant registry | New registry (p2-1) |
| Consent | `CommunicationConsent`, `CommunicationConsentHistory` (0046, 0058), `MarketingPreference` (0036); `isOptedOut`, `upsertCommunicationConsentForTenant` | Per-entity, per-channel opt-in/out; no purpose, evidence or recipient identity; some naive timestamps | Purpose, evidence, policy version, recipient link; append-only projection |
| Suppression | `CommunicationSuppression` (unique tenant/channel/address, optional `expiresAt`); `isSuppressed` | One reason per address | Scopes, multiple active reasons, source, revocation audit |
| Unsubscribe | `marketingUnsubscribe` in `communications.ts`; `src/app/api/public/unsubscribe/[outboxId]/route.ts`; page `src/app/unsubscribe/[outboxId]` | RFC 8058 headers and POST for linked lead/opportunity marketing sends; GET does not mutate; **the URL carries the raw outbox ID** (audit F15) | Signed scoped tokens; keep old links working |
| Usage | `TenantUsageLimit`, `TenantUsageCounter` (`MONTHLY_MESSAGES` only), `TenantUsageAlert` (0119); `reserveMonthlyMessage` in `src/lib/server/usage-limits.ts` | A monthly message count at enqueue, with some source types exempt (`UNCOUNTED_MESSAGE_SOURCES`) | A financial ledger beside it (Q11 decides the counter's future) |
| Queueing | `queueCommunicationForTenant` | Tenant/sender/provider ownership checks (B16), suppression/consent/fatigue mainly at enqueue (audit F05) | One shared policy path at enqueue and at claim |
| Activities | `createMessageActivity`, `updateMessageActivityForEvent` in `src/lib/repositories/activities-postgres.ts`; feed in `src/lib/server/record-feed.ts` | Lead/opportunity only; feed ordered by `at desc, id desc` on creation time; notes truncate the body (audit F11) | `activity_sort_at`, latest event, nested history, snapshot modal |
| Realtime | `src/lib/server/realtime-notifications.ts`, `notification-reader.ts` (A02 opaque IDs) | Shared LISTEN fan-out, SSE | Record-scoped invalidation for message activity |
| Entitlements | `src/lib/server/module-entitlements.ts`, `entitlements.ts` | A module with no row defaults to ENABLED (audit F13) | New Communications keys default off, checked inline |
| Settings UI | `src/app/dashboard/settings/integrations/section-messaging.tsx` | Provider and sender forms under Integrations | New Settings → Communications pages (spec §18) |

## 3. Entry criteria

Status is **honest as of 13 December 2026: none of these hold yet.**

| ID | Criterion | Why P2 needs it | Status now |
|---|---|---|---|
| E1 | **P1 exit** per spec §20 and P1_PLAN §4 (spec order, P0-28) | P2 sends tenant mail through the P1 lifecycle, queues, adapter and event pipeline | Open. P1 local implementation started; no WP finished |
| E2 | **P0 exit** (all seven groups) | Inherited through P1 | Open. P0 engineering done locally (P0-41); owner release steps, backup nights, capacity snapshot, restricted-login release and B07 window remain |
| E3 | Owner answers each decision in §13 before the WP it blocks | Several WPs cannot be built correctly without them | Not asked |
| E4 | Owner approves each AWS change in §13.1 before the WP that needs it touches AWS | No AWS change without explicit approval (P1 ledger) | Not asked |
| E5 | Pricing, currency and bucket inputs (I3, G06) before WP-I | The ledger needs real price versions; the spec tariffs are not approved | Not supplied |
| E6 | Group 5 malware-scanner decision before attachments are enabled | Spec §17; audit P2 item 7 | Open. P2 can start without it; attachments stay off |

**Exception:** the domain-setup slice in §6 may start before E1 if the owner approves **Q1**. It then needs only P1 WP-1 to WP-4 and the WP-7 adapter pieces, done locally.

## 4. Exit evidence (spec §20 and the audit's P2 exit)

P2 is done only when each item below is recorded with date, commit/image, migration IDs and redacted identifiers (TRACEABILITY §5 record):

1. **Two-tenant isolation (T01)** across API, service, worker, event projection, file, export and realtime paths, on real PostgreSQL 16 with the restricted runtime roles and concurrent requests. Forged and foreign IDs denied.
2. **Real domain, DNS and event round trip (T04, T05, T06).** A real test domain is added through the wizard and verified (DKIM SUCCESS, MAIL FROM SUCCESS, verified for sending). A controlled message is sent from it through a tenant configuration set. SEND and DELIVERY events (and a simulator bounce and complaint) reach the CRM timeline. Received headers show SPF, DKIM and DMARC pass and alignment. Repeated and interrupted provisioning creates no duplicates.
3. **Ledger correctness (T08, T13).** Concurrent prepaid, postpaid and included-quota sends: no overdraft, no double capture, release on known pre-acceptance failure, hold on unknown acceptance, correct expiry and reset. Manual adjustment and settlement audited. Reconciliation report matches events.
4. **Consent races (T12).** Opt-out after queueing blocks dispatch. One-click POST idempotent. Scanner GET inert. Old links still work. Hard bounce and complaint suppression enforced.
5. **Timeline (T09, T10).** Yesterday's email clicked after a newer call moves to the top in a live lead view without moving its send time. The modal shows the actual sent snapshot after the template is edited.
6. **No trial, cap or safety bypass (T02, T26, T30).** Feature off, trial expired, cap reached and emergency stop each hold pending business sends, while platform auth keeps working.
7. Records updated: this folder's HANDOFF/LEDGER, the P0 TRACEABILITY rows in §10 and the spec §21 evidence record. Never claim more than was run.

## 5. Work packages, in order

P2 packages use letters so they never clash with P1's numbers. "P1 WP-n" means a P1 package. Estimates are developer-days and are **estimates only**.

| WP | Work | Blocks on | Estimate |
|---|---|---|---|
| WP-A | Communications gates: feature keys and actions in the existing registries (default off), inline trial expiry, platform emergency stop at API, worker and service claim, audit. Tenant half of the spec §4 eligibility chain | P1 WP-5 for the claim half; API half independent | 3 |
| WP-B | Domain registry migrations, domain normalization and ownership rules ([p2-1](p2-1-tenant-domains.md) 1.1–1.2) | P1 WP-2, WP-4 (migration order) | 2 |
| WP-C | Provisioning workload: job table, signed claim/report operations, provisioner role and SES tenant/identity/MAIL FROM/association steps, stand-in smoke (p2-1 1.3–1.4) | P1 WP-1, WP-3, WP-7; WP-B; Q2, Q3; approval A2 for real AWS | 5 |
| WP-D | Durable verification polling, drift report, safe repair, deactivation (p2-1 1.6) | WP-C | 2.5 |
| WP-E | Domain API, DNS wizard, Super Admin infrastructure view, DNS policy checks (p2-1 1.7–1.9) | WP-A (gate subset), WP-B; Q4, Q5, Q6 | 3.5 |
| WP-F | Tenant configuration sets and event destinations; tenant-business send identity (p2-1 1.5) | WP-C; approvals A1 and A3 | 2 |
| WP-G | Senders: verified-domain binding, shared and personal senders, Reply-To verification, permissions, defaults, basic routing | WP-A, WP-B; Q7 | 4 |
| WP-H | Recipients, consent, preferences, suppression; migration; signed tokens; preference page; RFC 8058; dispatch recheck | WP-A; P1 WP-9; Q8 | 5.5 |
| WP-I | Ledger: accounts, price versions, buckets, reserve/capture/release/hold, adjustments, settlement screens, daily reconciliation | WP-A; Q9, Q10, Q11, Q12; input I3 | 7 |
| WP-J | Send intent `202` for individual, basic bulk, workflow and API callers on one policy path; permitted-field rendering; tenant claim/payload/outcome with tenant configuration sets | P1 WP-5, WP-6, WP-7; WP-F, WP-G, WP-H, WP-I | 5 |
| WP-K | Sent-content snapshot with headers/footer manifest; attachment gate | WP-J; Q13; group 5 scanner before attachments | 3 |
| WP-L | Timeline: event projection into activity, `activity_sort_at`, keyset feed, nested history, sandboxed modal, realtime invalidation, notification rules | P1 WP-9; WP-J, WP-K | 6 |
| WP-M | Basic reports, tenant setup screens, platform health screen | WP-I, WP-L | 3 |
| WP-N | Per-tenant move from the B10 worker to SES; legacy tenant email provider retirement | WP-J…WP-L; Q14; P1 exit | 3 |
| WP-O | Release, two-tenant isolation, real DNS/event round trip, exit evidence, traceability | All | 4 + release windows |

**Total: about 58.5 developer-days (estimate).** The audit's planning range for P2 was 4–6 weeks (about 20–30 days). That range was set before the code was inspected. This plan includes the settlement screens, the S3 snapshot, the legacy cutover and a full test matrix. The same overrun happened in P1 (39 days against 15–25). Treat the audit range as superseded, not as a target.

**Ordering logic:** WP-A and WP-B can start together. Nothing touches real AWS before its approval (A1–A3). No customer-domain send happens before WP-G, WP-H and WP-I exist and the send-mode guard allows it. No tenant moves off B10 before P1 exit and Q14.

## 6. Pulling domain setup forward

**Purpose.** Let a client add and verify a domain while the rest of P1 is still being built. DNS changes take days on the client's side, so starting early removes calendar time later. **Sending stays impossible throughout.**

**What the slice includes** (all in [p2-1](p2-1-tenant-domains.md)):
- WP-B in full: registry tables, normalization, ownership registry with the platform exception for `unnatify.com` and its subdomains.
- WP-C, reduced: the provisioner creates or fetches the customer's SES tenant, creates the domain identity with Easy DKIM (2048-bit), sets custom MAIL FROM (`bounce.<domain>`), and associates the identity with the SES tenant. **No configuration sets** in the slice, so the SNS topic policy change (A1) is not needed yet.
- WP-D in full: durable verification polling, manual "Check now", read-only drift report.
- WP-E, reduced: the domain API and DNS wizard for Tenant Admins; a read-only Super Admin list.
- WP-A, reduced: the "Email domains" feature key (default off) and the domain-management action, with audit. About 0.5 day of WP-A.

**Which P1 pieces it needs, and why:**

| P1 piece | Why the slice needs it |
|---|---|
| WP-1 | The provisioner runs as a service role from the P1 image: config, secret-file loading, health, redacted logs, shutdown |
| WP-2 | Provisioning observations are append-only rows in schema `comm`; the nonce table protects signed calls |
| WP-3 | The provisioner claims jobs and reports results through signed internal routes, never through CRM tables |
| WP-4 | Ordering only: P2 migrations follow 0171/0172, and the job fence copies the claim-generation pattern. This is a weak dependency |
| WP-7 (adapter parts only) | The `@aws-sdk/client-sesv2` dependency (owner install), the client factory with an explicit credential file, the account/region check, the error taxonomy and the refusal of endpoint overrides in production. The send path and send-mode guard are not needed |

Not needed: P1 WP-5, WP-6 (message dispatch), WP-8, WP-9 (events; domain verification is polled, not evented), WP-10, WP-12.

**What the slice must not do:**
- No send from a customer domain, by any path, until P2 sending, consent, suppression and the ledger exist (WP-G, WP-H, WP-I, WP-J). The provisioner IAM policy explicitly denies `ses:SendEmail`. No tenant-send IAM user exists yet (A3 is not requested in the slice).
- No tenant row moves to `dispatcher='COMM_SERVICE'`.
- A verified domain does **not** set `SenderIdentity.isVerified` on legacy SMTP senders. The wizard says "Verified. Sending from this domain is not available yet."
- No configuration sets, event destinations or topic policy change.
- No adoption of an existing SES identity that is not in the registry with our tags.
- No AWS deletion by the application. Removal is a manual owner step (Q3).
- No change to a customer's apex MX, SPF or DMARC. The wizard only reads them.
- No production deploy unless the owner approves the early-deploy exception in Q1.

**Estimate:** about **13.5 developer-days** (estimate): WP-B 2, reduced WP-C 4, WP-D 2.5, reduced WP-E 3, WP-A subset 0.5, plus about 1.5 for the runbook, IAM draft review and tests. This is mostly work **moved earlier**, not added. Allow about 1 extra day of rework if the P1 foundations change underneath it.

**Owner and operator time (not engineering):** create the provisioner IAM user and its key (A2), install the secret file, approve and run a narrow deploy, and have the pilot client's DNS editor add the records.

**Risks:**
- **Spec order.** P0-28 says follow the spec order. The slice is a deliberate exception, like the approved local start of P1. A production deploy before P0/P1 exit also contradicts P1 amendment 1 ("no P1 production migration or deploy before P0 exit and explicit approval").
- **Moving foundations.** P1 WP-1 to WP-3 are unfinished. Changes there cause rework.
- **Production IAM.** A wrong policy acts on the production account. Mitigation: explicit denies on platform resources, deletes and sending, plus negative tests before use.
- **Expectations.** A client sees "verified" months before sending works. Mitigation: clear wizard copy and a Super Admin gate.
- **Verification window.** SES stops checking DNS after a limited period (documented as 72 hours at the time of writing; verify). The wizard offers "Restart verification".
- **Stale resources.** A domain added and abandoned leaves an SES identity. Cost is small (spec §15 assumes USD 0.005 per tenant per month, unverified). Removal is a manual step.
- **No reputation risk** from the slice itself, because nothing sends.

**Decision needed:** **Q1** (§13). Recommended: build the slice locally now, in parallel with P1. Production use waits for an explicit early-deploy approval and approval A2.

## 7. Outlines for every P2 checklist item

Each outline names the WP, the reused code and the main tests. Section files follow when the WP is next.

### 7.1 Tenant SES provisioning, domains and DNS wizard (WP-B to WP-F)

Fully planned in [p2-1-tenant-domains.md](p2-1-tenant-domains.md). One SES tenant per CRM tenant (`unnatify-prod-tenant-<opaque>`). Domain identities with Easy DKIM 2048-bit and custom MAIL FROM. Per-tenant configuration sets `unnatify-prod-tenant-<opaque>-tx` and `-mkt`, publishing to the existing topic. All resources associated with the tenant and verified by listing. Registry, durable jobs, polling, drift report, wizard. Tests: T04 (repeat and interruption), T05 (pending, failed DKIM, wrong domain, verified).

### 7.2 Senders, Reply-To, permissions, defaults and routing (WP-G)

`SenderIdentity` gains a domain link, a kind (shared or personal), an owner user for personal senders, a Reply-To with a verification state, allowed categories and a status. A new sender-permission table lists the roles, teams or users allowed to use each shared sender. "Verified" comes only from the domain's SES state; the request field `isVerified` is ignored for SES senders (fixes F09). A personal sender is the user's own login email, allowed only when its domain is verified for the tenant and the admin enabled personal senders (Q7). Nobody can send as another user. From names are checked for CR/LF and header injection. Reply-To must be on a verified domain or an external mailbox confirmed by a link. Defaults per channel and category stay under the existing advisory lock. Routing for email in P2 is: explicitly chosen authorized sender, else the tenant default for the category, else a blocking `SENDER_REQUIRED` error. Ordered rule routing (spec §14) is P3. Tests: T11 (spoofing, hidden fields, two tenants), T05 (unverified domain blocks), T21 email part (no rule means block).

### 7.3 Communications gates in existing registries (WP-A)

New feature keys in the existing platform module and tenant feature system, for example `COMMUNICATIONS_EMAIL` and `COMMUNICATIONS_EMAIL_DOMAINS`. Unlike today's "missing means enabled" rule (F13), **missing means disabled** for these keys, through an explicit per-key default. Trial expiry is checked inline against `trialEndsAt`, not only by the periodic job. Actions such as `communication.send`, `communication.bulk_send`, `communication.domain.manage`, `communication.sender.manage`, `communication.consent.manage`, `communication.report.export`, `communication.billing.adjust` and `platform.communication.pause` map onto the existing permission names. The platform emergency stop (B09-D pattern) is checked at enqueue, at claim and in the service before each send. Super Admin changes go to `PlatformAuditLog` (B21). Platform auth never depends on these keys (D23). Tests: T02, T26, T30 and direct-route denial for each action.

### 7.4 Recipients, consent, preferences and suppression (WP-H)

A lightweight `CommunicationRecipient` registry (tenant, channel, normalized address, normalization version, raw input, links to lead/opportunity). Email normalization becomes conservative: domain lowercased, local part kept (F20). A migration report lists collisions. Existing opt-outs are never re-activated by normalization. `CommunicationConsent`/`History` gain purpose (category), evidence, source, actor and policy version; history stays append-only and the current state becomes a projection. `CommunicationSuppression` gains scope (tenant, platform safety), several active reasons per address, source and revocation audit. Re-consent never clears a hard bounce. Signed preference tokens (engineering choice E10) replace the raw outbox ID in new links. The old `/api/public/unsubscribe/[outboxId]` route and page keep working for already-sent mail. One-click POST is idempotent; GET only shows a confirmation. Consent and suppression are checked at enqueue and again at claim. Defaults per category come from Q8. Tests: T12, T01 for the public routes, normalization migration dry run on a copy of demo data.

### 7.5 Ledger (WP-I)

Approved by the owner as A01: a communications credit ledger with manual settlement in the existing platform-admin and tenant usage areas, separate from partner invoices. Proposed tables: price versions (effective-dated, currency, minor units), credit accounts per tenant and billing model, buckets (included quota per period, prepaid grants with optional expiry, postpaid with a cap), reservations, and append-only ledger entries (reserve, capture, release, hold, expiry, adjustment, settlement). Reserve inside the intent transaction. Capture exactly once when SES accepts the recipient. Release on known pre-acceptance failure or cancellation. Hold on `UNKNOWN_ACCEPTANCE` until reconciled. Corrections are new entries, never edits. Platform auth and system mail is non-billable but metered. Customer-owned providers count usage with no provider-credit debit (BYO semantics, even before BYO exists, Q12). A daily job reconciles ledger, acceptance and events and reports mismatches. Q9–Q11 fix the unit, buckets and the fate of the monthly counter. Tests: T13, T08 ledger part, T30 price versions.

### 7.6 Guarded send intent (WP-J)

`POST /api/communications/messages` returns `202` with a message ID, per spec §6. Tenant comes from the authenticated context. Individual sends from a lead or opportunity, basic bulk from a list selection (bounded chunks), the workflow `send_email` action (`src/lib/server/communications.ts`, `marketing-journeys.ts`) and API-key callers all call one policy function (E15). The function runs the spec §4 chain, reserves credits, writes the outbox row with `dispatcher='COMM_SERVICE'` for tenants on SES, and is re-run inside the claim. Rendering resolves tokens through the masked record readers, so a field the actor cannot see fails closed or uses an approved default. Template approval (existing) is enforced at claim. Stable errors: `FORBIDDEN`, `FEATURE_DISABLED`, `DOMAIN_UNVERIFIED`, `CONSENT_REQUIRED`, `SUPPRESSED`, `QUOTA_EXCEEDED`, `INSUFFICIENT_CREDITS`, `APPROVAL_REQUIRED`. The SES adapter gains tenant scope: tenant configuration set, `TenantName`, the tenant send credential (E9) and the existing rule that platform identities are never used for tenant scope. Tests: T01, T11, T21 email part, p95 intent latency against the spec's proposed 500 ms.

### 7.7 Sent-content snapshot (WP-K)

At claim, the CRM renders the final message once: sanitized HTML, plain text, subject, From, To, Reply-To, the unsubscribe headers and footer, and an attachment manifest (empty in P2). It stores the snapshot privately (Q13) with a SHA-256 and links it from the outbox row. The service sends exactly those bytes. The modal later reads the snapshot, never re-renders the template. Attachments stay disabled until the group 5 scanner decision and quarantine exist (spec §17). Retention follows the spec's proposed 1 year until the owner sets bounds (input I7). Expired content shows an explicit "unavailable" state. Tests: T10 (template edited after send), T24 parts that apply without files.

### 7.8 Timeline, modal, realtime and notifications (WP-L)

One primary activity per message per linked lead or opportunity (existing `createMessageActivity`). Delivery state and engagement counters are projected separately from events (P1 WP-9 projection). `Activity` gains `latestEventAt`, `latestEventType` and `activitySortAt = max(original, latest eligible event)`, with a batched backfill and an index (E12). The feed in `record-feed.ts` orders by `activitySortAt desc, id desc` with a keyset cursor. The card shows "Latest activity: Click at 12:30 AM". Nested event history expands without opening the modal. The modal has three tabs (content, events, restricted technical details) and renders HTML in a sandboxed frame with remote content blocked (E14). Realtime sends opaque record-scoped invalidations through the existing SSE path (A02); the browser refetches with its cursor. Notification rules use the spec §10 defaults (routine events off; failures, bounces, low credits and domain or tenant pauses on) with dedupe and cooldown. Tests: T07 UI part, T09, T10, T27.

### 7.9 Basic reports, tenant setup and platform health (WP-M)

Extend the existing reporting dataset registry with communication datasets: accepted, delivered, bounced, complained, failed, blocked by reason, credits reserved/captured/released, and reconciliation mismatches. Each shows its freshness and marks unsupported metrics as N/A, not zero. Tenant Admin setup under Settings → Communications: domains, senders, consent categories, sending limits. Super Admin health: per-tenant domain and SES tenant state, drift, queue age, unknown acceptance, DLQ depth, account quota use. Tests: T23 basics with fixture reconciliation, T01 report permissions.

### 7.10 Tenant move to SES and legacy email retirement (WP-N)

Per tenant: verified domain, sender, consent and credits ready → `TenantCommunicationSettings.emailDispatcher` goes `LEGACY` → `COMM_SERVICE_CANARY` (chosen users or sources) → `COMM_SERVICE`. The dispatcher is chosen once per message when the intent is written, so a message is never owned by two workers (P0 invariant 3). Rollback sets the tenant back to `LEGACY` for new messages only. Legacy SMTP/HTTP **email** providers stop accepting new email after the window in Q14 (D02: final email is SES only). WhatsApp and SMS provider rows are untouched. Tests: T29 per-tenant rollback, no dual send under concurrency.

## 8. Migrations (described; numbers are the next free ones at implementation time)

All additive, with `lock_timeout`/`statement_timeout` like 0165/0166, inside the runner's transaction. Tenant tables use non-null `tenantId`, FORCE RLS and tenant-composite foreign keys. Platform tables use explicit platform scope.

| Label | Content | WP |
|---|---|---|
| M2-1 | Domain registry: `CommunicationSesTenant`, `CommunicationDomain`, platform-scope `CommunicationDomainOwnership` (unique account+region+domain, platform exception rows), `CommunicationConfigurationSet`, `CommunicationProvisioningJob` (lease and generation fence); `comm.provisioning_observation` (append-only, service INSERT/SELECT only). Detail in p2-1 | WP-B |
| M2-2 | Feature keys and actions as seed rows in the existing registries, with explicit default-off entries | WP-A |
| M2-3 | `SenderIdentity` additions (domain, kind, owner user, Reply-To and its verification, categories, status); `CommunicationSenderPermission` | WP-G |
| M2-4 | `CommunicationRecipient` and links; consent purpose/evidence/policy version; suppression scope/reasons/revocation; old opt-outs preserved | WP-H |
| M2-5 | Ledger tables (price versions, accounts, buckets, reservations, append-only entries with UPDATE/DELETE refused by trigger like `PlatformAuditLog`, settlements) | WP-I |
| M2-6 | `CommunicationOutbox` tenant send fields: domain, configuration set, reservation, content reference and hash, template version; `TenantCommunicationSettings` (dispatcher route, personal-sender switch) | WP-J, WP-K, WP-N |
| M2-7 | `Activity.latestEventAt`, `latestEventType`, nullable `activitySortAt`; batched backfill; feed index (out-of-band `CREATE INDEX CONCURRENTLY` if the table has grown) | WP-L |

No migration relaxes an existing grant. The restricted-login release (B2-6) needs explicit grants for every new table; each WP report lists them.

## 9. Flags, dark launch and canary

| Flag | Where | Values / effect |
|---|---|---|
| `COMM_TENANT_PROVISIONING_ENABLED` | Service env, provisioner role | false: the provisioner runs health only |
| `COMMUNICATIONS_EMAIL_DOMAINS` | Tenant feature (default off) | Shows the domain wizard for that tenant |
| `COMMUNICATIONS_EMAIL` | Tenant feature (default off) | Allows business sends through SES for that tenant |
| `COMM_TENANT_SEND_ENABLED` | Service env | false: every tenant-scope send is refused before the SES call, whatever the data says |
| `COMM_SES_SEND_MODE` | Service env (P1) | Applies to tenant sends too: `allowlist` during the canary, `live` after |
| `TenantCommunicationSettings.emailDispatcher` | Data, per tenant | `LEGACY` (default) → `COMM_SERVICE_CANARY` → `COMM_SERVICE` |

**Release sequence** (after P1 exit):
1. Clean install, typecheck, lint, unit, PG16 harness; both images built; digests recorded.
2. Backup → additive migrations → CRM image with all new flags off.
3. Owner applies approved AWS changes (A1–A3) and the secret files. Provisioner role starts with provisioning off; readiness checked.
4. Enable provisioning; Super Admin enables `COMMUNICATIONS_EMAIL_DOMAINS` for the internal test tenant; real test domain verified.
5. Tenant configuration sets created; simulator sends from the test domain under `allowlist`; events reach the timeline.
6. Enable `COMMUNICATIONS_EMAIL` and `COMM_TENANT_SEND_ENABLED` for the internal tenant, `emailDispatcher=COMM_SERVICE_CANARY`. Monitor for the agreed window.
7. Per customer tenant, with the owner's approval: domain verified → canary → `COMM_SERVICE`. Legacy email retirement per Q14.

**Rollback:** `emailDispatcher=LEGACY` for new messages; `COMM_TENANT_SEND_ENABLED=false` stops all tenant sends; queued SES intents drain or expire and are never re-sent by SMTP; accepted and unknown rows reconciled; ledger never rewritten. The prior CRM image ignores the new columns and tables.

## 10. Mapping to D and T IDs

| ID | P2 contribution | Where |
|---|---|---|
| D02 | Central SES for tenants; native tenants; BYO groundwork per Q12 | p2-1, §7.5, §7.10 |
| D03 | Verified tenant domains mandatory for business email; platform domains refused for tenants | p2-1, §7.2, §7.6 |
| D04 | Shared and personal senders with RBAC | §7.2 |
| D05 | Real Reply-To; no inbound | §7.2 |
| D06 | Ledger: included, prepaid, postpaid, versioned prices | §7.5 |
| D07 (part) | Immutable sent snapshot; editor work is P3 | §7.7 |
| D08 (basic) | Individual, basic bulk, workflow, API on one path | §7.6 |
| D09 (policy) | Consent, preferences, suppression, emergency stop | §7.3, §7.4 |
| D10 (basic) | Basic reports with freshness and N/A | §7.9 |
| D11 | Snapshot storage, retention | §7.7 |
| D12 (part) | Existing template approval enforced at claim; approval policies are P3 | §7.6 |
| D13 | One activity per message, nested history, latest sort, modal | §7.8 |
| D14 | Record-scoped realtime, notification rules | §7.8 |
| D15 | Automated tenant provisioning and reconciliation | p2-1 |
| D16 (shell) | Settings → Communications pages | §7.9 |
| D19 (email, basic) | Multiple senders, defaults, no-rule block | §7.2 |
| D22 (contracts) | Recipient registry and links | §7.4 |
| D23 | Default-off feature keys and actions; platform auth independent | §7.3 |
| T01 | Two-tenant isolation across every new path | all |
| T02 | Entitlement or trial revoked after enqueue | §7.3 |
| T04 | Repeated and interrupted provisioning | p2-1 |
| T05 (tenant) | DNS pending, DKIM failure, wrong domain, verified sender, alignment | p2-1, §7.2 |
| T06 (tenant) | Tenant configuration set events end to end | p2-1, §7.8 |
| T07 (UI) | Monotonic latest sort, genuine repeats kept | §7.8 |
| T08 (ledger) | Unknown acceptance holds the reservation | §7.5 |
| T09, T10 | Reordering, exact snapshot modal | §7.7, §7.8 |
| T11 | Sender spoofing, hidden merge fields | §7.2, §7.6 |
| T12 | Opt-out races, RFC 8058, scanner GET | §7.4 |
| T13 (non-BYO) | Ledger concurrency | §7.5 |
| T21 (email part) | No rule means block; no fallback after uncertain acceptance | §7.2 |
| T23 (basic) | Report reconciliation | §7.9 |
| T26 (part) | Tenant pause and emergency stop hold pending sends | §7.3 |
| T27 | Realtime reconnect, notification dedupe | §7.8 |
| T29 (part) | Per-tenant dispatcher rollback | §7.10 |
| T30 (part) | Feature and price changes take effect immediately; history unchanged | §7.3, §7.5 |

No T row is marked passed beyond this scope. T24 file parts wait for attachments.

## 11. Test and tooling rules

P1_PLAN §9 applies unchanged: disposable PostgreSQL 16 only, every variable inline on one command line (zsh does not split an env string), target asserted first, native PG16 tools, Node 24, dependencies added only through `package.json` + `npm run lockfile:update` + the owner's safe install. Additions for P2:
- **AWS provisioning** is tested against an injected client and a loopback stand-in server (the P1 E11 pattern), never real AWS from a laptop.
- **Real-AWS tests** run only after the owner approves the related AWS change, on the VPS or through the dark deploy, with a test domain the owner names (input I8). Tenant test sends go only to the SES simulator or the staff allowlist.
- **Two-tenant tests** use two generated tenants and the restricted runtime roles, with concurrent requests.
- **Ledger tests** run concurrent transactions against PG16 (not mocks) and assert balances from the append-only entries.
- **Normalization migration** gets a dry-run report on generated demo data before it runs anywhere.
- **Records:** never write to git. Keep implemented / tested / fixture-applied / normal-dev-applied / deployed / production-activated separate.

## 12. Engineering choices (recorded; not owner decisions; object if needed)

| ID | Choice | Reason |
|---|---|---|
| E1 | Domain registry, jobs and ownership live in CRM tables; the service writes only append-only observations in schema `comm` | G2 principles 1 and 4 |
| E2 | One SES tenant per CRM tenant, named `unnatify-prod-tenant-<opaque>`; the opaque ID is random and stored in the registry, never the CRM tenant ID or slug | Matches the recorded `unnatify-prod-tenant-*` pattern (the spec's `unnatify-prod-t-<id>` was a placeholder); no tenant data in AWS names |
| E3 | Two configuration sets per tenant: `<tenant>-tx` (no open/click, transactional and business) and `<tenant>-mkt` (marketing; open/click only when the tenant enables tracking; off by default) | Bounded resources (spec §8 step 4); auth never uses tenant sets |
| E4 | Provisioning steps are idempotent "ensure" operations: read first, create if absent, verify our tags before reuse, never adopt untagged resources | T04; spec §8 step 1 |
| E5 | Verification polling is scheduled in SQL (`nextCheckAt`), not in timers or Redis | Survives restarts (T25) |
| E6 | Tenant MAIL FROM is `bounce.<domain>` with `BehaviorOnMxFailure = USE_DEFAULT_VALUE`; activation still requires MAIL FROM SUCCESS; a later MX failure raises drift and pauses business senders on that domain | A customer DNS mistake should not hard-reject mail while DKIM still aligns DMARC; platform mail keeps `REJECT_MESSAGE` |
| E7 | Advisory DNS lookups (record seen or not seen) are made by the provisioner and shown in the wizard; SES status is authoritative | Faster feedback; one place for external calls |
| E8 | Public-suffix checks use a pinned public-suffix package added through the dependency rules (owner installs); a vendored list with an update script is the fallback | No such package is installed today |
| E9 | Tenant business sends use a separate IAM user and credential file from platform sends (A3); the sender container holds both files and picks the client by scope; each client refuses the other scope | Spec §7 Step 5 "separate platform-auth send identity from tenant-business" |
| E10 | Preference tokens are HMAC-signed with a key ID from the G5 keyring: tenant opaque ID, recipient ID, purposes, issue time, expiry (1 year, renewable). No PII in the URL | Spec §6 |
| E11 | Ledger amounts are integers in minor units with a currency code on each price version; credits are integer units; entries append-only and trigger-protected | Spec §15 "not JS float" |
| E12 | `activitySortAt` added nullable, backfilled in batches, then indexed | Spec §5 |
| E13 | Realtime uses the existing SSE reader with opaque record-scoped invalidations | A02; spec §10 |
| E14 | Snapshot HTML is shown in a `sandbox` iframe with a strict CSP and remote content blocked; links are inert | Spec §10 modal rules |
| E15 | One policy function serves API, bulk, workflow and API-key callers and runs again in the claim | Audit F05 |

## 13. Decisions for the owner (ask one at a time, in this order; recommended option first)

Each question is asked once, when its WP is next. The answer goes into HANDOFF/LEDGER and is not re-asked. **Already decided, do not re-ask:** spec order and go-live after P0–P3 (P0-28); one AWS account `433464105528` in `ap-south-1` (P0-35, P1 Q1); separate restricted IAM users with keys in Docker secret files and 90-day rotation (P1 Q3); tests in the production account with simulator/allowlist safeguards (P1 Q2); the two-container runtime for sender and events (P1 amendment); the communications credit ledger with manual settlement and no gateway (A01); G2 decisions 1–3; G5 Q1–Q5.

**Q1 — Pull domain setup forward, in parallel with the rest of P1?** (blocks the §6 slice)
- **(a) Recommended:** yes. Build the §6 slice locally now, on top of P1 WP-1 to WP-4 and the WP-7 adapter pieces. Production use waits for two explicit approvals: an early, narrow deploy (CRM migrations M2-1 and the provisioner role only, sending code off) and the provisioner IAM user (A2). A pilot client can then add and verify a domain. No sending is possible.
- (b) Build the slice locally now, but deploy nothing until P1 has exited. Clients start DNS work only after P1.
- (c) Do not pull it forward. Build domains in normal P2 order.

**Q2 — Where does tenant provisioning run?** (blocks WP-C)
- **(a) Recommended:** a third container from the same image, `communications-provisioner` (`COMM_ROLE=provisioner`), holding only the provisioner credential file. About 100–150 MB more memory when idle (estimate, to confirm against the busy-hours snapshot).
- (b) Inside the events container, which would then hold two AWS keys.
- (c) In the CRM worker. Not recommended: it would put an AWS key in the CRM environment, against G2.

**Q3 — How much can the provisioner IAM identity do?** (blocks WP-C against real AWS; approval A2)
- **(a) Recommended:** one IAM user `unnatify-prod-comm-provision` that can create and read SES tenants, identities, MAIL FROM settings, associations and (from WP-F) tenant configuration sets. It has **no delete actions**, explicit denies on platform resources and on sending, and is limited to `ap-south-1`. Removing a customer domain from AWS is a manual owner step from a checklist the CRM generates. Draft policy in [p2-1 §4](p2-1-tenant-domains.md#4-provisioner-iam-identity-reserved-not-created).
- (b) Two users: a read-only reconciler and a mutator. Tighter, but one more key to rotate.
- (c) One user that may also delete. Not recommended before deprovisioning has been tested.

**Q4 — Who can add and verify a domain for a tenant?** (blocks WP-E)
- **(a) Recommended:** the Tenant Admin (new action `communication.domain.manage`), only after the Super Admin has enabled "Email domains" for that tenant and set its domain limit. Adding a domain only creates an unverified identity; DNS verification proves control.
- (b) The Tenant Admin requests; the Super Admin approves each domain before anything is created in AWS.
- (c) Super Admin only.

**Q5 — Which domain does a client verify?** (blocks WP-E)
- **(a) Recommended:** the domain the client wants in From, apex allowed (for example `acme.com`). The client adds only the three DKIM CNAMEs and, on the new `bounce.acme.com` subdomain, one MX and one SPF TXT. The apex MX, SPF and DMARC are never touched. The wizard also suggests a dedicated subdomain for high-volume marketing.
- (b) Require a dedicated sending subdomain (for example `mail.acme.com`). Better reputation separation, but From addresses change.
- (c) Apex only, no subdomains.

**Q6 — DNS wizard or DNS automation?** (blocks WP-E)
- **(a) Recommended:** a guided manual wizard. It shows the exact records with copy buttons, checks DNS live (advisory), shows SES status (authoritative), detects common mistakes (doubled suffix, proxied CNAME, second SPF) and has short help notes for common DNS hosts. No DNS provider credentials are ever collected.
- (b) Also offer automatic record creation through a DNS provider API (for example Cloudflare or Route 53) with a token the client grants. Faster for some clients; adds credentials to store and more scope.
- (c) A plain record list with a manual "Check" button only.

**Q7 — Which senders may users use?** (blocks WP-G)
- **(a) Recommended:** shared senders (admin-created addresses on verified domains, each limited to chosen roles, teams or users and categories) plus personal senders (a user's own login email, only if its domain is verified for the tenant and the admin turned personal senders on). Nobody can send as another user. Reply-To must be on a verified domain or an external mailbox confirmed by link.
- (b) Shared senders only.
- (c) Anyone with send permission may use any address on a verified domain. Not recommended (impersonation, T11).

**Q8 — Default consent rules by message category?** (blocks WP-H)
- **(a) Recommended:** transactional and business messages may be sent unless the recipient opted out. Marketing needs recorded consent by default. A Tenant Admin may switch a purpose to an opt-out basis only by recording a lawful-basis statement, which is audited. Existing opt-outs stay. Hard bounces and complaints always suppress. (Not a legal determination; the owner should confirm with counsel for the markets served.)
- (b) Opt-out basis for every category (today's behaviour, where no record means allowed).
- (c) Recorded consent for every non-auth category.

**Q9 — What is a credit, and when is it charged?** (blocks WP-I)
- **(a) Recommended:** 1 credit = 1 recipient accepted by SES (each To, CC and BCC counts). Amounts in integer minor units with the currency stored on each price version (INR first, per input I3). Reserve at intent, capture at acceptance, release on known failure before acceptance, hold on unknown acceptance. Bounces after acceptance are billable. Business test sends are billable. Platform auth and system mail are not billed but are metered.
- (b) Charge at delivery instead of acceptance, so bounces are free. Needs late capture and longer holds.
- (c) Count units only in P2, with no money amounts. Does not meet the P2 exit.

**Q10 — Buckets, expiry and postpaid limits?** (blocks WP-I)
- **(a) Recommended:** spend the included quota first (resets each period in the tenant's time zone, no carryover), then prepaid grants with the oldest expiry first (no expiry by default; the Super Admin may set one per grant), then postpaid only if enabled for the tenant, always with a hard cap. No negative balance otherwise. No refund after acceptance by default.
- (b) The same, but prepaid grants expire after 12 months by default.
- (c) Prepaid only in P2; postpaid and included quota later. Does not meet the P2 exit.

**Q11 — What happens to today's monthly message cap?** (blocks WP-I)
- **(a) Recommended:** keep `maxMonthlyMessages` as a separate traffic safety cap, apart from money. For sends through the new path, remove the source-name exemption, so business test sends count. Legacy B10 sends keep today's counter until their tenant moves (WP-N).
- (b) Replace the counter with the ledger's included quota.
- (c) Keep both, including the exemption.

**Q12 — How much of BYO SES goes into P2?** (blocks WP-I and the connection fields in WP-J)
- **(a) Recommended:** P2 builds the groundwork only: the connection ownership field (`PLATFORM` or `CUSTOMER`), the credential-reference column (G5 §3.1) and the ledger's no-debit rule with tests. The G5 §3.7 resolve-credential operation, STS assume-role, external IDs and the onboarding checklist come in P3 (spec §20).
- (b) Full BYO SES in P2. About 6–8 more developer-days (estimate) and a cross-account test account.
- (c) No groundwork in P2.

**Q13 — Where are sent-content snapshots stored?** (blocks WP-K)
- **(a) Recommended:** in the existing private S3 app-files storage (live since P0-40) through the CRM storage abstraction, under a per-tenant prefix, with a hash in PostgreSQL and deletion by a CRM retention job.
- (b) In a PostgreSQL table. Simpler, but grows the database and nightly backups (roughly 20–100 KB per email; an estimate).
- (c) Keep only today's outbox body. Fails D13 and T10.

**Q14 — When do tenants' existing SMTP/HTTP email connectors stop?** (blocks WP-N)
- **(a) Recommended:** per tenant. Once its domain is verified and the canary is healthy, new email goes through SES. The tenant's legacy email connector stays available as a rollback for 14 days, then is blocked for new email. WhatsApp and SMS connectors are untouched.
- (b) Keep tenant SMTP as a permanent alternative. Not recommended: D02 says final email is SES only.
- (c) Move all tenants on one date.

### 13.1 AWS changes that need explicit owner approval (not decisions; each approved when its WP is next)

| ID | Change | Needed by |
|---|---|---|
| A1 | Add a statement to the `unnatify-ses-events` topic policy allowing SES to publish from `arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*` with `AWS:SourceAccount = 433464105528`. Exact text in p2-1 §5 | WP-F |
| A2 | Create the IAM user `unnatify-prod-comm-provision` with the policy in p2-1 §4 (after Q3), one access key, stored in `/opt/unnatify-secrets/comm/aws_ses_provisioner` | WP-C real AWS; the §6 slice in production |
| A3 | Create a tenant-business send IAM user (proposed `unnatify-prod-comm-send-tenant`) with the draft in p2-1 §6; credential file `/opt/unnatify-secrets/comm/aws_ses_sender_tenant` | WP-F, WP-J |

Engineering performs none of these. It supplies the text, reviews the pasted read-only output and records the evidence.

## 14. Inputs needed (facts, not decisions; ask when the related step is next)

| ID | Input | Needed for |
|---|---|---|
| I1 | First pilot tenant, its domain(s) and who edits its DNS (G05) | §6 slice, WP-E |
| I2 | Default domain limit per tenant and per plan | WP-A, WP-E |
| I3 | Currency, price versions, pack definitions, included allowances (G06). The spec's tariff tables are not approved | WP-I |
| I4 | Customer invoice and tax requirements, if invoices will be issued | Later than P2 unless required |
| I5 | Consent purposes and categories each tenant should start with | WP-H |
| I6 | Privacy policy and acceptable-use URLs and a support contact for the preference page | WP-H |
| I7 | Retention bounds for snapshots and raw events (G08) | WP-K |
| I8 | A real test domain the owner controls for the DNS/event round trip (not `unnatify.com` or its platform subdomains, and not a domain of the independent website) | WP-O, §6 |
| I9 | Staff recipients for tenant canary sends (the existing staff allowlist may be reused) | WP-J, WP-O |

## 15. What P0 and P1 must still deliver (honest list)

- **P1 is mostly unbuilt.** WP-1, WP-2 and WP-4 are in progress locally; WP-3 and WP-5 to WP-13 have not started. P2 relies on the lifecycle, claim fence, queues and rate budget (WP-5, WP-6), the adapter and send-mode guard (WP-7), event intake and projection (WP-8, WP-9) and platform suppression.
- **P1 acceptance items still owed:** the two negative IAM tests (unapproved From address; unapproved configuration set), simulator acceptance through the service, the staff canary and the auth cutover.
- **P1 dependency install:** `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs` need the owner's safe install.
- **P0 exit:** owner deploy and G5 release steps 1–6, seven backup nights plus a restore test, the busy-hours capacity snapshot (sets the provisioner container's memory and the pool budgets), the restricted-login release B2-6 (new tables need explicit grants), and the B07 notification window.
- **B21 platform audit** (P0-39) is implemented locally, not deployed. P2's Super Admin actions need it.
- **G5** is implemented locally, not deployed. P2 needs its keyring for preference-token keys; BYO credential resolution waits for Q12.
- **Group 5 scanner decision** is open. Attachments stay off until it exists.
- **The B10 `dispatcher='LEGACY'` discovery filter** is deferred in P1 until after the P0 commit. WP-N needs it.
- **Account-level limits stay shared.** Native SES tenants do not separate the account's sending quota, its overall reputation or its enforcement status. A problem caused by one tenant can still restrict every tenant and platform mail. P2 must never claim otherwise.
