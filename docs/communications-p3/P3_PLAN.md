# Communications P3: plan and index

**Written 13 December 2026. Status: this is a plan. Nothing in it is built.** P3 implementation has **not started**. No source, test, migration, dependency, AWS resource, IAM change, DNS record or production setting exists because of this document. No P3 owner decision in it has been asked yet.

**Authority:** the approved [engineering specification](../Unnatify_Communications_Engineering_Spec.md). All of D01–D23 and T01–T30 stay mandatory. §20 defines P3: "full email campaign management, scheduling/A-B, drag/drop, approvals, reputation, analytics/attribution, external recipients, BYO SES", exit "campaign load, provider policies, cross-account role and billing tests". The P3 checklist and exit also come from the [phase 0 audit](../COMMUNICATIONS_PHASE_0_AUDIT.md#p3--complete-email-product). P2 state comes from the [P2 plan](../communications-p2/P2_PLAN.md), [P2 handoff](../communications-p2/HANDOFF.md) and [P2 ledger](../communications-p2/LEDGER.md). P1 state comes from the [P1 plan](../communications-p1/P1_PLAN.md) (including its amendment block) and the [P1 ledger](../communications-p1/LEDGER.md). Also binding: the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md) and the [G5 credential contract](../communications-phase-0/G5_CREDENTIAL_CONTRACT.md). If this plan disagrees with those records, the records win. Correct this plan.

**Owner scope rulings that shape this plan (13 December 2026, received through the coordinator, recorded in [LEDGER.md](LEDGER.md) when the first entry is written):**
- Full P3 campaign management must be built **before the owner's first push**, together with P2 client-domain sending. Go-live still waits for P0–P3 (P0-28).
- **BYO SES (customer-owned SES with a cross-account role) is removed from P3 and deferred** (P2 Q12 answered "no BYO SES at all for now"). The spec's P3 exit item "cross-account role tests" is therefore **not part of P3 exit**. D02's optional customer-owned SES stays mandatory spec scope for a later phase. See §1 "Not in P3".
- P2 decisions Q7–Q14 are answered (§2.1). P3 builds on them and never re-asks them.

| File | Covers |
|---|---|
| this file | Goals, inventory of the existing marketing code, entry and exit, work packages WP-3A…WP-3P with estimates, outlines for every spec §14/§16 requirement, migrations, flags, D/T mapping, tooling rules, engineering choices, owner decisions, AWS changes, inputs, P2 dependencies, risks |
| [HANDOFF.md](HANDOFF.md) / [LEDGER.md](LEDGER.md) | Current state and dated log for P3 |

Section files (p3-1 … ) are written when their work package is next. Their decisions must be answered first.

**Naming used in this folder (chosen so nothing clashes with P1 or P2):** work packages `WP-3A`…`WP-3P` (P1 used `WP-1`…`WP-13`, P2 used `WP-A`…`WP-O`); owner decisions `P3-Q1`…; engineering choices `P3-E1`…; AWS changes `P3-AWS1`…; inputs `P3-I1`…; inventory findings `P3-F1`…. "P2 WP-J" means a P2 package and "P1 WP-6" a P1 package.

**Every number of developer-days in this folder is an estimate.** None is a commitment.

---

## 1. Goals

P3 delivers spec §20 "P3" (minus BYO SES, by owner ruling) and the seven audit P3 checklist items:

1. **Campaign engine (D08, D21 email part).** One-time and recurring email campaigns on the P2 send path. The spec §14 state machine. One run per scheduled occurrence with a unique idempotency key. Timezone-aware scheduling with DST and missed-run rules. Snapshot or dynamic audience chosen at approval. Bounded chunked expansion with backpressure and tenant fairness. Budget and recipient caps. Dry run with cost estimate. Pause and cancel that stop pending work only.
2. **Audiences (D22, spec §14).** Existing lead lists, saved views and the CRM filter AST, opportunity audiences, external recipients, CSV and authorized API sources. Address-level dedupe per run. Field-permission checks on filters and personalisation. Eligibility reasons recorded per recipient.
3. **A/B tests and resends (D08).** Stable randomized buckets, the same eligibility for every variant, a predeclared metric and window, no claim of statistical significance. Resend to apparent non-openers or non-clickers with frequency checks and a visible tracking caveat.
4. **Templates and the drag-and-drop builder (D07).** Rich text, sanitized HTML and a schema-based block builder. Reusable tenant and system catalogue, folders, immutable versions, required variables and defaults, a variable picker built on real CRM field definitions and permissions, safe previews, test sends, campaign images. Link handling that never tracks authentication or transactional mail and tracks marketing mail only under the tenant's tracking setting.
5. **Approvals (D12).** Approval policies by category, role or team, template, recipient count and budget, through the existing approval inbox. Each approval is bound to an immutable campaign version hash. A material change invalidates it. Dynamic audiences are rechecked against the approved cap at run time.
6. **Routing (D19 email, spec §14).** Ordered, versioned tenant routing rules for email senders. The chosen rule and the reason are stored on each message. No rule means the send is blocked. Hooks only for channel conditions and fallback (P5).
7. **Reputation and sending safety (D09, spec §11).** Rolling bounce and complaint rates per tenant, domain and sender with minimum denominators. Warning, restrict and pause actions. Warm-up and per-tenant daily campaign caps. SES account enforcement status. Super Admin remediation. Pause can't be bypassed by another sender, connector or channel.
8. **Analytics and attribution (D10, spec §16).** Idempotent rollups, cohort-based metrics with visible freshness, time zone, denominator and attribution method. Link analytics without token values. Campaign, run and variant funnels with separate denominators. Financial datasets from the P2 ledger. Last-eligible-click attribution with a lookback window and no causal claims. Safe exports.
9. **External recipients (D22).** A lightweight tenant-scoped registry with matching, ambiguity resolution and history linking. CSV import with schema, consent-evidence and formula-injection protection. External sending and automatic lead creation are off by default.
10. **Workflow integration (D21: "complex journeys in existing workflow engine").** Journeys keep using the existing automation engine. P3 adds template-version selection and purpose to its send step, durable engagement triggers carrying campaign and link context, and deterministic split tests. No second journey builder.
11. **Billing in campaigns (D06, spec §15).** Credits reserved per run chunk on the P2 ledger. Budget caps enforced at reservation. Reservations released on pause or cancel. Campaign financial reports.

### Not in P3

- **BYO SES (customer-owned SES, cross-account role, customer SQS polling, BYO billing semantics): deferred by owner decision (P2 Q12, 13 December 2026).** The spec's P3 exit item "cross-account role tests" and T13's BYO case are deferred with it. When it is picked up, the starting points are G5 §3.7 (the resolve-credential operation, `{roleArn, externalId}`), spec §8 "Customer-owned SES" and P1's per-account limiter keys (`comm.attempt` is already indexed by provider account and region, migration 0177). P3 adds nothing that would block it.
- WhatsApp (P4–P5): no WhatsApp campaign, template binding or channel fallback is built. Only the hooks in §6.14 are left.
- SMS and voice: not built (spec §20). Existing SMS and WhatsApp `MarketingCampaign` rows keep working on the legacy path unchanged (audit migration rule 9).
- Custom open/click tracking domains (SES default tracking domain until then, as in P2). Recipient-local send times ("9 am in each recipient's zone"). Statistical significance testing (P3-Q10 keeps it out unless the owner asks for it later).

## 2. What P2, P1 and the CRM give P3

### 2.1 From P2 and P1 (state as of 13 December 2026)

**Decided P2 inputs P3 builds on (owner, 13 December 2026; do not re-ask):**

| P2 decision | What it means for P3 |
|---|---|
| Q7 senders | Shared senders with role/team/user limits plus opt-in personal senders; nobody sends as another user; Reply-To must be verified. Campaign and routing-rule senders come only from this set |
| Q8 consent | Marketing needs recorded consent by default; an admin can switch a purpose to opt-out basis only with an audited lawful-basis statement; hard bounces and complaints always suppress. Every P3 campaign is MARKETING unless an authorized user classifies it otherwise under §6.15 |
| Q9 credits | 1 credit per recipient SES accepts (To, CC and BCC each count); reserve at intent, capture at acceptance, release on failure before acceptance, hold on unknown; bounces after acceptance are billable; amounts in minor units with currency on each price version |
| Q10 buckets | Included quota first, then prepaid (oldest expiry first, no default expiry), then postpaid with a hard cap only if enabled; no refund after acceptance |
| Q11 cap | `maxMonthlyMessages` is **replaced by the credits ledger** on the new path (the included quota is the only count limit); legacy-path tenants keep the old counter until they move. P3's warm-up and daily caps (§6.11) are reputation safety controls, not a billing count, and are asked separately (P3-Q13) |
| Q12 BYO | No BYO SES for now (see §1) |
| Q13 snapshots | Sent-content snapshots in the private S3 app-files bucket through the CRM storage abstraction. Campaign HTML snapshots use the same store |
| Q14 legacy connectors | Tenants move off legacy connectors one at a time with a 14-day rollback. P3's engine runs a tenant's email campaigns only after that tenant is on SES (§6.1) |

Also decided earlier (P2 handoff): P2 Q1–Q6 (domain slice), default domain limit 3, spec order, one AWS account `433464105528` in `ap-south-1`, the two-container runtime plus the provisioner container, the communications ledger with manual settlement (A01).

**P2 work packages P3 needs (state now):**

| P2 piece | What P3 uses it for | State now |
|---|---|---|
| Domain slice (WP-B, reduced WP-C/D/E, WP-A subset): migration 0173, provisioner, wizard | Verified tenant domains for campaign senders | Implemented locally and locally tested; provisioner wired; not reviewed, committed or deployed; A2 not approved |
| WP-A gates (default-off keys, actions, trial, emergency stop) | P3 feature keys and actions use the same registry and default-off rule; reputation pause reuses the emergency-stop checks | Not started (only the domain feature key exists) |
| WP-F tenant configuration sets `-tx` / `-mkt` (A1, A3) | Campaign mail goes through `-mkt`; tracking options live there | Not started |
| WP-G senders | Campaign senders, routing-rule targets, A/B sender variants | Not started (decision Q7 answered) |
| WP-H recipients, consent, preferences, suppression, signed tokens, RFC 8058 | Recipient registry that external recipients extend; consent and suppression at enqueue and claim; one-click unsubscribe and preference links in every campaign message | Not started (decision Q8 answered) |
| WP-I ledger | Chunk reservations, budget caps, cost estimates, financial reports | Not started (decisions Q9–Q11 answered; input I3 prices still open) |
| WP-J send intent and one policy function | Every campaign message is an intent written through it | Not started |
| WP-K sent-content snapshot | Campaign messages are rendered and snapshotted at claim; the modal shows the snapshot | Not started (decision Q13 answered) |
| WP-L timeline, realtime, notification rules | Campaign messages appear as activities; campaign notifications use the rules | Not started |
| WP-M basic reports | P3 analytics extend these datasets | Not started |
| WP-N per-tenant move off B10 | Decides when a tenant's email campaigns switch engine | Not started (decision Q14 answered) |

**From P1 (local, not deployed):** the `campaign` workload with its own concurrency and batch defaults (`apps/communications/src/dispatch/runtime.ts`), the shared rate bucket with the auth reserve (`apps/communications/src/limits/`), tenant claim discovery that already ranks candidates round-robin by tenant (`src/lib/server/comm-claims.ts`), normalized events in `comm.provider_event_inbox` and the CRM projection (`src/lib/server/comm-projection.ts`, `CommunicationEventProjection`), `UNKNOWN_ACCEPTANCE` handling and the claim `release` operation. Production access is granted at **50,000 recipients per rolling 24 hours and 14 per second** (P1 ledger). The auth reserve is 3/s and 5,000/day at that quota.

### 2.2 The CRM's existing marketing code (verified in code on 13 December 2026)

**Tables** (all tenant-owned, `text` IDs):

| Table | Migration(s) | What it holds |
|---|---|---|
| `MarketingCampaign` | 0021; `launchState` 0136 | Name, `channel` (EMAIL/WHATSAPP/SMS), `campaignType` (BROADCAST/DRIP), `status` (DRAFT, PENDING_APPROVAL, APPROVED, SCHEDULED, RUNNING, COMPLETED, PAUSED, CANCELLED), `audienceType` (LEAD_LIST/SAVED_VIEW/MANUAL) + `audienceConfig`, template/provider/sender references, `subject`, `body`, `tokens`, `utmDefaults`, `fallbackConfig`, `throttlePerMinute`, `quietHours`, `scheduledAt`, `approvedBy/At`, `launchState` (batch cursor, lease). RLS policy from 0021 |
| `MarketingCampaignStep` | 0021 | DRIP steps: order, delay minutes, channel, template, subject, body, fallback channel |
| `MarketingCampaignRecipient` | 0021; `stepOrder` + unique `(campaignId, entityType, entityId, stepOrder)` 0159 | One row per recipient per step: status PENDING/QUEUED/SENT/FAILED/SUPPRESSED, `outboxId` |
| `MarketingJourney`, `MarketingJourneyVersion`, `MarketingJourneyEnrollment` | 0036; `priority` 0085; `enrollmentPending` 0136 | Journey wrapper around an `AutomationV2`, workflow snapshots per published version, enrolments unique per `(journeyId, recordType, recordId)` |
| `MarketingAttributionTouch` | 0036 | TOUCH/CONVERSION touches by channel (FORM_SUBMISSION, WEBSITE_VISIT, JOURNEY_ENROLLMENT, MANUAL, COMMUNICATION_CLICK, OTHER) |
| `MarketingPreference` | 0036 | Per-record topic opt-in (not used by the send path) |
| `MarketingFatigueSettings` | 0085 | Per-tenant daily/weekly/monthly per-contact caps, per-channel caps, no-marketing date windows |
| `MarketingSnippet` | 0085 | Reusable text snippets expanded into campaign text |
| `MarketingCostEntry` | 0085 | Manual planned budget / actual spend / per-send rate, `numeric`, default currency `USD`, scoped to journey, campaign or channel (ROI inputs, not a ledger) |
| `CommunicationTemplate` | 0016/0018; version, locale, `approvalStatus`, `declaredTokens`, `tokenDefaults`, `lockedHeader/Footer`, `approvedBy/At` 0085 | Each version is its own row, unique `(tenantId, channel, name, locale, version)`; plain-text body; `metadata` |
| `MessagingSettings` | (decided 2026-10-03) | `requireTemplateApproval` per tenant |
| `LeadList` / `LeadListMember` | earlier | STATIC (members) or SMART (filter JSON) lead lists |
| `CustomReport` with `chartType='SAVED_VIEW'` | earlier | Smart views; their LEADS tab filters are the campaign "saved view" audience |
| `ImportJob`, `ImportTemplate` | 0041 | Worker-backed CSV import with staged validation, preview, cancel, approval for destructive imports, mapping templates |

**Server modules:**

| Path | What it does today |
|---|---|
| `src/lib/server/marketing-communications.ts` (811 lines) | Campaign CRUD (`upsertMarketingCampaignForTenant`, tenant-guarded upsert, reference checks, steps replaced as a set); content change on PENDING_APPROVAL/APPROVED/SCHEDULED resets to DRAFT (`campaignContentKey`); guarded transitions (`CAMPAIGN_ALLOWED_TRANSITIONS`, `updateMarketingCampaignStatusForTenant`); audience preview with NBA counts; test send (`MARKETING_CAMPAIGN_TEST`); launch (`launchMarketingCampaignForTenant`) queues the audience in 200-recipient batches for up to 20 s in the request, then the worker job `marketing.continueCampaignLaunches` (`processDueCampaignLaunches`) continues as the launching user under a 2-minute lease on `launchState`; one transaction per recipient; failing-streak stop after 5; `leadTokens` builds a small token set (name, email, company, source, status, score, phone tokens) |
| `src/lib/server/marketing-journeys.ts` (1,147 lines) | Journeys: create (its own `AutomationV2`, trigger MANUAL), status machine (DRAFT/APPROVED/SCHEDULED/ACTIVE/PAUSED/ARCHIVED; pause keeps the automation active so in-flight steps continue), publish/restore versions, batched audience enrolment (leads or opportunities) with collision priority, enrolment exits, attribution touches and eight attribution models (first, last, linear, U, W, time decay, campaign-source override, custom), preferences, sampled simulation (TEST mode), health, journey permissions (`permissions.modules.journeys`) |
| `src/lib/repositories/automations-postgres.ts` (2,689 lines) | The workflow engine: triggers, condition/branch/`split_test`, delay/wait/wait-until-activity, `send_email` node (EMAIL/WHATSAPP/SMS, raw text merged with a few tokens, per-node fallback, throttle and quiet hours), webhooks, queue lease (0154) |
| `src/lib/server/communications.ts` | `queueCommunicationForTenant` (suppression, consent, fatigue and exclusion windows at enqueue only, fallback), `renderTemplate`, snippets, templates and template approval (`setTemplateApprovalStatusForTenant`: self-approval refused when approval is required; status guard in the update), `assertTemplatesSendableForTenant`, B10 worker `processCommunicationOutbox`, `marketingUnsubscribe` (RFC 8058 headers and footer added at send time), delivery-time throttle and quiet hours (`getMarketingDeliveryControls`), delivery events with best-effort `COMMUNICATION_<EVENT>` automation triggers |
| `src/lib/server/approval-inbox.ts` | Unified inbox aggregator and dispatcher over each domain's own approve/reject (payouts, campaigns, templates, export requests, scoring versions, partner changes); `decideApprovalItem` requires a tenant admin; campaign approve → APPROVED, reject → CANCELLED |
| `src/lib/server/privileged-actions.ts` | Distinct-approver `PrivilegedActionRequest` for sensitive actions (not used for content approval, by design) |
| `src/lib/repositories/lead-lists-postgres.ts`, `leads-postgres.ts` (`leadAudienceForList`, `countLeadAudienceForTenant`, `listLeadAudiencePageForTenant`, `buildLeadWhere`), `src/components/views/smart-view-server-query.ts` (`toServerQuery`) | Audience resolution in lead-id keyset order with record scope; strict filter translation (an unsupported condition stops the send) |
| `src/lib/server/inbuilt-reports.ts` | `campaign_roi`, journey performance, attribution summary/explorer, `getSenderReputationReportForTenant` (pattern matches free-text event names), `getSplitTestPerformanceReportForTenant` (counts automation branch labels) |
| `src/lib/csv-safe.ts` | `neutralizeSpreadsheetFormula`, `csvQuotedCell` (tested in `tests/csv-safe.test.ts`) |
| `src/lib/server/crm.ts` | `ImportJob` preview/queue/approve/reject/cancel; conversion attribution touches |
| `src/lib/server/module-lifecycle.ts`, `tenant-suspension.ts`, `module-impact.ts` | MARKETING module pause/resume of SCHEDULED/RUNNING campaigns; suspension cut-offs (0160) |

**Routes:** `/api/marketing/campaigns` (+ `[id]`, `/status`, `/launch`, `/test-send`), `/api/marketing/audience/preview`, `/api/marketing/journeys/**` (enrol, enrolments, publish, simulate, status, versions, restore, health), `/api/marketing/cost-entries/**` (+ `roi`), `/api/marketing/fatigue-settings`, `/api/communications/templates` (+ `versions`, `[id]/approval`), `/api/communications/snippets`, `/api/communications/suppressions`, `/api/approvals` and `/api/approvals/decide`, `/api/lead-lists`, `/api/saved-views`, `/api/reports/inbuilt/{campaign-roi, journey-performance, marketing-attribution-summary, attribution-explorer, sender-reputation, split-test-performance}`, `/api/public/unsubscribe/[outboxId]`. **Every campaign route uses `requireTenantAdmin`.**

**UI:** `src/app/dashboard/marketing/page.tsx` (867 lines: campaign list/detail split view, status buttons, launch, test send, suppressions, costs panel, journeys tab), `src/components/marketing/campaign-composer.tsx` (446 lines: plain `Textarea` message, audience picker, template/provider/sender selects, throttle and quiet hours), `campaign-composer-page.tsx`, `campaign-shared.ts`, `journeys-panel.tsx` (695 lines; links to the automation builder at `/dashboard/automations-v2/[id]`, a reactflow canvas). Template editor: plain text fields in `src/app/dashboard/settings/integrations/section-messaging.tsx` with `template-approval-card.tsx`. Approvals: `src/app/dashboard/approvals/page.tsx`. Lists: `src/app/dashboard/lists/**`. Settings: `src/app/dashboard/settings/messaging/{frequency-limits, snippets, email-domains, ai-assistant}`. Imports: `src/components/data/import-dialog.tsx`, `section-imports.tsx`. Roles matrix: `src/components/roles/permission-matrix.tsx` (has a "Marketing Journeys" row, no campaign row).

**Tests and smokes:** `tests/marketing-campaign-transitions.test.ts`, `marketing-campaign-launch-transaction.test.ts`, `marketing-communications-module-gate.test.ts`, `marketing-audience-nba-preview.test.ts`, `marketing-lead-tokens.test.ts`, `marketing-journeys.test.ts`, `journey-launch-routes.test.ts`, `approval-inbox.test.ts`, `communications-unsubscribe.test.ts`, `communication-producers.test.ts`, `automations-postgres.test.ts`; `scripts/campaign-launch-atomic-smoke.ts`, `campaign-drafts-smoke.ts`, `audience-batches-smoke.ts`, `template-approval-smoke.ts`, `snippet-expansion-smoke.ts`, `journey-exit-smoke.ts`.

**The send path today (every channel, every tenant):** campaign launch or journey `send_email` → `queueCommunicationForTenant` → `CommunicationOutbox` row (`dispatcher='LEGACY'`) → B10 worker `processCommunicationOutbox` → the tenant's SMTP or generic HTTP provider. Email goes out as **text/plain only** (`renderTemplate(..., "none")`). Unsubscribe headers and footer are added at send time only for `MARKETING_CAMPAIGN`/`AUTOMATION` sources with a linked lead or opportunity. Throttle and quiet hours are checked at dispatch by B10. Nothing goes through SES or the communications service yet.

**Dependencies relevant to P3 already installed:** `@aws-sdk/client-sesv2`, `client-sqs`, `client-sts` 3.1179.0, `@dnd-kit/core`/`sortable`/`utilities`, `reactflow`, `exceljs`, `date-fns`, `zod`, `recharts`. **Not installed:** any HTML sanitizer, rich-text editor, email builder, MJML, CSV parser library, recurrence library.

### 2.3 Findings from the inventory

| ID | Finding | Consequence for P3 |
|---|---|---|
| P3-F1 | **SCHEDULED campaigns never start by themselves.** `processDueCampaignLaunches` only continues RUNNING launches; nothing reads `scheduledAt` | WP-3E builds the scheduler; legacy SCHEDULED rows are handled by the migration in §6.1 |
| P3-F2 | **Campaign approval has no separation of duties.** Any tenant admin can move a campaign DRAFT → PENDING_APPROVAL → APPROVED through `/api/marketing/campaigns/[id]/status`, including its author (templates refuse self-approval; campaigns don't). No version hash; reject maps to CANCELLED | WP-3H: approval requests bound to a version hash, self-approval refused when a policy applies, REJECTED state |
| P3-F3 | **Email is plain text only.** Campaign and template bodies are text; no HTML, sanitizer, rich text or builder exists | WP-3B and WP-3C build the HTML pipeline from scratch |
| P3-F4 | **MANUAL recipients get no unsubscribe.** `entityType='MANUAL'` makes `marketingUnsubscribe` return null: no List-Unsubscribe header, no footer, no consent possible | MANUAL addresses become external recipients (off by default, consent evidence required); no MARKETING send without an unsubscribe route |
| P3-F5 | **Audience filters check record scope but not field permissions**, and tokens come from the raw lead row (`leadTokens`), not the masked reader. Impact is limited today because only tenant admins can use campaigns | WP-3D validates filter fields; WP-3B renders through masked readers before campaigns open to non-admin roles |
| P3-F6 | Campaign audiences are leads only; journeys also support opportunities | WP-3D adds opportunity audiences using `listOpportunityAudienceIdsForTenant` |
| P3-F7 | Dedupe is per (campaign, record, step), not per address: two leads with one email both receive the message | Address-level dedupe per run and channel (spec §14; audit F14) |
| P3-F8 | `campaignStats` joins raw delivery events per outbox and counts every event under pattern names; opens are not distinct; rates are not cohort-based (audit F17) | Replaced by rollups (WP-3L) |
| P3-F9 | `utmDefaults` is stored in the outbox payload but never applied to links | Applied by the link policy (WP-3C) |
| P3-F10 | Fatigue caps and no-marketing dates are checked only at enqueue and keyed by entity; purpose comes from `sourceType` (audit F15) | Moved into the shared policy path (P2 E15) and keyed by recipient (WP-3F) |
| P3-F11 | A launch whose user was deactivated is skipped silently forever (`if (!launcher …) continue`), leaving the campaign RUNNING with no alert | Engine runs record an execution owner; an inactive owner holds the run with a visible reason and a notification |
| P3-F12 | Automation `split_test` uses `Math.random()` per run (not stable). `COMMUNICATION_CLICK` attribution is declared but never written. Engagement triggers are best-effort (audit F07) | WP-3N and WP-3L |
| P3-F13 | DRIP campaigns duplicate the journey engine (steps with delays) | Spec D21: no second journey builder; P3-Q2 |
| P3-F14 | Campaign throttle counts the campaign's own rows in the last minute inside B10; it knows nothing about the shared SES account | Engine pacing uses the P1 limiter and per-tenant buckets (WP-3F) |
| P3-F15 | `MarketingCostEntry` is `numeric` with default `USD` | Kept only as manual ROI inputs; money in reports comes from the P2 ledger (minor units, explicit currency) |

### 2.4 What P3 reuses, replaces and migrates

| Existing piece | Treatment | How |
|---|---|---|
| `MarketingCampaign`, `MarketingCampaignRecipient` | **Reuse and extend** (P3-E1) | New columns, versions, runs and variants beside them (§7). Legacy rows keep working |
| `MarketingCampaignStep`, `campaignType='DRIP'` | **Freeze for email** (P3-Q2) | No new email DRIP campaigns on the engine; multi-step sequences are journeys. WhatsApp/SMS DRIP untouched |
| Campaign transition guard, content-key reset, tenant-guarded upsert, per-recipient transaction, keyset batches, failing-streak stop | **Reuse** | Widened state table; content key grows into the version hash; batching pattern reused by the expander |
| `launchMarketingCampaignForTenant`, `processDueCampaignLaunches`, `campaignStats` | **Replace for email on SES** | Engine runs and rollups. Kept for WhatsApp/SMS and for legacy-path tenants until they move (P2 Q14) |
| `/api/marketing/campaigns/**` | **Keep for legacy channels**; email on the engine uses `/api/communications/campaigns/**` (spec §6) | The old routes refuse engine campaigns with a stable error, so there is one path per campaign |
| Marketing page and composer | **Reuse components, rebuild the email flows** | WP-3O |
| Journeys, automation engine, journey versions | **Reuse unchanged as the journey engine** | WP-3N adds template versions, purpose, durable triggers, stable split test |
| `CommunicationTemplate` versions, approval, declared tokens, locked header/footer, snippets | **Reuse and extend** | Editor type, design JSON, HTML/text parts, purpose, folders, immutability trigger; system catalogue (§6.6) |
| Approval inbox and `/api/approvals/decide` | **Reuse** as the only approval surface | New policy evaluation and version binding feed it (§6.9); not `PrivilegedActionRequest` |
| Lead lists, saved views, `toServerQuery`, `buildLeadWhere` | **Reuse** as audience sources | Filter AST frozen into the campaign version; field-permission check added |
| `ImportJob` | **Reuse** | New module type for recipient imports (§6.13) |
| `csv-safe.ts` | **Reuse** | All downloadable reports |
| `MarketingFatigueSettings`, quiet hours | **Reuse** | Read by the shared policy path and the expander |
| `MarketingAttributionTouch`, attribution models | **Reuse** | Click touches written with message/campaign context; campaign report uses a versioned last-click model |
| `MarketingPreference` | **Migrate** into P2 WP-H consent purposes (P2 owns it) | P3 reads only the P2 model |
| `getSenderReputationReportForTenant`, `getSplitTestPerformanceReportForTenant` | **Replace** the reputation report; keep split-test report for automations with a caveat | WP-3K, WP-3L |
| `MarketingCostEntry` | **Keep** as manual ROI inputs | Labelled "manual" in reports |
| MANUAL audience type | **Migrate** to external recipient lists | §6.13 |

## 3. Entry criteria

Status is **honest as of 13 December 2026: none of these hold yet.**

| ID | Criterion | Why P3 needs it | Status now |
|---|---|---|---|
| E1 | **P2 exit** per spec §20 and P2_PLAN §4 (spec order, P0-28) | Every campaign message is a P2 send intent with consent, credits, snapshot and timeline | Open. Only the P2 domain slice is built locally |
| E2 | P1 and P0 exit (inherited) | Lifecycle, limiter, events, platform audit, restricted login | Open |
| E3 | Owner answers each P3 decision in §12 before the WP it blocks | Several WPs can't be built correctly without them | Not asked |
| E4 | Owner approves each AWS change in §12.1 before the WP that needs it touches AWS | No AWS change without approval | Not asked |
| E5 | Owner installs each new dependency (P3-E7, P3-E8) through the safe install | WP-3B/3C need a sanitizer and possibly a rich-text editor | Not requested |
| E6 | Group 5 scanner decision before image **uploads** (P3-Q6) | Spec §17 scanning and quarantine | Open; external image URLs or no images until then |
| E7 | Campaign forecast and burst volumes (P3-I1, audit G09) before the load test and quota planning | T28 and quota headroom | Not supplied |

**Parallel-safe local work (needs P3-Q1):** pieces that don't send can start locally before E1, the way P1 started locally and the P2 domain slice was pulled forward: the template model and builder renderer (WP-3B, WP-3C), the schedule calculator and run table (WP-3E), approval policy evaluation and version hashing (WP-3H core), bucket and metric math (WP-3I core), rollup schema and event-to-rollup functions on the P1 projection (WP-3L core). Nothing in that set writes a send intent, so nothing can send.

## 4. Exit evidence

P3 is done only when each item below is recorded with date, commit/image, migration IDs and redacted identifiers (TRACEABILITY §5 record). Spec exit: "campaign load, provider policies, cross-account role and billing tests"; audit exit: "campaign load/approval/recurrence/address-dedupe tests and actual BYO test account pass; metrics reconcile independently; unsupported data is N/A; external-recipient policy and HTML/preview/file security tests pass". **The cross-account role and BYO test-account items are deferred with BYO SES (owner, P2 Q12) and are recorded as "deferred, not passed".**

1. **Campaign load and fairness (T28).** Two tenants run large campaigns at the same time (sizes from P3-I1) while a third generates CRM traffic and auth mail. Measured against the P0 busy-hours baseline: CRM p95 latency within the agreed tolerance (spec proposal ≤ 10 % regression), auth queue wait within the accepted P1 targets, no unbounded memory, DB connections or queued intents, each tenant served in proportion to its configured weight, no tenant above its cap. Local run against the SES stand-in **and** a production dark-deploy run to the SES simulator sized inside the quota, only with the owner's approval for that run.
2. **Campaign lifecycle (T14).** Pause and cancel stop only pending sends and release their reservations; a material change invalidates approval; recurring occurrences never run twice (concurrent schedulers, restarts); missed-run policy respected; DST transitions handled in the documented way.
3. **Audience correctness (T15).** CSV duplicates, invalid and ambiguous rows, field-permission refusals, address-level dedupe per run, external → lead linking without wrong history; report counts reconcile with the run's recipient rows.
4. **Provider policies.** Every marketing message has a working RFC 8058 one-click unsubscribe and a visible unsubscribe link covered by the DKIM signature (checked on a received message); consent and suppression rechecked at claim; hard bounce and complaint suppression applied; reputation thresholds trigger the documented actions on fixture data; an SES account pause or enforcement change holds all business sending while platform auth keeps its reserve; a paused tenant can't send through another sender or path (T26); account 24-hour headroom keeps the auth reserve.
5. **Billing (T13 non-BYO).** Concurrent campaigns from two tenants draining credits: no overdraft, budget cap stops reservation, pause and cancel release, capture once per accepted recipient, unknown acceptance holds, included → prepaid → capped postpaid order respected.
6. **Approvals.** Policy matrix (category, role/team, template, recipient count, budget), self-approval refusal, multi-level when configured, invalidation on change, dynamic cap recheck at run time, audit trail.
7. **Analytics (T23).** Rollups reconcile independently with events and the ledger after replay and backfill; unique vs total counts correct with duplicate and repeated events; unsupported metrics shown as N/A; freshness and denominators visible; attribution labelled as non-causal; reports respect tenant and record permissions; exports formula-safe.
8. **Security.** XSS corpus against block, rich-text and custom-HTML paths and merge fields; sandboxed preview loads no script or tracker; link policy (no tracking on auth/transactional, no-track on unsubscribe/preference links); malicious CSV corpus; image validation; two-tenant isolation of every new table and route (T01).
9. **External recipients.** Feature off by default; sending to externals and automatic lead creation refused until enabled; consent evidence required for MARKETING; purchased-list attestation recorded.
10. Records updated: this folder's HANDOFF/LEDGER, the P0 TRACEABILITY rows in §9 and the spec §21 evidence record. Never claim more than was run.

## 5. Work packages, in order

Estimates are developer-days and are **estimates only**.

| WP | Work | Blocks on | Estimate |
|---|---|---|---|
| WP-3A | Campaign foundation: migration M3-1, engine flag per campaign, widened state machine with one guarded transition function, campaign versions and hashes, runs, recipient-table extension, feature keys and actions (default off), role permissions, `/api/communications/campaigns` routes, legacy-route refusal, legacy migration job (§6.1) | P2 WP-A; P3-Q2, P3-Q3 | 5 |
| WP-3B | Template catalogue: editor types, design JSON, HTML/text parts, purpose, folders, immutability trigger, system catalogue, variable schema on stable field IDs with masked rendering, required variables and defaults, preview and test send | P2 WP-K for sending (model can start locally); P3-Q5 | 5 |
| WP-3C | HTML pipeline and drag-and-drop builder: block schema, server renderer to email-safe HTML plus plain text, block canvas on `@dnd-kit`, rich text, custom-HTML mode with server sanitizer, link policy (schemes, no-track, UTM), images, accessibility and size checks, sandboxed preview | WP-3B; P3-Q5, P3-Q6, P3-Q7; owner install of new dependencies | 7 |
| WP-3D | Audiences: sources (lead lists, saved views, filter AST, opportunities, external lists), field-permission validation, frozen audience definition, snapshot vs dynamic, chunked keyset expansion with leases, per-run address dedupe, eligibility reasons, approved-cap recheck | WP-3A; P2 WP-H; P3-Q9 | 5 |
| WP-3E | Scheduling: schedule time zone, recurrence rules, DST rules, occurrence materialisation job with unique occurrence keys, missed-run policy, quiet hours, calendar data | WP-3A; P3-Q8 | 3.5 |
| WP-3F | Execution: chunk dispatch through the P2 send intent with per-chunk credit reservation, budget and recipient caps, backpressure on queued intents, account 24-hour headroom, per-tenant weights and caps in claim discovery and the limiter, pause/cancel/resume, stalled-run alerts, run completion states, frequency caps in the policy path | WP-3A, WP-3D; P2 WP-I, WP-J; P1 WP-6; P3-Q13, P3-Q14 | 6 |
| WP-3G | Dry run and cost estimate: eligibility breakdown, per-variant allocation, credit and amount estimate from the current price version, balance check, personalised sample previews, pre-send checks | WP-3D; P2 WP-I price versions | 2 |
| WP-3H | Approvals: policy table and evaluation, approval requests bound to the version hash, approval inbox integration, self-approval refusal, optional levels, invalidation, run-time recheck, audit, notifications | WP-3A; P3-Q3, P3-Q4 | 4 |
| WP-3I | A/B tests and resends: variants, stable buckets, predeclared metric and window, test-then-remainder phase, results with caveats; resend runs with eligibility, frequency and caveat | WP-3F, WP-3L core; P3-Q7, P3-Q10, P3-Q11 | 4 |
| WP-3J | Email routing rules: ordered versioned rules reusing the CRM condition matcher, chosen rule and reason on each message, no-rule block, channel hooks | P2 WP-G | 2.5 |
| WP-3K | Reputation and sending safety: rolling rates per tenant/domain/sender, thresholds and actions, tenant sending state, warm-up and daily caps, SES account enforcement status, Super Admin view and remediation, no-bypass tests, notifications | P1 WP-9; P2 WP-A; P3-Q12, P3-Q13 | 4.5 |
| WP-3L | Analytics and attribution: hourly/daily rollups (incremental, idempotent, backfill, reconciliation), message dimension snapshot, link catalogue, datasets in the reporting registry, campaign/run/variant/link/financial reports, freshness and N/A, click touches and versioned last-click model, exports | P1 WP-9; P2 WP-L, WP-M; P3-Q15 | 6 |
| WP-3M | External recipients and CSV/API import: registry extension, recipient lists, `ImportJob` module, staging and validation, matching and ambiguity, consent evidence and attestation, safe report, history linking, optional lead creation (off), API batch add | P2 WP-H; P3-Q16 | 5 |
| WP-3N | Workflow integration: journey send step picks an approved template version and purpose, durable engagement triggers with campaign/link context, deterministic `split_test`, scanner caveat on engagement triggers | P2 WP-J; WP-3B | 3 |
| WP-3O | UI and navigation: Communications navigation, campaign list/detail/composer, audience and validation views, calendar, run monitor, approval and A/B views, settings (tracking, approvals, sending limits, frequency), Super Admin reputation and quota views, accessibility | All feature WPs; P3-Q17 | 6 |
| WP-3P | Release, load and exit evidence: local and dark-deploy load tests, provider-policy and billing tests, security corpora, accessibility, traceability | All | 5 + release windows |

**Total: about 73.5 developer-days (estimate),** after removing BYO SES (it would have been about 8 more). The audit's planning range for P3 was 3–5 weeks (about 15–25 days), set before the code was inspected. The same overrun happened in P1 (39 days against 15–25) and P2 (58.5 against 20–30). Treat the audit range as superseded. The largest items are the builder (WP-3C), execution (WP-3F), analytics (WP-3L) and UI (WP-3O).

**Ordering logic:** WP-3A first. WP-3B, WP-3C, WP-3E and the cores of WP-3H/3I/3L can run in parallel (and locally before P2 exit if P3-Q1 = yes). WP-3D and WP-3F need P2 WP-H, WP-I and WP-J. No campaign message is written as a send intent before WP-3F, WP-3H and WP-3K exist and the tenant is on SES (P2 WP-N). WP-3P is last.

**Combined view (all estimates):** P1 ≈ 39, P2 ≈ 58.5, P3 ≈ 73.5 developer-days. Review, owner decisions, AWS approvals and release windows add calendar time on top.

## 6. Outlines for every P3 requirement

Each outline names its WP, the reused code and the main tests. Section files follow when the WP is next.

### 6.1 Campaign state machine, versions and legacy migration (WP-3A)

**Engine flag.** `MarketingCampaign.engine` = `LEGACY` (default; today's behaviour) or `COMM_V1`. A campaign is `COMM_V1` only if its channel is EMAIL and its tenant's `emailDispatcher` is `COMM_SERVICE` (P2 WP-N). WhatsApp and SMS campaigns stay `LEGACY` and keep using the existing code unchanged.

**Campaign states (spec §14).** DRAFT → VALIDATING → PENDING_APPROVAL (if a policy applies) → APPROVED → SCHEDULED → RUNNING → COMPLETED / PARTIAL / FAILED, with explicit PAUSED, CANCELLED and REJECTED.

| From | Allowed to | Trigger |
|---|---|---|
| DRAFT | VALIDATING, CANCELLED | Submit; delete |
| VALIDATING | DRAFT (errors listed), PENDING_APPROVAL, APPROVED (no policy applies; recorded with the policy version that said so) | Validation job |
| PENDING_APPROVAL | APPROVED, REJECTED, DRAFT (author withdraws) | Approval decision |
| REJECTED | DRAFT | Edit (creates a new version) |
| APPROVED | SCHEDULED, RUNNING (send now), DRAFT (material edit), CANCELLED | Schedule / launch / edit |
| SCHEDULED | RUNNING (occurrence starts), PAUSED, CANCELLED, DRAFT (material edit before any run started) | Scheduler / user |
| RUNNING | SCHEDULED (recurring: more occurrences remain), COMPLETED, PARTIAL, FAILED, PAUSED, CANCELLED | Run outcome / user |
| PAUSED | RUNNING or SCHEDULED (resume after revalidation), CANCELLED | User |
| COMPLETED, PARTIAL, FAILED, CANCELLED | none | Terminal |

**Run states** (per occurrence): PENDING → EXPANDING → DISPATCHING → COMPLETED / PARTIAL / FAILED, plus PAUSED, CANCELLED, HELD (needs re-approval or an owner) and SKIPPED (missed or held too long). **PARTIAL** means some eligible recipients were not dispatched for a system, budget, cap or provider reason (each counted with its reason). Recipients excluded as ineligible don't make a run partial. **FAILED** means the run stopped without any acceptance because of a campaign-level fault (sender unverified, template invalid, failing streak).

**One transition function** with the table above, a row lock, an expected `lockVersion`, an actor and a reason, writing `createAuditLog`. Concurrent transitions: the second gets `CAMPAIGN_VERSION_CONFLICT`.

**Versions.** Each submit freezes an immutable `MarketingCampaignVersion`: category, template version IDs per variant, subjects, sender or routing-rule reference, audience definition (source, reference, frozen filter AST copy, snapshot ID if any), snapshot/dynamic policy, schedule and recurrence with time zone, missed-run policy, caps, budget, tracking mode, A/B and resend settings, UTM defaults. `contentHash` = SHA-256 of its canonical JSON (the existing `campaignContentKey` canonicaliser, extended). Name, description, folder and labels are not material. A trigger refuses UPDATE and DELETE on versions.

**Execution owner.** Each run records the user whose record scope it uses (default: the launcher). Each chunk rechecks that the user is active and still has the campaign action. If not, the run goes HELD with `OWNER_INACTIVE` and notifies the campaign's admins (fixes P3-F11).

**Legacy migration (P3-Q2).** When a tenant's email moves to SES: EMAIL campaigns in DRAFT become `COMM_V1` drafts, with their text body as a TEXT template. Legacy EMAIL campaigns in PENDING_APPROVAL, APPROVED or SCHEDULED go back to DRAFT with a visible notice ("approval must be given again under the new engine"), because legacy approvals have no version hash. RUNNING legacy email campaigns finish on the legacy path inside the 14-day rollback window or are paused by the admin. Email DRIP drafts stay readable and can't launch on the engine; the UI offers "recreate as a journey". Completed history stays as-is, with stats marked "legacy, not comparable". Nothing is deleted.

**Tests:** transition matrix (allowed and refused), concurrent transitions, hash stability and sensitivity (material vs non-material fields), legacy routes refuse engine campaigns, migration dry run on generated demo data, T14 parts.

### 6.2 Scheduling, time zones and DST (WP-3E)

- `scheduleTimezone` is an IANA name, defaulting to the tenant's time zone (`getTenantTimeZone`). Stored instants are UTC. The UI shows the schedule in the schedule's zone and the viewer's zone.
- **Recurrence** (P3-E6): DAILY, WEEKLY (chosen weekdays), MONTHLY (day of month, with "last day" allowed), each with interval, local time, start and optional until-date or count. A small calculator built on the existing Intl helpers (`zonedParts` / `zonedPartsToUtc` in `automations-postgres.ts`, extracted to a shared module). No new dependency.
- **DST rules:** schedules are wall-clock times in their zone. A local time that doesn't exist (spring forward) moves to the first valid minute after it. A local time that happens twice (fall back) runs once, at the first instance. A monthly day that doesn't exist (31 in a short month) runs on the last day. Each rule has a fixed test with a real zone (for example `America/New_York` and `Europe/London`; `Asia/Kolkata` has no DST).
- **Occurrence materialisation:** a CRM worker job every minute selects campaigns with `nextOccurrenceAt <= now()` (partial index), inserts a `MarketingCampaignRun` with `occurrenceKey` = the scheduled UTC instant, unique per campaign, and advances `nextOccurrenceAt` in the same transaction. Two schedulers or a restart can't create two runs for one occurrence.
- Quiet hours (existing `quietHours`, tenant zone) keep applying: the expander releases no chunks inside quiet hours, and the policy path refuses claims there.

### 6.3 Missed-run policy (WP-3E; P3-Q8)

Default (spec: "do not send stale campaigns"): an occurrence may start up to a grace period after its time (proposed 30 minutes). Later than that, the run is recorded as SKIPPED with `MISSED`, and the campaign's admins get a notification. A campaign may opt into "send late up to N hours" (bounded, proposed maximum 24). After an outage, at most the latest missed occurrence per campaign is considered, never a burst of old ones. Recurring campaigns continue with the next future occurrence.

### 6.4 Audience: sources, snapshot vs dynamic, permissions (WP-3D; P3-Q9)

- **Sources:** smart and static lead lists (`leadAudienceForList`), saved views' LEADS tab (`toServerQuery`, strict), a filter built in the campaign with the existing filter AST, opportunity audiences (`listOpportunityAudienceIdsForTenant`, recipient from the linked lead's email through the masked reader), external recipient lists (§6.13). No new contacts module and no new segment module (spec §14). The UI's "Audience segments" page lists lead lists and saved views usable as audiences, plus external lists when enabled.
- **Field permissions:** every filter field in the audience must be readable by the campaign author, and the version records the check. At run time the expander runs with the execution owner's record scope. Fields the owner can't read are refused, not ignored.
- **Snapshot:** during VALIDATING the audience is expanded into run-independent snapshot rows, and their hash goes into the version, so the approver approves a fixed list. At execution, newly suppressed, opted-out, ineligible or no-longer-visible recipients are excluded with a reason.
- **Dynamic:** filters are evaluated when each run starts. The count is checked against the approved `maxRecipients`. Above it, the run goes HELD (`AUDIENCE_CAP_EXCEEDED`) for re-approval and is never silently truncated. Recurring campaigns are always dynamic (spec: "recurring re-evaluates filters and consent each run").
- **Normalisation and dedupe:** addresses use the P2 conservative normalisation (domain lowercased, local part kept; audit F20). Dedupe per run, channel and normalised address. When two records share an address, the record with the most recent activity is linked, and the others are excluded with `DUPLICATE_ADDRESS`.

### 6.5 Chunked expansion, backpressure and tenant fairness (WP-3D, WP-3F)

- **Expansion** is a CRM worker job (P3-E3). It holds a lease with a generation fence on the run, reads the audience in keyset order (default chunk 500, configurable), writes recipient rows with eligibility and exclusion reason, and stores its cursor on the run. Memory stays bounded by the chunk. Restarts continue from the cursor.
- **Dispatch** happens per chunk (default 200) in one transaction: the shared P2 policy function per recipient, one **bulk credit reservation** for the eligible count (budget checked), intents written with `dispatcher='COMM_SERVICE'`, category MARKETING, workload `campaign`, run and variant IDs, and an idempotency key `run:<runId>:recipient:<rowId>:g<generation>`. Rendering and the snapshot happen at claim (P2 WP-K), so chunk writes stay small.
- **Backpressure:** the dispatcher creates no new intents while the tenant's queued campaign intents exceed a cap (proposed: 10 minutes of the tenant's current allowed rate, minimum 500, maximum 5,000), or while the account's rolling 24-hour use leaves less than the auth reserve plus a transactional headroom (proposed 15 % of quota). It yields and retries later. No unbounded job creation.
- **Tenant fairness:** claim discovery already ranks candidates round-robin per tenant (`comm-claims.ts`). P3 adds per-tenant weights for the campaign workload and a per-tenant campaign token bucket in the comm Redis (beside the P1 account buckets), so one tenant can't take the whole shared rate. Campaign traffic yields to interactive and transactional traffic: while those have pending work, campaigns get at most a configured share of the shared bucket (proposed 60 %). The auth reserve is untouched. Values are settings, tuned by the load test.
- **Stalled-run alert:** a run with no progress for a configured time (proposed 15 minutes while DISPATCHING) notifies the campaign admins and appears on the Super Admin view.

### 6.6 Templates and catalogue (WP-3B)

- `CommunicationTemplate` gains `editorType` (TEXT, RICH_TEXT, HTML, BLOCKS), `designJson` (block or rich-text document with `schemaVersion`), rendered `htmlBody` and `textBody`, `purpose` (spec categories), `folderId`, `sanitizerVersion` and `contentHash`. Versions stay one row each (existing). A trigger refuses changes to content columns of an APPROVED (published) version. Editing always creates a new DRAFT version (existing behaviour, now enforced in the database).
- **System catalogue:** Super Admin templates live in platform-scope tables (`CommunicationTemplate."tenantId"` is NOT NULL). Tenants clone them into their own catalogue. A system template is never sent directly with a tenant's data.
- **Variables:** the picker lists real CRM fields by stable field ID (standard and custom fields of lead and opportunity, owner fields, tenant fields, external-recipient attributes). Rendering goes through the masked record readers: a field the execution owner can't read renders the template's declared default or fails closed (`TEMPLATE_VARIABLE_UNAVAILABLE`). Escaping depends on context: HTML text, attribute, URL query value (tokens are never allowed in a URL's scheme or host) and header. Auth and system variables (reset or invite links) are not offered and are refused in business templates.
- **Required variables and defaults:** existing `declaredTokens` and `tokenDefaults`, plus a `required` flag. Validation lists recipients who would fail.
- **Preview and test send:** sandboxed preview (P2 E14) with a sample record only if the user may view it; test sends go only to the user's own verified address or an admin-approved test list, go through every sending control and are billable (P2 Q9).

### 6.7 Drag-and-drop builder and HTML security (WP-3C; P3-Q5, P3-Q6, P3-Q7)

**Approach (recommended in P3-Q5): a block model owned by the CRM,** not a pinned third-party page builder.
- The client edits a JSON document of typed blocks: section, columns (1–3), heading, text (rich-text JSON), image, button, divider, spacer, social links (fixed icon set), and a locked footer. Canvas and reordering use `@dnd-kit` (already installed). Global styles come from a closed set (width 600 px, web-safe fonts, validated colours).
- The **server** validates the document with a strict Zod schema (allowlisted block and mark types, length limits, colour regex, URL parsing) and renders it to table-based, inline-styled HTML and a plain-text part. The client never submits HTML for a block template, so there is no HTML for an attacker to inject. Every text and attribute is escaped by the renderer.
- **Rich text** (P3-E8): an editor that stores a structured document (for example ProseMirror JSON through a pinned `@tiptap/*` set limited to paragraph, heading, bold, italic, underline, lists, link and variable chips). The server renders it and never trusts editor HTML. If the owner prefers no new editor dependency, a limited Markdown-style text block is the fallback.
- **Custom HTML mode** (permission `communication.template.html`, admins by default): pasted HTML is sanitized on the server at save and again at render by a pinned sanitizer (P3-E7). Removed: `script`, `iframe`, `object`, `embed`, `form` and inputs, `meta` refresh, `base`, `link`, event-handler attributes, `javascript:`/`data:`/`vbscript:` URLs (except `data:` images below a small size), CSS `expression()`, `url()` outside https, `@import` and `position: fixed`. The sanitizer version is stored with each version.
- **Footer:** MARKETING templates must contain the locked footer block (unsubscribe link, preference link, tenant postal address if configured, P3-I8). It can't be removed. Validation fails without it.
- **Accessibility and deliverability checks:** alt text required on images, heading order, contrast warning, `lang` attribute, `role="presentation"` on layout tables, a plain-text part always present, a size warning near Gmail's clipping point (about 102 KB; verify).
- **Preview:** desktop and mobile widths in a `sandbox` iframe without `allow-scripts`, with CSP `default-src 'none'; img-src <asset host>; style-src 'unsafe-inline'`. External images show placeholders unless the user chooses to load them through no tracking path. Links are inert.

**Link rules** (consistent with the no-tracking-on-auth rule):

| Category | Configuration set | Tracking | Link rewriting |
|---|---|---|---|
| AUTHENTICATION, SYSTEM | platform sets (P1) | Never | Never |
| TRANSACTIONAL, BUSINESS_COMMUNICATION | tenant `-tx` | Never | Never; no UTM |
| MARKETING | tenant `-mkt` | Open/click only when the tenant's tracking setting is on (P2 E3; P3-Q7) | SES rewrites links for click tracking except anchors carrying `ses:no-track`, which the renderer adds to unsubscribe, preference, `mailto:`, `tel:` and author-marked links. UTM defaults appended only to http(s) links the author leaves enabled, never to unsubscribe or preference links |

Allowed URL schemes: `https`, `http` (warning), `mailto`, `tel`. Snapshots store the HTML before SES adds its pixel and rewrites, so the history modal never fires tracking (P2 WP-K).

> **Amendment (14 December 2026, WP-3L): tracking uses the CRM's own endpoints, not SES open/click tracking.** Marketing links the policy marks TRACKED are rewritten at send, by WP-3C's delivery pipeline (`src/lib/communication-html/click-tracking.ts`), to `GET /t/c/<token>` (an AES-GCM token binding tenant, message, link and destination; nothing readable), which redirects only to a URL whose scheme, host, port and path equal the append-only link catalogue's entry. The open pixel is `GET /t/o/<token>`. Reasons: no AWS change (the `-mkt` sets keep SES tracking off, so P3-AWS2 is not needed), no shared SES tracking domain, tokens bound to the workspace and message, a link catalogue and bot heuristics under the CRM's control. Rewritten anchors carry `ses:no-track`, so SES can never wrap them even if a set's tracking were turned on. The rows above still hold for what is never tracked. Snapshots now store the HTML with the redirect links (the history modal strips every URL, so it never fires tracking). Switch: `COMM_CLICK_TRACKING` (off by default). Details: [WP-3L report](reports/WP-3L-REPORT.md).

**Images (P3-Q6, recommended):** uploads are stored privately through the CRM storage abstraction and served by a CRM public asset route under an unguessable content-hash path with immutable cache headers, `X-Content-Type-Options: nosniff` and fixed image content types (PNG, JPEG, GIF, WebP; no SVG), after magic-byte, size (proposed 1 MB) and dimension checks **and** the Group 5 scanner. Until the scanner exists, only author-supplied https image URLs are allowed. They are not fetched by the server (no SSRF).

**Tests:** XSS corpus (OWASP-style payloads in every text field, URL, colour, rich-text mark and custom HTML; merge-field values containing markup), snapshot test of the rendered HTML per block, plain-text output, link-policy matrix, footer enforcement, preview CSP, render determinism (same version → same bytes).

### 6.8 Budget, recipient caps, dry run and cost estimate (WP-3F, WP-3G)

- **Caps:** `maxRecipients` (approved) and `budgetCredits` per campaign version. The per-chunk reservation refuses once the budget is reached. The run becomes PARTIAL with `BUDGET_EXHAUSTED`, and remaining recipient rows keep status READY so an approved budget increase (a new version) can resume them.
- **Dry run (no state change):** total audience, exclusions by reason (no address, invalid, duplicate, suppressed, no recorded consent, opted out, frequency cap, no-marketing date, field not permitted, outside record scope), per-variant allocation, estimated credits (1 per eligible recipient, P2 Q9) and amount from the current price version (labelled "estimate"; currency shown), the balance after it by bucket order (P2 Q10), and up to five personalised sample previews the user may view. Pre-send checks: sender verified and authorized, domain verified, template approved where required, footer present, links valid, size, plain-text part. Large audiences run the dry run as a background job with progress, using the same code as VALIDATING.
- Cost estimates never treat an unknown price as free (spec §14).

### 6.9 Approvals reusing the existing approval inbox (WP-3H; P3-Q3, P3-Q4)

- `CommunicationApprovalPolicy` rows (tenant, version, enabled, ordered): conditions on category, submitter role or team, template IDs, recipient count ≥ N, budget ≥ N credits, recurring yes/no; levels, each with an approver rule (tenant admin, role, team or named users) and "author may not approve".
- On submit, VALIDATING evaluates the policies. If one applies, it creates `CommunicationApprovalRequest` rows bound to `(campaignVersionId, contentHash, policyId, policyVersion, level)`. If none applies, the campaign goes straight to APPROVED with a recorded "no policy applied" entry.
- **Surface:** `approval-inbox.ts` gets a new list source for these requests (replacing the status-only campaign item for engine campaigns), and `decideApprovalItem` dispatches to the new decision function. The same `/api/approvals/decide` route and `src/app/dashboard/approvals/page.tsx` are used. The decision checks the approver rule, refuses self-approval, requires a reason on rejection, uses a status guard in the update (two reviewers can't both win) and writes the audit log.
- A material change creates a new version and cancels its pending requests. An approval is valid only for its hash. Approval never bypasses consent, suppression, entitlements, reputation state or sender verification. Template approval stays as it is (existing `MessagingSettings.requireTemplateApproval`) and is rechecked at run start and claim.
- **Platform control** (P3-Q4): while a tenant is in warm-up or RESTRICTED (§6.11), campaigns above a platform threshold also need Super Admin review in the platform admin area.

### 6.10 A/B tests and resends (WP-3I; P3-Q10, P3-Q11)

- **Variants:** 2–4 per campaign version, varying subject, template version, or sender (spec allows sender variants). Weights sum to 100. Optional test-then-remainder: a test share (10–50 %) split evenly; the rest waits for the winner.
- **Stable buckets** (P3-E4): bucket = first 8 bytes of HMAC-SHA256(key = the version's random `abSeed`, message = recipient ID) mod 10,000, mapped to cumulative weights. Bucketing happens **after** eligibility filtering, so every variant has the same eligibility rules. The same recipient keeps the same variant on every run of that version (recurring).
- **Predeclared metric and window**, fixed in the version: unique click rate (default), unique open rate (only with tracking, with the open caveat) or attributed conversion (§6.12), and a window from 4 hours to 7 days.
- **Results:** per variant: recipients, delivered, unique events, rate on its own denominator, and the absolute difference. Fixed caveat text: "This shows what happened in this send. It does not prove that one version is better; differences of this size can happen by chance." No p-values, "significant", "confidence" or "winner proven" wording. A unit test checks the copy.
- **Winner:** chosen manually by default. If the owner allows (P3-Q10), "pick the higher metric at window end" by rule, labelled "selected by rule, not statistically proven". The remainder phase sends the chosen variant to the held recipients, after rechecking eligibility.
- **Resend to apparent non-openers or non-clickers:** a RESEND run linked to its parent run. Eligible: accepted and delivered in the parent, no open (or no click) event by resend time, no bounce, complaint or unsubscribe, still eligible now, within frequency caps. At most one resend per parent run, at least 24 hours later by default (P3-Q11). Only available when tracking was on for the parent. Suspected automated opens count as opens (conservative). The UI shows: "Opens are unreliable. Privacy features can record opens that never happened, and blocked images hide real opens. Some people who read your email will receive it again." Approval policies apply to the resend unless it was part of the approved version.

### 6.11 Reputation monitoring and sending safety (WP-3K; P3-Q12, P3-Q13)

**Shared-account warning (always stated in UI and docs):** all tenants send from one SES account (`433464105528`, ap-south-1). Its sending quota, its overall reputation and its enforcement status are **shared**. Native SES tenants and per-tenant configuration sets help attribute and pause traffic, but they **do not isolate** the account. One tenant's bad campaign can restrict every tenant and platform mail. Nothing in P3 claims otherwise.

- **Rates:** from normalized events, per tenant, per domain and per sender. Bounce rate = distinct permanent bounces / accepted recipients in the cohort. Complaint rate = distinct complaints / accepted. Rolling 7-day window with a minimum of 200 accepted, plus a 24-hour burst check with a minimum of 100 (proposed; P3-Q12).
- **Thresholds** (spec §11 defaults, configurable by Super Admin): bounce 2 % warning, 3 % restrict, 5 % pause; complaint 0.03 % warning, 0.05 % restrict, 0.1 % pause. These are internal targets, not AWS limits. Provider-enforced policies override them.
- **Tenant sending state** (`NORMAL` → `WARNING` → `RESTRICTED` → `PAUSED`, append-only history): WARNING notifies tenant admins and Super Admin. RESTRICTED halves the daily campaign cap, disables resends and test-then-remainder, and sends new campaigns above the platform threshold to Super Admin review. PAUSED stops the tenant's marketing sends at enqueue and claim (the P2 emergency-stop check with tenant and category scope). Only a Super Admin restores a tenant, with a reason (audited, `PlatformAuditLog`). Automatic actions can run in observe-only mode first (`COMM_REPUTATION_ENFORCE`).
- **Warm-up and daily caps** (P3-Q13; reputation safety, separate from the credits ledger that replaced the monthly cap, P2 Q11): a new tenant starts with a small daily campaign cap that grows while its rates stay healthy, up to its plan cap, never above the tenant's share of account headroom.
- **Account level:** the sender's existing `ses:GetAccount` read (P1) gives `SendingEnabled`, `EnforcementStatus` and quota. A change from HEALTHY, or sending disabled, holds all business sending (P1's ACCOUNT_PAUSED class) and alerts. Platform auth keeps its reserve where SES still allows sending. SES native tenant reputation status, if readable through the reputation-entity operations of the pinned SDK (verify; P3-AWS1), is mirrored as an extra signal.
- **No bypass:** pause is evaluated in the shared policy path for every sender, configuration set and entry point (campaign, journey, bulk, API). Tests try each path (T26).
- **Super Admin view:** account quota use (24 h), send rate, enforcement status, per-tenant rates and states, warm-up stage, queued campaign intents, stalled runs, DLQ depth and audited actions (pause, restore, replay).

### 6.12 Analytics and attribution (WP-3L; P3-Q15)

- **Layers (spec §16):** raw normalized events (P1), the message projection (P1/P2), and hourly and daily rollups (`CommunicationRollupHourly`/`Daily`: tenant, bucket, dimension hash plus dimensions, metric version, counts, `refreshedAt`). Rollup deltas are written by the projection consumer in the event's transaction, keyed by the event's unique ID, so replays add nothing. A nightly job recomputes the last N days and records any mismatch.
- **Dimensions are snapshot at send** on the message (owner, team, campaign, run, variant, template version, sender, domain, configuration set, category, source/workflow), so later owner changes don't move past counts. A "current owner" view is offered separately.
- **Metrics (spec §16 table):** queued/blocked by reason; accepted; delivered; delivery rate (delivered / accepted, pending shown apart); bounce and complaint rates; unique and total opens and clicks; open and click rates on the delivered, tracked cohort with the scanner caveat; link analytics by label and sanitized URL (query values removed, never token values) from a per-message link catalogue; financial (credits reserved, captured, released, expired; amounts in minor units with currency; estimates labelled). Delivery, open/click and conversion are shown as separate denominators, not a nested funnel. No data is "no data"; unsupported is N/A.
- **Suspected automated clicks:** clicks within a few seconds of delivery, or every link clicked at once, are flagged. They stay in totals, are excluded from attribution and "human-like" counts by default, and are never called verified.
- **Attribution:** click events write `MarketingAttributionTouch` rows with channel `COMMUNICATION_CLICK` and metadata (message, campaign, run, variant, link). Existing conversion touches (lead conversion, opportunity creation or win in `crm.ts` and `opportunities-postgres.ts`) are the outcomes. The campaign report uses the versioned model `LAST_ELIGIBLE_COMMUNICATION_CLICK v1`: last eligible click within 7 days before the conversion (P3-Q15), distinct conversion IDs, value in the opportunity's currency. It is labelled "attributed, not caused". The existing eight models stay available in the attribution explorer.
- **Surfaces:** datasets registered in the existing reporting registry (`reporting-query.ts`), inbuilt reports, dashboards and scheduled reports. Exports use `csv-safe.ts`. Raw events and recipient addresses need explicit permission. Tenant Admin, CRM user and Super Admin views follow spec §16.
- **Replaced:** `campaignStats` and the pattern-matching `getSenderReputationReportForTenant` (audit F17).

### 6.13 External recipients registry and CSV/API import (WP-3M; P3-Q16)

- **Default off:** feature `COMMUNICATIONS_EXTERNAL_RECIPIENTS` (Super Admin) plus a tenant setting plus action `communication.external.manage`. External sending and automatic lead creation are separate switches, both off.
- **Registry:** the P2 `CommunicationRecipient` gains `kind` (`ENTITY_LINKED`/`EXTERNAL`), `provenance` (import job, API key, user), `matchStatus` (`UNMATCHED`, `MATCHED`, `AMBIGUOUS`) and a small bounded `attributes` JSON for personalisation. Recipient lists (`CommunicationRecipientList` + members) hold external audiences. Unique per tenant, channel and normalized address (P2). No cross-tenant matching.
- **CSV import:** reuses `ImportJob` (worker, staged validation, preview, cancel, approval) with a new module type. Limits: UTF-8, proposed 10 MB and 50,000 rows. Columns: email (required), name, consent source, consent date, consent evidence, purpose, attributes. Validation per row: email syntax (conservative), duplicates in the file, existing recipient, suppression and opt-out, lead matches (one exact match → MATCHED; several → AMBIGUOUS, needs resolution by a user who can see those leads), consent evidence present for MARKETING (Q8). The importer must tick a purchased/scraped-list attestation, which is recorded with the job (spec §11). Role addresses (`info@`, `admin@`) are flagged.
- **Report:** counts by outcome and reason, downloadable as CSV with every cell through `csvQuotedCell` (formula injection protection). Stored values stay raw. Neutralising happens on export.
- **API:** a scoped API key with the external-recipient action can add recipients to a list in bounded batches (same validation).
- **History linking:** when a recipient later matches a verified lead (exact address, or a manual link by an authorized user), a `CommunicationRecipientLink` with provenance is added. The lead's communications history then shows the earlier messages. No back-dated activities and no automatic merge of ambiguous matches.

### 6.14 Routing rules for email and channel hooks (WP-3J)

`CommunicationRoutingRule` (tenant, channel, priority, condition AST, sender, `fallbackPolicy` reserved for P5, version, enabled). Order (spec §14): an explicitly selected authorized sender wins; otherwise the first matching rule (business unit, record attributes, owner, category, workflow or campaign); otherwise the permitted default for the category (P2); otherwise the send is blocked with `SENDER_REQUIRED`. Conditions reuse the CRM's existing matcher (`automationConditionMatches` / assignment-rule builder). Each message stores rule ID, rule version and reason. **Hooks only:** `channel` and `fallbackPolicy` columns and a `channelStrategy` field on campaign versions (EMAIL only accepted in P3) so P5 can add WhatsApp, preferred channel and confirmed-failure fallback without a schema rewrite.

### 6.15 Category, consent, unsubscribe and frequency (WP-3F with P2 WP-H)

- Campaigns are MARKETING by default. Another category (for example BUSINESS_COMMUNICATION for a service notice) needs the `communication.category.override` action and a reason. Approval policies can target it.
- MARKETING recipients need recorded consent (Q8) unless the tenant recorded an audited lawful basis for that purpose. Checked at expansion, at dispatch and again at claim.
- Every MARKETING message carries the P2 signed one-click unsubscribe (RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post`) and preference link, for linked and external recipients alike. The footer block makes them visible.
- Frequency: `MarketingFatigueSettings` caps and no-marketing dates are applied per recipient in the shared policy path (P3-F10). Tenants without settings get platform defaults (P3-Q14).

### 6.16 Workflow integration (WP-3N)

- The journey `send_email` node can reference an approved template version (catalogue, including builder templates) and declares its purpose. Raw-text nodes keep working as TEXT sends. Purpose drives consent (spec §9: promotional nurturing is MARKETING even when sent one at a time).
- Engagement triggers (`COMMUNICATION_DELIVERED/OPENED/CLICKED/BOUNCED/COMPLAINED/UNSUBSCRIBED`) move from best-effort `dispatchDeliveryEventEffects` to the durable transactional outbox (audit F07). They carry campaign, run, variant and link label, plus a `suspectedAutomated` flag that conditions can test.
- `split_test` becomes deterministic per (automation, record) using the same HMAC bucketing, so a re-run takes the same branch.
- Campaign pause doesn't pause journeys, and journey pause keeps in-flight steps by design (existing behaviour). The UI states both.

### 6.17 Billing in campaigns (WP-3F, WP-3L; spec §15)

Per-chunk bulk reservation on the P2 ledger (P2 Q9/Q10), capture per accepted recipient, release on known pre-acceptance failure, cancel or pause, hold on unknown acceptance. A pause or cancel releases the reservations of intents it cancels and doesn't touch accepted ones. Test sends are billable. Campaign financial report: reserved, captured, released, held and amount by price version. Platform auth and system mail stay non-billable.

## 7. Migrations (described; numbers are the next free ones at implementation time)

All additive, with `lock_timeout`/`statement_timeout` like 0165/0166, inside the runner's transaction. New tenant tables use non-null `tenantId`, RLS (enabled; forced where the P2 convention forces it), tenant-composite foreign keys and explicit grants for the restricted login (B2-6). Platform tables use explicit platform scope. Each WP report lists grants.

| Label | Content | WP |
|---|---|---|
| M3-1 | `MarketingCampaign`: `engine`, `category`, `scheduleTimezone`, `recurrence`, `nextOccurrenceAt`, `missedRunPolicy`, `audiencePolicy`, `maxRecipients`, `budgetCredits`, `currentVersionId`, `approvedVersionId`, `trackingMode`, `lockVersion`; status CHECK widened (+VALIDATING, REJECTED, PARTIAL, FAILED; old values kept). New `MarketingCampaignVersion` (immutable, trigger-protected, `contentHash`), `MarketingCampaignVariant`, `MarketingCampaignRun` (unique `(campaignId, occurrenceKey)`, kind, parent run, status, cursor, lease, generation, counts, reasons), `MarketingCampaignAudienceSnapshot`. `MarketingCampaignRecipient`: `runId`, `recipientId`, `normalizedAddress`, `variantKey`, `bucket`, `eligibility`, `exclusionReason`, `reservationId`; status CHECK widened (+READY, EXCLUDED, HELD, CANCELLED); the 0159 unique index replaced by a partial one `where "runId" is null` and a new partial unique `(runId, channel, normalizedAddress) where "runId" is not null`. `CommunicationOutbox`: `campaignRunId`, `campaignVariantKey`, routing decision columns. Partial index for the scheduler | WP-3A, WP-3E |
| M3-2 | `CommunicationTemplate`: `editorType`, `designJson`, `htmlBody`, `textBody`, `purpose`, `folderId`, `schemaVersion`, `sanitizerVersion`, `contentHash`; trigger refusing content changes on APPROVED rows. `CommunicationTemplateFolder`. Platform-scope `PlatformCommunicationTemplate` (+ versions) | WP-3B |
| M3-3 | `CommunicationPublicAsset` (tenant, file reference, SHA-256, type, size, dimensions, scan state, opaque public key) | WP-3C |
| M3-4 | `CommunicationApprovalPolicy`, `CommunicationApprovalRequest` (unique pending per version and level; status guard) | WP-3H |
| M3-5 | `CommunicationRoutingRule` | WP-3J |
| M3-6 | `CommunicationSendingState` + append-only history; `CommunicationReputationWindow`; tenant sending limits (warm-up stage, daily campaign cap, weight); platform-scope threshold settings | WP-3K, WP-3F |
| M3-7 | `CommunicationRollupHourly`/`Daily`; `CommunicationMessageLink`; outbox dimension-snapshot columns; `MarketingAttributionTouch`: nullable `messageId`, `campaignId`, `runId` with index | WP-3L |
| M3-8 | `CommunicationRecipient` extension (P2 table); `CommunicationRecipientList`/`Member`; recipient import staging rows; `ImportJob` module value | WP-3M |
| M3-9 | Feature keys, actions and permission seeds, default off | WP-3A |

No migration relaxes an existing grant or deletes legacy data. Index creation on large existing tables (`CommunicationOutbox`, `MarketingCampaignRecipient`) uses the out-of-band `CREATE INDEX CONCURRENTLY` route if the table has grown.

## 8. Flags, dark launch, canary and rollback

| Flag | Where | Effect |
|---|---|---|
| `COMMUNICATIONS_EMAIL_CAMPAIGNS` | Tenant feature (default off) | Shows and allows engine campaigns |
| `COMMUNICATIONS_EMAIL_BUILDER` | Tenant feature (default off) | Drag-and-drop and custom-HTML editors |
| `COMMUNICATIONS_AB_TESTS` | Tenant feature (default off) | Variants and resends |
| `COMMUNICATIONS_EXTERNAL_RECIPIENTS` | Tenant feature (default off) | Registry, import, external lists |
| `COMMUNICATIONS_ADVANCED_ANALYTICS`, `COMMUNICATIONS_ATTRIBUTION` | Tenant features (default off) | Advanced datasets and attribution reports |
| `COMMUNICATIONS_APPROVAL_POLICIES` | Tenant feature (default off) | Policy editor (the approval inbox itself is existing) |
| `COMM_CAMPAIGN_ENGINE_ENABLED` | CRM env | false: scheduler and expander don't run |
| `COMM_CAMPAIGN_DISPATCH_ENABLED` | CRM env | false: expansion runs (dry runs, validation) but no intent is written |
| `COMM_REPUTATION_ENFORCE` | CRM env | `observe` (log and notify only) or `enforce` |
| Existing P2: `COMMUNICATIONS_EMAIL`, `COMM_TENANT_SEND_ENABLED`, `COMM_SES_SEND_MODE`, `emailDispatcher` | | Still apply; a campaign can't send where they don't allow it |

Keys follow whatever registry and default-off mechanism P2 WP-A finalises (the domain slice uses its own settings table where a missing row means off).

**Release sequence** (after P2 exit):
1. Clean install, typecheck, lint, unit, PG16 harness, security corpora; images built; digests recorded.
2. Backup → additive migrations M3-1…M3-9 → CRM image with every new flag off.
3. Enable `COMM_CAMPAIGN_ENGINE_ENABLED` with dispatch off; internal tenant runs dry runs and validation on real data.
4. Internal tenant: `COMMUNICATIONS_EMAIL_CAMPAIGNS` on, `COMM_CAMPAIGN_DISPATCH_ENABLED` on, `COMM_SES_SEND_MODE=allowlist`: simulator and staff-allowlist campaigns; events, rollups, ledger and reputation checked.
5. Dark-deploy load run to the simulator (exit 1), only with the owner's approval and inside quota.
6. `COMM_REPUTATION_ENFORCE=observe` for an agreed window, then `enforce`.
7. Per customer tenant, with owner approval: on SES (P2 WP-N) → legacy campaign migration (§6.1) → campaigns feature on → warm-up caps active.

**Rollback:** `COMM_CAMPAIGN_DISPATCH_ENABLED=false` stops new intents at once. Pausing runs cancels unclaimed intents and releases their reservations. Accepted and unknown rows are reconciled, never re-sent. The ledger is never rewritten. The prior CRM image ignores the new columns and tables. Legacy WhatsApp/SMS campaigns are unaffected throughout.

## 9. Mapping to D and T IDs

| ID | P3 contribution | Where |
|---|---|---|
| D02 | **BYO SES deferred** (owner, P2 Q12); central SES only | §1 |
| D06 | Campaign reservations, budgets, financial reports on the P2 ledger | §6.8, §6.17 |
| D07 | Rich text, HTML, drag-and-drop, system and tenant catalogue, immutable versions | §6.6, §6.7 |
| D08 | Campaigns, schedules, recurring, A/B, resend, engagement triggers | §6.1–§6.5, §6.10, §6.16 |
| D09 | Reputation thresholds, sending states, warm-up, Super Admin controls; consent and unsubscribe in campaigns | §6.11, §6.15 |
| D10 | Operational, financial, reputation, engagement and conversion analytics | §6.12 |
| D11 | Campaign assets and snapshots in private storage | §6.7 |
| D12 | Configurable approvals bound to versions | §6.9 |
| D14 | Campaign, approval, reputation and stalled-run notifications | §6.5, §6.9, §6.11 |
| D16 | Communications navigation for campaigns, templates, audiences | WP-3O |
| D19 (email) | Ordered routing rules | §6.14 |
| D21 (email) | Campaign engine; journeys stay in the workflow engine; channel hooks | §6.1, §6.14, §6.16 |
| D22 | External recipients, matching, dedupe, optional lead creation | §6.13 |
| D23 | Default-off feature keys and actions | §8 |
| T01 | Two-tenant isolation of every new table, route, job and report | all |
| T02 | Feature or trial revoked after scheduling holds runs | §6.1, §8 |
| T10 (security part) | XSS and tracking-free preview of builder output | §6.7 |
| T12 | Consent recheck and RFC 8058 for campaign mail incl. externals | §6.15 |
| T13 (non-BYO) | Campaign credit concurrency; BYO case deferred | §6.17 |
| T14 | Pause, cancel, re-approval, recurring, missed runs | §6.1–§6.3, §6.9 |
| T15 | CSV duplicates, invalid, ambiguous, external → lead | §6.13 |
| T21 (email) | No rule → block; no fallback in P3 | §6.14 |
| T23 | Reporting reconciliation and attribution | §6.12 |
| T24 (assets) | Image validation, scanning, public asset route | §6.7 |
| T26 | Reputation pause with no bypass | §6.11 |
| T28 | Campaign load and fairness | §4 item 1 |
| T29 (part) | Campaign dispatch rollback | §8 |
| T30 (part) | Feature keys, thresholds and caps take effect at once; history unchanged | §6.11, §8 |

No T row is marked passed beyond this scope.

## 10. Test and tooling rules

P1_PLAN §9 and P2_PLAN §11 apply unchanged: disposable PostgreSQL 16 only, every variable inline on one command line (zsh does not split an env string), target asserted first, native PG16 tools, Node 24, dependencies only through `package.json` (exact version, published at least two weeks earlier) + `npm run lockfile:update` + the owner's safe install, `npm run lockfile:check`, the standard verify set, never real AWS from a laptop. Additions for P3:
- **Load tests** run first against the local SES stand-in, PG16 and a local comm Redis, with generated tenants and audiences. A production run goes only to the SES simulator, sized inside the quota, with the owner's approval for that run. Check before sizing whether simulator sends count toward the 24-hour quota (verify in current SES documentation).
- **Concurrency tests** on PG16 for schedulers, expanders, approvals and reservations (two workers, restarts mid-chunk).
- **Time tests** use fixed instants and real IANA zones; no test depends on the machine's clock or zone.
- **Security corpora** (XSS, malicious CSV, image polyglots) are checked into `tests/fixtures/` and run in the normal suite.
- **Analytics** is checked by recomputing from events and ledger entries independently of the rollup code.
- **Copy tests** for A/B and resend caveats (no significance wording).
- **Records:** never write to git. Keep implemented / tested / fixture-applied / normal-dev-applied / deployed / production-activated separate.

## 11. Engineering choices (recorded; not owner decisions; object if needed)

| ID | Choice | Reason |
|---|---|---|
| P3-E1 | Extend `MarketingCampaign`/`MarketingCampaignRecipient` and add `MarketingCampaign*` siblings; no `comm_campaigns` tables | Spec §2 preflight and audit: reuse, never duplicate tables; keep campaign history in one place |
| P3-E2 | Engine only for EMAIL campaigns of tenants on SES; WhatsApp/SMS campaigns stay legacy | One dispatcher per message (P0 invariant 3); audit migration rule 9 |
| P3-E3 | Expansion, eligibility and chunk dispatch run in the **CRM worker**; the communications service only dispatches claimed intents | G2: `comm_service` sees only schema `comm`; CRM owns recipients, permissions and policy. This deviates from the spec's wording "service owns campaign execution"; the approved G2 record wins |
| P3-E4 | Stable buckets by HMAC-SHA256(version seed, recipient ID) mod 10,000 | Spec: stable randomized buckets; reproducible |
| P3-E5 | Occurrence key = scheduled UTC instant; unique per campaign | Spec: unique idempotency key per occurrence |
| P3-E6 | Own minimal recurrence rules on the existing Intl helpers; no RRULE library | Small, testable, no new dependency |
| P3-E7 | One pinned server-side HTML sanitizer (candidate `sanitize-html`, MIT) for custom HTML only | No sanitizer is installed; block templates don't need one but custom HTML does |
| P3-E8 | Rich text stored as a structured document; candidate pinned `@tiptap/*` subset (MIT), subject to P3-Q5 | The server renders; editor HTML is never trusted |
| P3-E9 | Block schema versioned (`schemaVersion`) with server rendering; renderer output is deterministic | Snapshots and hashes stay stable |
| P3-E10 | ~~SES open/click tracking only through the `-mkt` set~~ **Amended by WP-3L:** the CRM's own click redirect and open pixel for MARKETING mail only (§6.7 amendment); `ses:no-track` on unsubscribe, preference, `mailto:`, `tel:`, author-marked links and on every rewritten link | Spec §8 step 4, §10; P2 E3 |
| P3-E11 | Rollup deltas in the projection transaction keyed by event ID, plus nightly recompute. **Refined by WP-3L:** cohort buckets (send time) marked dirty in the event's transaction (tracking endpoints) or from the outbox change cursor, then recomputed whole under a bucket lock (idempotent by construction; backfill and repair use the same path), plus nightly reconciliation | Spec §16 incremental and idempotent |
| P3-E12 | Attribution reuses `MarketingAttributionTouch`; campaign model versioned | No second attribution store |
| P3-E13 | Per-tenant campaign bucket and weights in the comm Redis next to P1's account buckets; settings-driven | Spec §3 weighted fairness; P1 limiter design |
| P3-E14 | Public asset route served by the CRM from private storage (if P3-Q6 = a) | No public bucket or AWS change needed |
| P3-E15 | Approval requests are a new list source in `approval-inbox.ts`, not `PrivilegedActionRequest` | Audit reuse table; content approval isn't a privileged action |
| P3-E16 | `/api/communications/campaigns/**` for engine campaigns; `/api/marketing/campaigns/**` refuses them | Spec §6 routes; one path per campaign |
| P3-E17 | Pause cancels unclaimed intents (releasing reservations) and resume re-creates them with a new generation key | Spec: pause stops pending dispatch and reservation; no long-held reservations |

## 12. Decisions for the owner (ask one at a time, in this order; recommended option first)

Each question is asked once, when its WP is next. The answer goes into HANDOFF/LEDGER and is not re-asked. **Already decided, do not re-ask:** everything in §2.1 (P2 Q1–Q14 including BYO deferral), spec order and go-live after P0–P3, full P3 before the first push, one AWS account in ap-south-1, the runtime containers, A01, G2 and G5.

**P3-Q1. Start P3 locally before P2 is finished?** (blocks the parallel-safe slices in §3)
- **(a) Recommended:** yes, only the parts that can't send: template model and builder renderer, schedule calculator and run table, approval policy evaluation and hashing, bucket and metric math, rollup schema. Everything that writes a send intent waits for P2 WP-H, WP-I and WP-J.
- (b) Start only the builder (WP-3B/3C) early.
- (c) Strict order: start P3 after P2 exit.

**P3-Q2. What happens to existing campaigns?** (blocks WP-3A)
- **(a) Recommended:** email campaigns move to the new engine when their tenant moves to SES. Drafts carry over. Pending, approved and scheduled legacy email campaigns return to Draft with a notice, because their approvals can't be bound to a version. Running ones finish on the legacy path within the 14-day rollback. Email "drip" campaigns can't launch on the new engine; multi-step sequences are built as journeys. WhatsApp and SMS campaigns are untouched.
- (b) As (a), but keep approvals on carried-over campaigns (less safe: nobody approved the exact version).
- (c) Keep a separate "legacy campaigns" list and start the engine empty.

**P3-Q3. Who can create, submit and approve campaigns?** (blocks WP-3A, WP-3H)
- **(a) Recommended:** a new "Email campaigns" row in the roles matrix: Manage (create, edit, dry run, submit, pause) and Approve as separate rights. Tenant Admins have both. Nobody approves their own campaign when a policy applies. Custom HTML needs a separate right (admins by default).
- (b) Tenant Admins only (today's rule), with self-approval refused.
- (c) Anyone with Marketing access can create; only Tenant Admins approve.

**P3-Q4. Default approval rules?** (blocks WP-3H)
- **(a) Recommended:** as the spec says, tenant approval rules are off by default and Tenant Admins can add rules (by recipient count, budget, template, role or team; optionally two levels). One platform rule is always on: while a tenant is in warm-up or Restricted, a campaign above a platform threshold (proposed 5,000 recipients) also needs Super Admin review.
- (b) Require approval for every marketing campaign by default.
- (c) No platform rule; tenants decide everything.

**P3-Q5. How is the drag-and-drop editor built?** (blocks WP-3B, WP-3C; new dependencies)
- **(a) Recommended:** our own block editor (sections, columns, text, image, button, divider, spacer, social, locked footer) using the drag-and-drop library already installed. The server turns blocks into email-safe HTML, so no user-written HTML is sent from it. Text blocks use a small pinned rich-text editor (tiptap, MIT). A separate custom-HTML mode for admins goes through a pinned server sanitizer. Two new dependency sets for you to install.
- (b) A pinned open-source page builder (GrapesJS with MJML; BSD/MIT). Richer layouts sooner, but a large client bundle, a server MJML renderer and arbitrary HTML from the builder to sanitize.
- (c) No drag-and-drop in P3: rich text and custom HTML only. Does not meet D07.

**P3-Q6. Images in campaign emails?** (blocks WP-3C)
- **(a) Recommended:** uploaded images stored privately and served from a CRM public image address (unguessable, image types only, no SVG, size-limited), available once the Group 5 malware scanner exists. Until then, authors may use https image addresses they host themselves.
- (b) A public S3 bucket or prefix for images (AWS change, CDN optional).
- (c) External image addresses only, no uploads.

**P3-Q7. Open and click tracking for marketing email?** (blocks WP-3C, WP-3I)
- **(a) Recommended:** off by default per tenant. A Tenant Admin can switch it on for marketing only, after confirming their privacy notice mentions it. Never for authentication, system, transactional or business mail. Unsubscribe and preference links are never tracked. Reports always show that opens are unreliable.
- (b) On by default for marketing.
- (c) No tracking in P3 (then no open/click metrics, no resend to non-openers, and A/B uses conversions only).

**P3-Q8. Late and missed scheduled runs, and clock changes?** (blocks WP-3E)
- **(a) Recommended:** a run may start up to 30 minutes late. Later, it's skipped and admins are told. A campaign may opt into "send late up to N hours" (maximum 24). After an outage, only the most recent missed run is considered. Daylight-saving gaps move to the next valid minute; repeated hours run once.
- (b) Always send missed runs as soon as possible.
- (c) Never send late; skip anything not started on time.

**P3-Q9. Default audience behaviour for one-time campaigns?** (blocks WP-3D)
- **(a) Recommended:** snapshot by default (the approver sees and approves a fixed list; people who become ineligible are still removed at send time). Dynamic is optional, with a recipient cap rechecked at send; recurring campaigns are always dynamic.
- (b) Dynamic by default.
- (c) Snapshot only.

**P3-Q10. How is an A/B winner chosen?** (blocks WP-3I)
- **(a) Recommended:** the author picks the winner after the test window, seeing per-variant numbers and the "may be chance" note. Optionally, "pick the higher result automatically" may be switched on per campaign, labelled as a rule, not proof. No significance claims.
- (b) Always automatic.
- (c) Manual only, no automatic option.

**P3-Q11. Resend to people who didn't open or click?** (blocks WP-3I)
- **(a) Recommended:** allowed only when tracking was on, at most once per send, at least 24 hours after it, preferably to non-clickers, within frequency caps and with the visible caveat. Approval rules apply.
- (b) Allowed up to twice.
- (c) Not offered.

**P3-Q12. Reputation thresholds and automatic actions?** (blocks WP-3K)
- **(a) Recommended:** the spec defaults (bounce 2/3/5 %, complaint 0.03/0.05/0.1 % for warn/restrict/pause), 7-day window with at least 200 accepted plus a 24-hour burst check with at least 100. Warning notifies; Restrict halves caps and adds Super Admin review; Pause stops the tenant's marketing. Only a Super Admin restores. Run in observe-only mode first, then enforce.
- (b) The same thresholds, notifications only, no automatic pause.
- (c) Stricter thresholds (for example pause at 3 % bounce or 0.08 % complaints).

**P3-Q13. Warm-up and daily campaign caps per tenant?** (blocks WP-3F, WP-3K; a reputation control, not a billing limit)
- **(a) Recommended:** a new tenant starts at 500 campaign recipients a day, doubling after each 2 healthy days up to its plan cap, never more than a set share of the account's 24-hour quota (proposed 30 % at today's 50,000). Super Admin can change any tenant.
- (b) A flat daily cap per tenant set by Super Admin, no automatic growth.
- (c) No per-tenant caps beyond credits (not recommended with one shared account).

**P3-Q14. Default frequency limits for tenants that set none?** (blocks WP-3F)
- **(a) Recommended:** at most 1 marketing email per person per day and 3 per week, until the tenant sets its own. Transactional mail is not counted.
- (b) No default limit.
- (c) Stricter (1 per day, 2 per week).

**P3-Q15. Default attribution rule for campaign reports?** (blocks WP-3L)
- **(a) Recommended:** credit the last eligible campaign click within 7 days before a lead converts or an opportunity is created or won. Opens and deliveries never count. Labelled "attributed, not caused". Tenants may change the window (1–30 days).
- (b) Last click within 30 days.
- (c) Use the existing attribution explorer models only.

**P3-Q16. External recipients and list uploads?** (blocks WP-3M)
- **(a) Recommended:** off until a Super Admin enables it for a tenant. Then a Tenant Admin can allow imports. Each marketing import needs consent evidence per row and a "not purchased or scraped" confirmation. Uploads over 10,000 rows need a second admin's approval. Automatic lead creation stays off.
- (b) As (a), without the second-admin approval.
- (c) No external recipients in P3 (D22 not met).

**P3-Q17. Where do campaigns live in the navigation?** (blocks WP-3O)
- **(a) Recommended:** a Communications section (spec §18) with Campaigns, Templates, Audiences, Suppressions and Email history. Journeys stay under Marketing and are linked. The old Marketing campaigns address redirects. Legacy WhatsApp/SMS campaigns appear in the same list marked "legacy".
- (b) Keep everything under Marketing and add the new screens there.
- (c) Both, with duplicated entries.

### 12.1 AWS changes that need explicit owner approval (each approved when its WP is next)

| ID | Change | Needed by |
|---|---|---|
| P3-AWS1 (optional) | Read-only SES reputation-entity actions (named `GetReputationEntity` / `ListReputationEntities` in the current API reference; verify against SDK 3.1179.0) for the provisioner identity, to mirror SES tenant reputation status | WP-3K, only if wanted; the app's own thresholds work without it |
| P3-AWS2 (check) | If the approved provisioner policy (P2 A2) lacks `PutConfigurationSetTrackingOptions` or `UpdateConfigurationSetEventDestination`, add them so `-mkt` tracking can follow the tenant setting. **Not needed (WP-3L, 14 Dec 2026):** tracking uses the CRM's own endpoints; SES tracking stays off | ~~WP-3C/3I, if P3-Q7 = (a) or (b)~~ |
| P3-AWS3 | A justified SES sending-quota increase request before customer campaigns, sized from P3-I1 (owner submits; approval not guaranteed) | Before customer campaign canary |
| P3-AWS4 (only if P3-Q6 = b) | A public image bucket or prefix with a narrow policy | WP-3C |

No BYO SES IAM identities are requested (deferred). Engineering performs none of these. It supplies the text, reviews the pasted read-only output and records the evidence.

## 13. Inputs needed (facts, not decisions; ask when the related step is next)

| ID | Input | Needed for |
|---|---|---|
| P3-I1 | Campaign forecast: tenants campaigning, typical and largest audience, peak bursts, send times (audit G09) | WP-3F tuning, load test, P3-AWS3 |
| P3-I2 | Agreed CRM latency tolerance under campaign load (spec proposes ≤ 10 % p95 regression) | Exit 1 |
| P3-I3 | Conversion events that count for attribution (lead converted, opportunity created, won) | WP-3L |
| P3-I4 | Pilot tenant for the campaign canary and its staff recipients | §8 steps 4–7 |
| P3-I5 | Privacy-notice wording on tracking and the preference page (with P2 I6) | P3-Q7, WP-3C |
| P3-I6 | Legal review of marketing consent, tracking and unsubscribe for the markets served (not a legal determination here) | Before customer campaigns |
| P3-I7 | Platform warm-up threshold and plan caps per commercial package | WP-3K |
| P3-I8 | Whether footers must carry a postal address, and each tenant's address source | WP-3C footer |
| P3-I9 | Group 5 scanner choice (shared with P2 E6) | Image uploads |

## 14. What P2 (and P1/P0) must still deliver (honest list)

- **P2 is mostly unbuilt.** Only the domain-setup slice is implemented and tested locally (migration 0173, provisioner, wizard; not reviewed, committed or deployed; A2 not approved). P3 needs from P2, none of which exists yet: WP-A gates and emergency stop; WP-F tenant configuration sets (A1, A3); WP-G senders; WP-H recipient registry, consent purposes with evidence, suppression scopes, signed tokens, preference page and RFC 8058 for all recipients; WP-I ledger with price versions and **bulk reservation** (P3 needs a "reserve N for this chunk" operation, which P2 should design in rather than add later); WP-J send intent and the one policy function, also called from the claim; WP-K snapshot with HTML; WP-L timeline and notification rules; WP-M basic reports; WP-N per-tenant move off B10.
- **P2 inputs still open:** I3 prices and currency (estimates and financial reports need them), I5 consent purposes, I6 policy URLs, I7 retention bounds, I8 real test domain, I9 canary recipients.
- **HTML in P2 WP-K:** P2's snapshot is specified as "sanitized HTML". Today all email is text. Whichever of P2 WP-K or P3 WP-3C lands first adds the sanitizer and HTML part; the other reuses it. This must be agreed when WP-K starts.
- **P1:** not exited. P3 relies on the claim fence, `UNKNOWN_ACCEPTANCE`, the limiter with auth reserve (WP-6), the SES adapter (WP-7), event intake and projection (WP-8/9) and the review fixes in progress. The two negative IAM tests, simulator acceptance through the service, staff canary and auth cutover are still owed.
- **P0:** exit incomplete (owner commit and green CI, backup nights and restore test, busy-hours capacity snapshot, restricted-login release B2-6, B07 window). The busy-hours snapshot sets the load-test baseline and P3's backpressure numbers.
- **Group 5 scanner decision** is open; image uploads (and attachments) wait for it.
- **SES quota:** 50,000 recipients per rolling 24 hours and 14 per second, shared by every tenant and platform mail. One large campaign can use most of a day's quota. A quota increase (P3-AWS3) is likely needed before customer campaigns.

## 15. Biggest risks

1. **Size and one uncommitted tree.** About 73.5 developer-days for P3 on top of unfinished P1 and P2 (about 58.5), all before the owner's first push. A very large uncommitted working tree is hard to review and risky to commit in one go. Mitigation: per-WP reports listing touched files, independent reviews per WP, and the status vocabulary (implemented → tested → reviewed → committed).
2. **Shared SES account.** Quota, reputation and enforcement status are shared by all tenants and platform auth. One tenant's campaign can get the account restricted or paused. Mitigations (consent, warm-up, caps, thresholds, auth reserve, observe-then-enforce) reduce the risk but can't isolate the account.
3. **Quota headroom.** At 50,000 per 24 hours, a single customer campaign can starve others. Backpressure and caps prevent overload, but campaigns will queue until the quota is raised.
4. **P2 dependencies.** Consent, ledger, send intent, snapshot and timeline are unbuilt. P3 can't send anything until they exist, and changes there cause P3 rework.
5. **HTML security and rendering.** The builder, rich text and custom HTML open XSS, injection and email-client rendering risks. Mitigated by server rendering of a closed schema, sanitizer, sandboxed preview and test corpora. Rendering across email clients still needs manual checks.
6. **Engagement data is unreliable.** Privacy proxies and scanners distort opens and clicks, which affects resends, A/B results and attribution. The plan labels and limits them, but users may still over-read the numbers.
7. **Database load.** Expansion, chunk dispatch and rollups run on the shared PostgreSQL on one VPS. The busy-hours baseline doesn't exist yet. T28 must pass before customer campaigns.
8. **Legal.** Consent, tracking and unsubscribe rules differ by market. The plan follows the spec and the owner's consent decision but is not a legal determination (P3-I6).
9. **Legacy migration.** Returning approved legacy campaigns to Draft (P3-Q2 a) may surprise tenants. Clear notices are needed.
10. **Deferred BYO.** The spec's P3 exit lists cross-account tests. They are deferred by the owner, so P3 exit is recorded as partial against the spec on that point.
