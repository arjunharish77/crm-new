# P3 WP-3L: analytics, attribution and the click/open tracking endpoints (report)

**Date:** 14 December 2026. **Scope:** P3_PLAN §5 WP-3L, §6.7 (link rules), §6.12, M3-7, P3-E10/E11/E12; spec §16; D10, T23. Owner decisions: **Q7** (tracking on by default for marketing, never on auth/transactional mail or unsubscribe links; opens are estimates), **Q15** (last eligible click within 7 days, "attributed, not caused"), retention (message history 2 years, raw events 90 days). Coordinator follow-up received mid-task: the four WP-3I items (§9).

**State:**
- **Implemented and tested locally:** unit and route tests, plus a native check on a disposable PostgreSQL 16 cluster in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards; the generated DB/role count after cleanup was 0:0.
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- **Nothing reached SES.** Nothing sends: no send path calls the new hook yet (§3), and `COMM_CLICK_TRACKING` defaults to `off`.
- No git write, `npm install`, AWS, VPS or Docker. No job registered.
- Not touched: `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `comm-preferences.ts`, `comm-send-intent.ts`, `communications.ts`, the lead/bulk-update files, `communication-campaigns.ts`, the WP-3F execution modules, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and the HANDOFF.
- WP-3I's files were edited only where the coordinator asked, after WP-3I finished (§9).

## 1. Decision: the CRM's own redirect and pixel, not SES open/click tracking

The plan (§6.7, P3-E10) assumed SES tracking on the `-mkt` configuration set. WP-3C produced only a click-rewrite plan and left the redirect to WP-3L. **I chose the CRM's own endpoints:**

| | Own endpoints (chosen) | SES tracking |
|---|---|---|
| AWS change | None. The `-mkt` sets keep SES tracking off | P3-AWS2 (provisioner `PutConfigurationSetTrackingOptions` etc.) |
| Domain | `APP_URL` (the CRM's own address) | SES shared default tracking domain until custom domains |
| Binding | Encrypted token binds tenant, message, link and destination | SES link tags; no tenant binding of our own |
| No open redirect | Destination checked against an append-only link catalogue | SES-controlled |
| Bot heuristics, idempotency | Ours (user agent, prefetch, HEAD, fast clicks, link bursts, dedupe) | Raw SES events only |
| Ingestion | Direct, in the CRM | Needs the comm service's inbox and projection to accept OPEN/CLICK (off-limits files) |

**Recorded in P3_PLAN:**
- an amendment after the §6.7 link table;
- P3-E10 amended and P3-E11 refined;
- P3-AWS2 marked "not needed".

**Defence in depth:** rewritten anchors carry `ses:no-track`, so SES can never wrap the redirect even if a set's tracking were switched on.

## 2. What was built

| Area | Path |
|---|---|
| Migration **0199** | `migrations/0199_communication_analytics.sql` (§4) |
| Link catalogue rules (pure) | `src/lib/communication-analytics/link-catalogue.ts` |
| Bot/scanner heuristics (pure) | `src/lib/communication-analytics/automation.ts` |
| Metrics, denominators, N/A, attribution model, safe CSV (pure) | `src/lib/communication-analytics/metrics.ts` |
| Send-time rewrite (pure, WP-3C pipeline) | `src/lib/communication-html/click-tracking.ts` (new); `template-pipeline.ts` (`clickTracking` option); `link-policy.ts` (`clickRewrite: "PLAN_ONLY" \| "REDIRECT"`, comment) |
| Tokens and switch | `src/lib/server/comm-tracking-token.ts`; derived-key purpose `comm_tracking_token` in `secret-locations.ts` |
| Tracking service | `src/lib/server/comm-tracking.ts` (click, open, catalogue, timeline row, touch) |
| Public routes | `src/app/t/c/[token]/route.ts`, `src/app/t/o/[token]/route.ts`, helpers in `src/lib/server/comm-tracking-http.ts` |
| Rollups, backfill, reconciliation, retention | `src/lib/server/comm-analytics-rollups.ts`, `comm-analytics-scope.ts` |
| Attribution | `src/lib/server/comm-analytics-attribution.ts` |
| Dataset registry and queries | `src/lib/server/comm-analytics-datasets.ts` |
| Dataset API | `src/app/api/communications/analytics/route.ts` (catalogue), `src/app/api/communications/analytics/[dataset]/route.ts` (JSON / CSV) |
| Report export path | `src/lib/server/exports.ts`: `comm_campaign_*` keys in `inbuiltReportRows` (CSV/XLSX/PDF exports) |
| Native check | `scripts/comm-analytics-smoke.ts` |
| Tests | `tests/comm-wp3l-tracking.test.ts`, `tests/comm-wp3l-metrics.test.ts`, `tests/comm-wp3l-routes.test.ts` |
| Setting | `deploy/vps/.env.example`: `COMM_CLICK_TRACKING` (off \| clicks \| on; default off) |
| Hardening lists | `CommunicationLinkCatalogue` added to `db-migrate-local.js` `APPEND_ONLY_TABLES`, `harden-db-roles.sql`, `check-db-roles.sql` and `db-restricted-login-smoke.ts` |
| WP-3I items | `communication-campaign-followups.ts` `loadVariantTallies`, `ab-test.ts` `CONVERSION_METRIC_AVAILABLE`, two assertions in `tests/comm-campaign-ab.test.ts` (§9) |
| Plan | `docs/communications-p3/P3_PLAN.md`: the amendments in §1 |

## 3. Tracking

### 3.1 Send-time rewrite (WP-3C's delivery pipeline)

`prepareEmailForDelivery({ ..., clickTracking })` takes an optional hook. With it, after the link policy and the variables, `applyClickTracking` rewrites each anchor the **MARKETING** plan marked `TRACKED` to `https://<APP_URL>/t/c/<token>`. The token carries the exact personalised destination, UTM included. The anchor gets `ses:no-track`. When the plan tracks opens, a 1×1 pixel `…/t/o/<token>` is added before `</body>`.

**Never rewritten:**
- any link of auth, system, transactional or business mail;
- unsubscribe and preference links;
- `mailto:` and `tel:`;
- author "don't track" links;
- every link when the campaign turned tracking off;
- a non-http(s) URL, or one longer than 2,000 characters.

**Safety and bookkeeping:**
- If the plan and the HTML disagree (anchor count), nothing is changed.
- The preview never rewrites.
- `htmlHash` covers the rewritten HTML, which is what the snapshot stores. The WP-L history modal strips every URL, so it never fires tracking.

### 3.2 Tokens (`comm-tracking-token.ts`)

**Format:**
- click: `c1.<keyId>.<b64url(iv‖AES-256-GCM‖tag)>`, payload `{tenant, message, link key, destination, issued}`;
- open: `o1.…`, payload `{tenant, message, issued}`.

**Properties:**
- Encrypted, so no id, URL or address is readable.
- The AAD binds the kind and key id, so a click token is refused as an open token.
- The key is derived from the G5 keyring with the purpose label `comm_tracking_token` (registered as a derived key, not a stored-secret purpose).
- Rotation works like preference tokens.
- Tokens issued in the future are refused.

**`buildClickTrackingHook({ tenantId, messageId, baseUrl })`** returns `null` while `COMM_CLICK_TRACKING` is `off` (the default). `clicks` rewrites links only; `on` adds the pixel too. Tokens already in sent mail keep working whatever the switch says.

### 3.3 `GET /t/c/<token>` and `GET /t/o/<token>`

**Click:**
1. Open the token. A bad token gets a plain 404 page with a strict CSP and no database work.
2. In the token's workspace (`analyticsTenantScope`: the restricted runtime login under `ENFORCE_TENANT_RLS=true`), the message must exist, be a `COMM_SERVICE` email and be **MARKETING**.
3. Build the link catalogue if it is missing. It is append-only and deterministic, from the same template inputs as `comm-send-intent.ts` `loadContent`, keyed by campaign version + variant, or by template outside a campaign.
4. The token's link must be catalogued `TRACKED`, and the destination's scheme, host, port and path must equal the catalogued `redirectBase`. Otherwise: 404 and **no redirect**. A leaked key still can't create an open redirect.
5. Heuristics (§3.4). **HEAD** gets the redirect and records nothing.
6. One transaction does all of the following:
   - **idempotent event:** a unique dedupe key per (message, kind, link, client hash, 10-second slot), plus a look at the previous slot's key, so a repeat seconds apart never counts twice;
   - a **PROVIDER CLICK row** in `CommunicationMessageEvent`, keyed by the event (§9);
   - a **link-burst** check: 3 or more different links within 5 seconds flag the whole burst and remove its touches;
   - the cohort bucket marked dirty;
   - for a human-like click on a campaign email linked to a lead (or an opportunity's lead), one `MarketingAttributionTouch` with `COMMUNICATION_CLICK`, the new `messageId`/`campaignId`/`runId`/`trackingEventId` columns and metadata `{variantKey, linkKey, model}`.
7. **302** to exactly the destination. Headers: `no-store`, `Referrer-Policy: no-referrer`, `noindex`.

**Other outcomes:**
- Database trouble: 503 page, never a redirect.
- Rate limits (per IP 600/min, per token-hash 60/min): 429. Without Redis, the shared limiter allows everything.

**Open:** always the same GIF, whatever the token. A valid marketing token records at most one open per client per minute, with a timeline OPEN row. HEAD records nothing.

**Stored per event:** no IP address, no user-agent string and no address. The client hash is used only inside the dedupe key.

**Routing:** `/t/` is outside `src/proxy.ts`'s matcher, so it needs no session or CSRF exemption.

### 3.4 Heuristics (labelled, never "verified")

**Flagged as automated:**
- `SCANNER_USER_AGENT`: security scanners, HTTP libraries, headless browsers, link previews;
- `NO_USER_AGENT`;
- `PREFETCH`: `Purpose`, `Sec-Purpose` or `X-Moz` headers;
- `HEAD_REQUEST`;
- `FAST_AFTER_SEND`: under 10 seconds after acceptance;
- `LINK_BURST`.

**How flagged events count:**
- They stay in totals.
- They are excluded from "human-like" counts and from attribution.
- Opens through image proxies are labelled `IMAGE_PROXY` and **not** flagged (opens are estimates anyway).

## 4. Migration 0199

It is additive and idempotent, uses one transaction (`lock_timeout` 5 s, `statement_timeout` 120 s), works as the non-superuser owner, and creates no role.

| Object | Notes |
|---|---|
| `CommunicationMessageDimension` | One **immutable** snapshot per `COMM_SERVICE` email. Columns: cohort instant, category, entry point, campaign, version, run, run kind, **parent run**, variant **A–E**, template, sender, domain, record, attribution lead, owner, team, click/open tracking flags, metric version. Composite FK to the outbox with cascade. An UPDATE trigger refuses changes; DELETE is allowed for retention |
| `CommunicationLinkCatalogue` | **APPEND-ONLY:** a trigger refuses UPDATE, and refuses DELETE while the workspace exists. Holds the link key, kind, label, sanitized URL (no query values, never a token value), `redirectBase` and decision. A check forces "tracked ⇔ redirect target ⇔ decision TRACKED ⇔ kind web", so an unsubscribe link can never be a target. Added to **all four hardening lists**; UPDATE, DELETE and TRUNCATE are revoked from every non-owner grantee |
| `CommunicationTrackingEvent` | Raw events, kept 90 days: unique `(tenant, dedupeKey)`, reason allow-list, "flag ⇔ reasons", "click ⇔ link". Composite FK to the outbox |
| `CommunicationRollupHourly` / `Daily` | Cohort rollups. Hourly is by UTC hour; daily is by workspace-local date plus `timeZone`. There are MESSAGE rows and LINK rows. Each row has a dimension hash, the metric version, 27 counts (delivery, engagement and credits) and `refreshedAt`. Count sanity checks |
| `CommunicationRollupDirty` | Buckets waiting for recompute |
| `CommunicationRollupReconciliation` | Mismatches found (and repaired) |
| `CommunicationAnalyticsState` | Platform job state (no tenant). RLS on with no policy, so the runtime login reads nothing |
| `MarketingAttributionTouch` | New nullable `messageId`, `campaignId`, `runId`, `trackingEventId` (unique per workspace), plus two indexes |

**RLS:** `tenant_scope`, **enabled and forced**, on every tenant table.

**Grants:**
- `crm_app` gets full DML, except SELECT/INSERT only on the catalogue;
- nothing to `comm_service`;
- nothing to PUBLIC.

**Order:** proven applied **before WP-3I's 0200** in the same upgrade. 0199 has no dependency on 0200, and the reverse is also true.

## 5. Rollups, backfill, reconciliation (refines P3-E11)

**Cohorts.** Every count belongs to the message's **send time**:
- the hourly bucket is its UTC hour;
- the daily bucket is its local date in the workspace's zone (Asia/Kolkata +5:30 was exercised).

Unique counts therefore add up across buckets, and every rate divides one cohort by itself.

**Recompute whole, idempotent by construction.** A dirty bucket is recomputed from the sources (outbox state, credit reservation, dimension snapshot, raw events) in one transaction:
1. take an advisory lock on the bucket and its local day;
2. lock the dirty mark (a click committing meanwhile re-marks the bucket afterwards);
3. delete the bucket's rows, insert the fresh ones, and clear the mark.

Replays, duplicate marks and concurrent workers can't double count. Backfill and repair use the same path.

**Incremental.**
- The tracking endpoints mark their bucket in the event's own transaction.
- `markChangedMessages` scans `COMM_SERVICE` outbox rows by a keyset cursor on `(updatedAt, id)`, using the existing `comm_updated` index. When it is caught up, it keeps a 5-minute overlap. It snapshots missing dimensions and marks their buckets.

**Frozen buckets.** Buckets older than 85 days (raw retention minus 5) are never recomputed or "repaired", and their stale marks are dropped. Aggregates outlive raw events, for 2 years.

**Backfill.** `backfillCommunicationRollups({ from, to, tenantId? })`: snapshot missing dimensions, mark every non-frozen hour that has messages, then recompute.

**Reconciliation.** `reconcileCommunicationRollups({ days: 3 })` covers every hour with messages or stored rows:
- it computes the expected rows and diffs them per metric (pure `diffBucketRows`);
- it records mismatches in `CommunicationRollupReconciliation`;
- it recomputes the bucket.

**Retention.** `processCommunicationAnalyticsRetention` deletes in batches, cross-tenant, as a deliberate system path:
- raw tracking events after **90 days**;
- hourly and daily rollups, dimension snapshots, reconciliation rows and `COMMUNICATION_CLICK` touches after **2 years**.

The catalogue is reference data and is kept. Timeline rows follow WP-L's own 2-year retention.

## 6. Datasets, reports and exports

**Registry:** `DATASETS` in `comm-analytics-datasets.ts`:

| Key | Content |
|---|---|
| `comm_campaign_summary` | Per campaign: delivery, bounce, complaint, open (estimate), click and human-like click counts and rates; credits used; attributed conversions |
| `comm_campaign_runs` | Per run: kind, **parent run**, status, **A/B stage** (latest `VARIANTS_ASSIGNED` / `AWAITING_WINNER` / `WINNER_SELECTED` / `MATERIALIZED`), **winner and method** (`reasons.winner`), times. **Eligible, held (A/B holdout), dispatched and accepted are separate denominators**, never a funnel. Plus delivery, engagement and attribution |
| `comm_campaign_variants` | Per **run** and variant: assigned recipients and a **comparison label**. Only a test run's variants are "compare these variants"; a REMAINDER is "winner only: not a comparison", and a RESEND is "not a comparison". Plus metrics and attributed conversions |
| `comm_campaign_links` | Per campaign, version, variant and link: label and sanitized URL from the catalogue; total, unique, human-like and automated clicks; attributed conversions |
| `comm_campaign_financial` | **Tenant Admin only.** Credits reserved, held, captured and released, plus the estimated cost **from the P2 ledger itself** (per price version, never rounded per message) |
| `comm_campaign_attribution` | Conversions credited by run, variant and link: leads converted, opportunities created and won, won value, and the model text |

**Access:**
- An email campaign right (Manage or Approve) with the feature key on and MARKETING enabled, the same rule as reading a campaign.
- Financial also needs a Tenant Admin.
- Partners are refused.
- Tenant scope comes from the transaction (row security under RLS) plus an explicit predicate in every statement.
- Datasets are aggregates only: no address, raw event, token or personalised URL.

**Meta on every result:**
- the time zone and the range;
- the cohort definition and the metric version;
- **freshness**: last refresh, pending buckets, oldest pending, retention days, and a note if days were counted in an older zone;
- caveats (opens are estimates, the scanner caveat, the cohort, "Attributed, not caused", and estimated amounts);
- the N/A rule (null means not measured, never 0);
- the denominators;
- the attribution model and window.

**API:** `GET /api/communications/analytics/<key>?from&to&campaignId&runId&windowDays&format=json|csv`, plus `GET /api/communications/analytics` (the catalogue).

**CSV:**
- every cell, headers and notes included, goes through `csv-safe.ts` `csvQuotedCell`;
- N/A is written as "N/A" and the caveats as notes;
- exports are audited (`EXPORT` / `COMMUNICATION_ANALYTICS`) and rate-limited (30 per hour per user).

**Existing export path:** `exports.ts` routes `comm_campaign_*` keys (CSV, XLSX and PDF through `toCsv`, which neutralises formulas).

**Scope split:** WP-M owns the workspace-level email reports (`reports/inbuilt/email/[dataset]`); these datasets are campaign analytics only.

## 7. Attribution: `LAST_ELIGIBLE_COMMUNICATION_CLICK` v1 (Q15)

**Outcomes** (input P3-I3, as the CRM defines conversion):
- a lead's status moving into a **CONVERTED-category** status (`AuditLog` diff, through `crm_lead_status_category`);
- an opportunity created from a lead (the existing `CONVERSION` touch);
- an opportunity moved to a **won** stage (`OpportunityStageHistory` → `isWon`).

**Model:**
- Distinct conversion ids.
- Credited to the **latest COMMUNICATION_CLICK touch of the same lead within 7 days before** the conversion.
- Touches exist only for human-like campaign clicks. Opens and deliveries never count.
- `windowDays` 1–30 per request (default 7). There is no stored per-tenant setting.
- Value = won opportunity amount in the workspace currency. Opportunities have no currency column.

**Labelling:** every metric and column says "attributed, not caused", and the model text is shown.

**Existing reports:** the eight existing explorer models are unchanged. No new CONVERSION touches are written, so existing conversion counts are unchanged.

## 8. Job entries (not registered, by instruction)

`src/lib/server/job-registry.ts`:

```ts
  // Communications P3 WP-3L: dimension snapshots + incremental cohort rollups (dirty buckets recomputed whole).
  "communications.analyticsRollups": {
    name: "communications.analyticsRollups", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Snapshots message dimensions and recomputes dirty email analytics cohort buckets (hourly UTC, daily workspace-local) from the outbox, credit ledger and tracking events (Communications P3 WP-3L).",
  },
  // Communications P3 WP-3L: nightly rollup reconciliation (last 3 days), records and repairs mismatches.
  "communications.analyticsReconcile": {
    name: "communications.analyticsReconcile", queueClass: "operational", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Recomputes the last 3 days of email analytics buckets from the sources, records mismatches and repairs them (Communications P3 WP-3L).",
  },
  // Communications P3 WP-3L: raw tracking events 90 days; aggregates, snapshots and click touches 2 years.
  "communications.analyticsRetention": {
    name: "communications.analyticsRetention", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes raw click/open events after 90 days and analytics aggregates, dimension snapshots and click touches after 2 years (Communications P3 WP-3L).",
  },
```

`scripts/worker.ts`:

```ts
import { processCommunicationAnalytics, processCommunicationAnalyticsRetention, reconcileCommunicationRollups } from "@/lib/server/comm-analytics-rollups";
  "communications.analyticsRollups": () => processCommunicationAnalytics({ limit: 5000, maxBuckets: 500, timeBudgetMs: 50_000 }),
  "communications.analyticsReconcile": () => reconcileCommunicationRollups({ days: 3 }),
  "communications.analyticsRetention": () => processCommunicationAnalyticsRetention({ batchSize: 2000, maxBatches: 10 }),
```

**Notes:**
- `tests/job-registry.test.ts` needs +3 operational recurring jobs.
- **Backfill** is an operator call, not a recurring job: `backfillCommunicationRollups({ from, to, tenantId })`.
- All three jobs are safe on several workers at once: bucket advisory locks, idempotent recompute, upserts.

## 9. The WP-3I items (coordinator, mid-task)

1. **OPEN/CLICK rows in `CommunicationMessageEvent`.**
   - Every tracking event writes one `PROVIDER` row (`eventType` OPEN or CLICK) in the same transaction, with `inboxId` = the tracking event id. That makes it unique, so a replay adds nothing.
   - Automated-looking events are written too: resends count suspected automated opens as opens, the conservative choice, and they stay in totals.
   - WP-3I's resend audience and variant results therefore see real opens and clicks **once the send path passes the hook** (§10).
   - No SES OPEN/CLICK ingestion is needed: SES tracking stays off.
2. **Per-variant conversions.**
   - `loadVariantTallies` now fills `conversions` from `attributedConversionsByVariantForRun`: distinct conversions from the run's creation to `until`, credited only when the last eligible click is on that run's email.
   - `CONVERSION_METRIC_AVAILABLE = true`.
   - Two WP-3I unit assertions were updated to the new truth: the conversion rule can now pick, while a tally whose conversions are null stays `METRIC_UNAVAILABLE`; and `AB_RULE_METRIC_UNAVAILABLE` is no longer raised.
3. **Dimensions.**
   - Variant keys **A–E** in the dimension and catalogue checks.
   - `runKind` and **`parentRunId`** in the snapshot.
   - The runs dataset shows kind, parent, **held** A/B rows, the latest A/B run-history stage and the winner.
   - The variants dataset groups **per run** and labels only test runs as comparable.
   - Recipient bucket and variant are read for `assigned`. Held rows (`status = HELD`, NULL variant) are counted in `held`.
4. **Numbering:** this migration is `0199_communication_analytics.sql`. The native check applies **0199 then 0200** in one upgrade and asserts the order, plus the rerun skips for both.

## 10. Wiring that remains (off-limits file): `comm-send-intent.ts`

`render()` runs before the message id is chosen, so the hook can't be bound to the message from inside `communication-html/`. The hook point is in WP-3C's pipeline. The WP-J owner (do-not-contact agent) needs to make about 6 lines of change in phase A of `createSendIntent`:

```ts
// before render: choose the id first, then bind the tracking hook to it (marketing pipeline templates only)
const messageRef = randomUUID();
const clickTracking = marketing && content.pipeline ? buildClickTrackingHook({ tenantId, messageId: messageRef, baseUrl: deps.baseUrl() }) : null;
const rendered = render(content, variableValues(...), links, marketing, input.category, postalAddress, campaignLinks, clickTracking);
// ...and drop the later `const messageRef = randomUUID();`
// in render(): pass `clickTracking` into prepareEmailForDelivery({ ..., clickTracking })
```

Then set `COMM_CLICK_TRACKING=clicks` (or `on` for the pixel). Until both happen:
- no link is rewritten;
- the dimension tracking flags are false, so open and click rates show **N/A**;
- conversions are 0 for lack of click touches.

## 11. Tests and evidence (Node from the given `PATH`; logs `p3l-*.log` in the session scratchpad)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 28 changed or new files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (`COMM_CLICK_TRACKING` documented) |
| WP-3L tests (tracking 12, metrics 12, routes 13) | **37/37** |
| Focused set: WP-3L, `log-redaction-guard`, communication-html/template suites, `comm-wph-token`, migrate runner, harden script, reputation migration, admin-only/legacy routes, no-bare-fetch, all `comm-campaign-*` (incl. WP-3I's A/B), `export-*`, `comm-wpl-*` | **41 files, 642/642** |
| Full `npx vitest run` | 6,962 passed, 67 skipped, **3 failed, none in WP-3L code**: `module-gate-audit` flags WP-M's new `reports/inbuilt/email/[dataset]` route; `provider-secrets-at-rest` ×2 is the known legacy `communications.ts` failure |
| **`scripts/comm-analytics-smoke.ts`** on disposable PG16 (`unix_socket_directories=''`, 127.0.0.1:55751, then :55752 after the WP-3I changes) | **PASS ×2** after the final change (`p3l-smoke-10.log`, `p3l-smoke-11.log`). No password in any log; DB/role leftovers 0:0; cluster deleted |
| `scripts/db-restricted-login-smoke.ts` (with the catalogue in its append-only list) | PASS |

**What the native check proves (both `ENFORCE_TENANT_RLS` modes):**

1. **Migrations.**
   - The chain below 0199 was bootstrapped by a superuser app login with explicit, asserted URLs (loopback, the cluster's port, the generated database), then hardened.
   - **0199 and then 0200** were applied by the **non-superuser owner**, in order.
   - Still **HARDENED**, with checks **14, 15 and 20** ok.
   - Reruns skipped both. The 0199 body re-runs as the owner.
2. **Database rules** (restricted runtime login):
   - RLS hides the other workspace's catalogue, events, snapshots and marks, and refuses writes to them;
   - the runtime reads nothing of the platform state;
   - snapshots are immutable, and variant E is accepted while F is refused;
   - event shape checks;
   - the catalogue is append-only, even for the owner, and an unsubscribe link can never be a target;
   - privileges: the app login has SELECT/INSERT only on the catalogue and DML elsewhere; FORCE RLS everywhere; nothing for PUBLIC.
3. **Pipeline.**
   - Real tokens from `prepareEmailForDelivery` with the hook: 3 tracked buttons rewritten plus the pixel.
   - Unsubscribe and preference links are untouched.
   - Transactional mail is never rewritten.
   - No ids or URL in the tokens.
4. **Clicks and opens.**
   - The redirect goes to the exact catalogued destination with UTM.
   - Repeats are one event.
   - The scanner is flagged with no touch.
   - A three-link burst is flagged whole, and its touches are removed.
   - An open repeat is a DUPLICATE; the image proxy is counted.
   - **Every event is a PROVIDER OPEN/CLICK timeline row.**
   - Touches exist only for human clicks.
5. **Route.**
   - 302 to exactly the catalogued URL.
   - 404 with no Location for: another host, an untracked (unsubscribe) link, another workspace's message, transactional mail, and a tampered token.
   - HEAD recorded nothing.
6. **Rollups.**
   - Hourly and daily totals equal an **independent count** of the outbox, the raw events and the credit ledger: 7 messages, 6 accepted, 5 delivered, 1 bounced, 1 cancelled; opens 2/2; clicks 7 total / 4 unique / 3 human / 2 human-unique / 4 automated; credits 6 captured / 1 released.
   - Link rollups are correct.
   - Dimension snapshots: one per message, with the transactional one untracked.
7. **Idempotency.**
   - The job again, a replayed click and all buckets re-marked: **byte-identical** rollups.
   - **Backfill** after wiping rebuilds the same buckets.
   - **Reconciliation** finds two tampered metrics, records them, repairs them, and a clean rerun finds none.
8. **Attribution.**
   - 7 days: L1's lead conversion and won deal (value 25,000) are credited to its last human click (link-2).
   - The scanner-only lead, the burst lead, the lead with a 9-day-old click and the unclicked lead are not credited.
   - 30 days adds the 9-day-old click.
   - The label and model text are present.
   - WP-3I's `loadVariantTallies` returns dispatched 6, delivered 5, opens 2, clicks 4, **conversions 2**.
9. **Datasets.**
   - Summary values and rates.
   - Runs: eligible / held / dispatched / accepted, kind and parent.
   - Variants per run.
   - Links: catalogue labels and sanitized URLs.
   - Financial: from the ledger, 21 paise for 6 credits at 3,500 per 1,000.
   - CSV neutralises the formula-shaped campaign name.
   - Permissions: no right is refused; the Approve right reads; financial is admin-only.
   - **Two-workspace isolation**: B sees only its campaign, gets nothing for A's id and no cross-workspace attribution; RLS hides A's events from B's scope in restricted mode.
10. **Retention.** A 100-day-old event and an 800-day-old aggregate are removed; recent data stays.

**Unit and route tests cover:**
- token tamper: every character, key swap, kind swap, truncation, another key, junk, the future;
- no open redirect: 11 hostile URL shapes and forged tokens;
- bot filtering and dedupe windows;
- idempotent click recording, bursts, HEAD, 503 and 429;
- the pixel answering the same GIF whatever happens;
- rewrite never on non-marketing mail, tracking off, or a plan mismatch;
- rates and N/A;
- attribution window edges, automated and non-campaign exclusion, ties;
- the reconciliation diff;
- CSV formula injection (`=`, `+`, `-`, `@`, tab; headers and notes);
- dataset permissions, validation and audit.

## 12. Limits and follow-ups

- **Activation** needs the `comm-send-intent.ts` change (§10) and `COMM_CLICK_TRACKING`. The plan's "tenant tracking setting" isn't a separate tenant switch: tracking follows Q7 per campaign (`trackingMode`) plus the platform switch.
- **Dimension snapshot timing:**
  - it is taken by the job within about a minute of the outbox write, not inside WP-J's transaction C, so the "owner at send" is the owner at snapshot time;
  - the tracking flags reflect the switch at snapshot time, or any recorded event.
  - WP-J could write the snapshot in transaction C later (`snapshotMessageDimensions` takes a transaction).
- **Plain-text parts** aren't rewritten (as with UTM in WP-3C).
- **Unsubscribe rate:** N/A, because unsubscribes are not attributable per message yet.
- **Feature keys** `COMMUNICATIONS_ADVANCED_ANALYTICS` / `COMMUNICATIONS_ATTRIBUTION` (plan §9) were not created. Access follows the campaign rights; adding the keys touches the WP-A registry.
- **Scheduled reports:** `report-schedules-postgres.ts` `FILE_EXPORTABLE_REPORT_KEYS` was not extended, to avoid colliding with WP-M. Dashboards and UI are WP-3O.
- **Lead conversions** come from `AuditLog` status diffs. Writers that bypass the audit log are not counted.
- **Link catalogue** is built lazily at the first click (or when needed). WP-3A/3H could build it at version freeze (`ensureLinkCatalogue`).
- **Old mail:** a link whose message was deleted (after the 2-year history) answers 404. Keep retired keyring keys while links must work.
- **Timeline:** WP-L's activity "latest event" isn't recomputed for tracking rows; it is recomputed on the message's next status sync. Durable engagement triggers are WP-3N.
- **Variant E** in the send intent's own pattern is WP-J's (WP-3I report). The analytics tables already accept E.
- **Manual checks still needed:** the redirect and pixel through a real mail client and corporate scanners, and the tracking domain's reputation, before customer campaigns. Privacy-notice wording (P3-I5/I6) is open.
- **Records:** the LEDGER and HANDOFF were not updated, per the brief. **Suggested TRACEABILITY:**
  - D10: implemented locally;
  - T23: tested locally (fixture-applied on disposable PG16);
  - T10 link policy: extended.
