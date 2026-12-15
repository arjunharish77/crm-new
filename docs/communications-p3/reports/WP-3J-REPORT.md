# P3 WP-3J: email routing rules (report)

**Date:** 14 December 2026. **Scope:** P3_PLAN §5 WP-3J, §6.14, §7 M3-5; spec §14 "Routing"; P2 WP-G resolver.

**State:**
- **Implemented and tested locally**: unit tests, route/service tests, and a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- Nothing sends. No git write, no `npm install`, no AWS, VPS or Docker. `apps/unnatividya` was not touched, and no off-limits file was edited (LEDGER/HANDOFF, `communication-html/**`, analytics, automations/journeys, imports, `apps/communications/**`, `packages/communication-contracts/**`, `job-registry.ts`, `scripts/worker.ts`).
- **Coordinator addition, done separately:** the WP-3L click-tracking hook in `comm-send-intent.ts` (§6).

## 1. How a sender is chosen now

In `resolve.ts` the function is `resolveSenderWithRouting`, and its server form is `resolveSenderWithRoutingNow`. The order is:

1. **An explicitly chosen sender** wins if this actor may use it now. If the choice is refused, the refusal is returned as it is: the resolver never tries a rule or the default instead.
2. **Otherwise the first ACTIVE rule**, in priority order (ties broken by id), whose categories include the message's category and whose conditions match.
   - The rule's sender must pass every WP-G check at resolve time: status, permission for this actor, category, verified undrifted domain and SES tenant, and Reply-To.
   - A rule sender this actor may not use gives `SENDER_REQUIRED` with reason `RULE_SENDER_NOT_PERMITTED`.
   - A drifted domain gives `DOMAIN_UNVERIFIED`. Any other WP-G refusal returns its own code.
   - In every case the send is blocked. It **never** falls through to a later rule or to the default.
3. **Otherwise the permitted default** for the category (WP-G).
4. **Otherwise `SENDER_REQUIRED`** ("Choose a sender…").

**Several recipients** (a bulk send or a campaign chunk): each recipient's record is evaluated. If the recipients land on different rules, or some on a rule and some on none, the send is refused with the new code `SENDER_ROUTING_AMBIGUOUS` (409: "These recipients match different routing rules. Choose a sender, or send to them separately."). Senders are never silently mixed within one intent.

**Conditions** use the CRM's own shape (`{conditions, conditionLogic}` from `ConditionBuilder`) and the CRM's own matcher (`automationConditionMatches` in `crm.ts`). The matcher is loaded lazily, and only when a rule exists.
- Conditions may only use the fields in `ROUTING_FIELDS`:
  - message: entry point, campaign, workflow, purpose key;
  - record owner: id, team, the team's department (used as the business unit), role;
  - lead: source, status, company, email, tags, score;
  - opportunity: stage, type, priority, amount.
- The matcher receives a view containing only those fields.
- Category is a rule-level field (1–3 categories, which must all be allowed by the rule's sender), not a condition.

**Stored on each message** (`CommunicationOutbox`):
- `routingReason`: `EXPLICIT_CHOICE`, `RULE_MATCHED`, `DEFAULT_NO_RULES` or `DEFAULT_NO_MATCH`;
- `routingRuleId` and `routingRuleVersion`, when a rule chose the sender.

**The claim** (`comm-rows.ts tenantEligibility`) already re-checks the stored sender as an explicit choice, so rule-routed rows are re-validated at claim with no change there.

## 2. Files

### New
- `migrations/0201_communication_routing_rules.sql`
- `src/lib/communication-senders/routing.ts`: pure and browser-safe. It holds:
  - the field list, validation, evaluation and the per-rule trace;
  - reasons and audit names;
  - **channel hooks** (`ROUTING_CHANNELS`, `ROUTING_CHANNEL_HOOKS`: WhatsApp/SMS disabled; `RoutingFallbackPolicy`; `ChannelStrategy` with only `EMAIL` enabled).
- `src/lib/server/comm-routing-rules.ts`: the Tenant Admin service (list, create, update, archive, reorder, versions, preview).
- `src/lib/server/comm-routing-http.ts`: error mapping.
- **Routes**, all requiring Tenant Admin, with the WP-A `communication.sender.manage` gate applied inside the service:
  - `src/app/api/communications/routing-rules/route.ts`: GET, POST;
  - `.../[id]/route.ts`: PATCH (with `expectedVersion`), DELETE (archive);
  - `.../[id]/versions/route.ts`: GET;
  - `.../order/route.ts`: PUT;
  - `.../preview/route.ts`: POST.
- **UI:**
  - `src/app/dashboard/settings/messaging/email-routing/page.tsx`;
  - `src/components/communications/routing/{rule-form.tsx,types.ts}`. The form uses the existing `ConditionBuilder` and `CategoryCheckboxes`.
- **Tests:**
  - `tests/comm-wp3j-routing-rules.test.ts` (20);
  - `tests/comm-wp3j-routing-routes.test.ts` (11);
  - `tests/comm-send-intent-click-tracking.test.ts` (5, WP-3L wiring).
- **Native check:** `scripts/comm-routing-rules-smoke.ts`.

### Edited
- **`src/lib/communication-senders/resolve.ts`:**
  - the `RULE` route;
  - the optional `routing` input;
  - `resolveSenderWithRouting` returning `{ resolution, decision }`.
  - `resolveSenderForSend` is unchanged in signature and result shape: without `routing` it behaves exactly as P2.
- **`src/lib/communication-senders/constants.ts`:** new refusal `SENDER_ROUTING_AMBIGUOUS`.
- **`src/lib/server/comm-senders.ts`:**
  - `resolveSenderWithRoutingNow`. `resolveSenderForSendNow` is now a wrapper with the same return shape.
  - rule, owner and campaign context loaders.
  - a `to_regclass` guard, so before 0201 there simply are no rules.
  - `currentSenderGate()`.
  - `archiveSender` now turns off the ACTIVE rules that point at the archived sender. This is audited as `COMMUNICATION_ROUTING_RULES_DISABLED`, and the sender's audit row lists the rule ids.
- **`src/lib/server/comm-send-intent.ts`, routing part** (minimal; listed here as required):
  1. The `WORKFLOW` actor gains an optional `automationId`, so rules can test the workflow. `enqueueWorkflowSendIntent` is unchanged; WP-3N can pass `automationId` through `createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId, automationId }, …)`.
  2. Phase A loads each recipient's record (through the actor's record scope, the existing `loadRecord`) **before** resolving the sender. The same facts are then reused for rendering (no extra queries), and rules only ever see records the actor may use.
  3. `resolveSender` calls `resolveSenderWithRoutingNow` with the entry point, records, campaign run, automation id and purpose key.
  4. Phase C re-resolves with the same context. A changed rule id or version rolls back with `SENDER_INACTIVE`, as other sender changes already do.
  5. The outbox insert writes `routingRuleId`, `routingRuleVersion` and `routingReason`.
  6. `SEND_INTENT_STATUS.SENDER_ROUTING_AMBIGUOUS = 409`.
- **`src/lib/settings-pages.ts`:** one "Email routing" entry (Messaging group, unique `Signpost` icon, same gate as Email senders).
- **`tests/comm-sender-routes.test.ts`:** one handler line, so its in-memory database answers "no rules table" (a pre-0201 database).
- **The four hardening lists:** `CommunicationRoutingRuleVersion` was appended in `scripts/db-migrate-local.js`, `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql` and `scripts/db-restricted-login-smoke.ts`.

## 3. Migration 0201

The migration is additive and idempotent. It sets `lock_timeout` 5 s and `statement_timeout` 120 s, contains no role, password or LOGIN, and runs as the non-superuser owner.

### `CommunicationRoutingRule`
- **Columns:** tenant, channel, name, description, priority, categories, conditions (JSON shape check, ≤ 20 conditions, ≤ 16 KB), `senderId`, `fallbackPolicy`, status, version and audit columns.
- **Sender FK:** tenant-composite FK to `SenderIdentity`.
- **Priority:** `unique (tenantId, channel, priority) DEFERRABLE INITIALLY DEFERRED`, so a reorder can swap priorities in one transaction. An archived rule has priority NULL.
- **Hooks:** the channel accepts `EMAIL/WHATSAPP/SMS` and fallback accepts `NONE/CONFIRMED_FAILURE`. Two named P3 constraints (`_p3_email_only`, `_p3_no_fallback`) pin them to EMAIL and NONE until P5 drops those constraints.
- **Trigger `comm_routing_rule_guard`:**
  - sets the version to 1 on insert and adds exactly 1 on every content change; the client can never set it;
  - id, workspace, channel and creation fields are immutable;
  - ARCHIVED is final;
  - an ACTIVE rule needs a live SHARED sender of its own workspace;
  - DELETE is refused (`ROUTING_RULE_ARCHIVE_ONLY`) unless the workspace itself is being removed.
- **After trigger:** writes the version row in the same statement.

### `CommunicationRoutingRuleVersion` (append-only)
- Each row holds the full rule as of that version.
- The trigger refuses UPDATE, and refuses DELETE while the rule exists.
- The table is in all four hardening lists.

### Outbox and campaign versions
- **`CommunicationOutbox`:** the three routing columns, a check constraint (`NOT VALID`, as 0186/0200) and a partial index.
- **`MarketingCampaignVersion`:** a `channelStrategy` column, default `EMAIL`, with a values check and a P3 EMAIL-only check (the hook).

### Row security and grants
- Both new tables have RLS **enabled and forced**, with the `tenant_scope` policy.
- PUBLIC gets nothing.
- `crm_app` gets SELECT/INSERT/UPDATE on rules and SELECT/INSERT on versions; UPDATE/DELETE/TRUNCATE are revoked on versions.
- `comm_service` gets nothing.
- **Release:** apply 0201 before the CRM image that writes the outbox routing columns.

## 4. Tenant Admin UI and API

**Settings › Messaging & AI › Email routing** shows:
- the four-step order in plain words, with the current defaults;
- the ordered rule list, with:
  - up/down buttons (keyboard and labelled);
  - on/off, edit and archive;
  - **History** (all versions);
  - a warning badge when a rule's sender would block sends (turned off, archived, domain not ready);
- an add/edit form. It offers only senders that allow every chosen category, uses the CRM `ConditionBuilder` with workspace lists (people, teams, roles, campaigns, workflows), and has a "Test before saving" button for unsaved rules;
- **Test a message**: choose the kind of message, entry point, a sample lead or opportunity id, who is sending (me, another person, a workflow, the API) and an optional chosen sender. The test runs the **real** resolver and shows the result, the reason and a per-rule trace. Nothing is written.

**API behaviour:**
- Writes take an advisory lock per workspace.
- Updates need `expectedVersion`; a stale one is refused 409 `RULE_CHANGED`.
- Unknown keys are refused: version, priority, tenant and fallback policy are never taken from the client.
- Another workspace's id gives 404.
- Every write adds exactly one `AuditLog` row in the same transaction (`COMMUNICATION_ROUTING_RULE_CREATED`/`_UPDATED`/`_ARCHIVED`, `COMMUNICATION_ROUTING_RULES_REORDERED`). A no-op update writes nothing.

## 5. Evidence (14 December 2026)

Logs are `p3j-*.log` in the session scratchpad.

| Check | Result |
|---|---|
| `tests/comm-wp3j-routing-rules.test.ts`: ordering, first match, categories, owner, business unit, entry point, campaign and workflow conditions, split recipients, explicit wins, refused explicit with no fallback, unpermitted rule sender, drifted or paused domain on the rule's sender, default, no rule ⇒ `SENDER_REQUIRED`, P2 shape unchanged, trace, hooks | 20/20 |
| `tests/comm-wp3j-routing-routes.test.ts`: admin only and gate, versioning, `expectedVersion`, reorder, archive final, sender checks, unknown keys, 404s, audit, preview | 11/11 |
| `tests/comm-send-intent-click-tracking.test.ts` (WP-3L) | 5/5 |
| Focused set of 26 files: WP-G, WP-J, WP-N, WP-3F/3I/3L, harden script, migration runner, settings/legacy routes, `log-redaction-guard` | **259/259** |
| Full vitest | 7,127 pass / **2 fail**, both in `tests/provider-secrets-at-rest.test.ts` (legacy `communications.ts` provider upsert, not touched; already listed as failing in LEDGER P3-11) |
| `npx tsc --noEmit -p .` | No errors in WP-3J files. The remaining errors are in other agents' in-progress files: `comm-email-reports.ts` (WP-3L) and `tests/automation-engagement-rules.test.ts` (WP-3N) |
| eslint on every changed or new file | clean |
| `npm run lint:crm` | pass |
| `npm run env:check` | pass (no new setting) |
| Native `scripts/comm-routing-rules-smoke.ts` | **PASS** (run 4; runs 1–3 failed on harness issues: a tsx socket path, the check-20 line match, collation order of the audit assertion) |
| `scripts/db-restricted-login-smoke.ts` on the same cluster (full chain incl. other agents' 0202/0203) | **PASS** (HARDENED, idempotent, rollback and re-harden) |

### Native check
**Cluster:**
- PostgreSQL 16.14 from `/opt/homebrew/opt/postgresql@16/bin`;
- data in `…/scratchpad/p3j-pg`;
- port 55771, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`.
- The script refuses non-loopback addresses and ports outside 55770–55779, and asserts every migration URL (loopback, the cluster's port, the generated database).
- The dev database was never used.

**Migration:**
- The chain below 0201 was bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, then hardened. The database was **HARDENED**.
- **0201 was applied by the non-superuser owner** (`--upgrade`). The database stayed **HARDENED, including check 20** ("ok owner keeps SELECT and UPDATE…").
- A rerun skipped 0201, and the file body re-ran as the owner without error.

**Database rules**, checked as a generated NOBYPASSRLS runtime login:
- version trigger: the client can't choose the version; it goes up by 1 per change, a no-op leaves it alone, and every version gets a row;
- the history can't be updated or deleted;
- a rule can't be deleted;
- the workspace can't be changed;
- personal senders and another workspace's sender are refused;
- RLS refuses another workspace's rows;
- the WhatsApp and fallback hooks are refused;
- only tenant categories are accepted, and the conditions shape is checked;
- a priority swap commits, and a duplicate priority is refused;
- ARCHIVED is final;
- forced RLS hides another workspace's rows, and nothing is visible without a context;
- the outbox routing check accepts and refuses the right cases;
- the campaign `channelStrategy` constraints are present;
- app-login privileges match the grants above, and PUBLIC has none.

**Service and guarded send intent** (real WP-A gate, real audit writer, real `createSendIntent` with local snapshot storage), run once with `ENFORCE_TENANT_RLS=false` (owner pool) and once with `=true` (restricted runtime pool):
- a staff user's email about their lead was routed by the "owner's business unit = Admissions" rule. Its outbox row has the rule id, version 1 and `RULE_MATCHED`;
- an admin's explicit choice won (`EXPLICIT_CHOICE`, no rule id);
- staff choosing a sender they may not use got `SENDER_NOT_PERMITTED`, with no fallback;
- no match gave the default (`DEFAULT_NO_MATCH`). Where the default is not permitted for the person, the result was `SENDER_REQUIRED`;
- after a rule update, the next message named version 2. A stale `expectedVersion` was refused;
- a workflow was routed by its `automationId`;
- a drifted domain on the rule's sender gave `DOMAIN_UNVERIFIED`, with nothing written;
- a rule whose sender the person may not use gave `SENDER_REQUIRED`, with no default;
- only accepted sends wrote rows;
- reorder, preview trace and five versions behaved as expected;
- B's admin can't see or change A's rules;
- archiving the sender turned its rule off;
- with no rule and no default the result was `SENDER_REQUIRED` (`DEFAULT_NO_RULES`);
- audit counts were exact.

**Cleanup:** generated DB/role count 0:0. The cluster was stopped and **removed**, nothing is left on 55771, and no trees or storage folders remain.

**Not run:**
- `next build`;
- a browser pass of the new page (no jsdom in the repo);
- the WP-J, WP-3F and WP-3I e2e scripts (they need the comm service and Redis). **Note:** those scripts build migration trees below a cutoff (e.g. `WPJ_MIGRATIONS_BEFORE=0192`). Because the intent now writes the routing columns, they must include 0201 (for example `WPJ_MIGRATIONS_BEFORE=0202`).

## 6. Coordinator addition: WP-3L click-tracking hook in `comm-send-intent.ts`

This is kept separate from the routing change, as WP-3L-REPORT §10 asked:
- In phase A, `messageRef = randomUUID()` is now chosen **before** rendering. The later duplicate was removed.
- `clickTracking = marketing && content.pipeline ? buildClickTrackingHook({ tenantId, messageId: messageRef, baseUrl: deps.baseUrl() }) : null`. If the hook throws on an invalid base URL, the request is refused with `LINKS_UNAVAILABLE`.
- `render(…, clickTracking)` passes it to `prepareEmailForDelivery({ …, clickTracking })`.
- Imports: `buildClickTrackingHook` from `comm-tracking-token.ts`, and the `ClickTrackingHook` type.
- The hook is inert unless `COMM_CLICK_TRACKING` is `clicks` or `on` (default `off`).
- **Tests** (`tests/comm-send-intent-click-tracking.test.ts`):
  - switch off: no link rewritten;
  - `clicks`: a marketing web link goes through `/t/c/`, while the unsubscribe and preference links stay untouched and no pixel is added;
  - the author's tracking OFF wins;
  - transactional mail is never tracked, even with a hook;
  - a source check that the hook is built only for marketing pipeline templates, bound to the id chosen before rendering.

## 7. Judgement calls (for review)
1. **A refused rule sender blocks.** It does not fall through to the next rule or the default. This mirrors "a refused explicit choice never falls back" and keeps routing predictable. A rule sender the actor can't use is reported as `SENDER_REQUIRED` (actionable: choose a sender) rather than `SENDER_NOT_PERMITTED`.
2. **Multi-recipient intents must route uniformly** (`SENDER_ROUTING_AMBIGUOUS`). Campaigns normally carry an explicit sender per variant, so this only matters for bulk sends or campaign chunks without a sender, where record-based rules disagree.
3. **Rule categories are a rule field.** The UI only offers senders allowing all of them, and the service refuses others. Removing a category from a sender later makes the rule block (`SENDER_CATEGORY_NOT_ALLOWED`), which fails closed.
4. **Business unit** is the record owner's primary team's `department`. The CRM has no business-unit entity.
5. **Rules may read hidden fields.** Routing evaluates the allowed record fields regardless of the sender's field permissions, but only records the actor may see (record scope). The only output is which sender is chosen. To limit inference, the field list is small and fixed.
6. **Archiving a sender disables its active rules** (audited), so a stale rule doesn't silently block every matching send.
7. Rule management reuses WP-A's `communication.sender.manage` action. No registry change was made.

## 8. Open / follow-ups
- **WP-3N:** pass `automationId` on the WORKFLOW actor, so workflow conditions can match from journeys and automations.
- **Campaigns:** the campaign version freezes its sender per variant. Freezing the routing decision itself (spec §14 "freeze … routing") is not done; today an unsent chunk without a sender is routed at send time.
- **UI move:** WP-3O to move the page under the Communications section (Q17), and to add a record picker for the test instead of a raw id.
- **P5:** drop `CommunicationRoutingRule_p3_email_only`, `_p3_no_fallback` and `MarketingCampaignVersion_channel_strategy_p3` when WhatsApp, fallback and channel strategies arrive.
- **D/T mapping (local scope only):** D19 (email: rule-based routing, defaults, no-rule block); T21 (email part: no fallback after a refused explicit or rule choice). Nothing beyond local scope is marked passed.
