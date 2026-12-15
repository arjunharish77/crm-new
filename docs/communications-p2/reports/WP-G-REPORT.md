# P2 WP-G: senders (report)

**Date:** 13–14 December 2026. **Scope:** P2_PLAN §5 WP-G and §7.2, migration M2-3, spec §4, §11 (sender governance) and §14 (routing). Owner decision **Q7 = shared + opt-in personal senders** (LEDGER 2026-12-13).

**State:**
- **Implemented and tested locally.** That covers unit tests, route tests, and a disposable PostgreSQL 16.14 cluster. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no npm install, no AWS, VPS or Docker use. `apps/unnatividya` was not touched, and no off-limits file was edited.
- **Nothing sends.** The Reply-To confirmation email is a hook that WP-J wires. Until then the link is shown to nobody.

## 1. Files

### New
- **Migration:** `migrations/0180_communication_senders.sql`
- **Pure, browser-safe rules** in `src/lib/communication-senders/`:
  - `constants.ts`: categories (spec §9 tenant categories `TRANSACTIONAL`, `BUSINESS_COMMUNICATION`, `MARKETING`), kinds, limits, audit action names, stable refusal codes and their messages.
  - `address.ts`: address parsing and From-name rules.
  - `resolve.ts`: **`resolveSenderForSend`**, `domainBlockReason`, `actorMayUseSender`, `replyToUsable`, `usableSenders`.
- **Server:**
  - `src/lib/server/comm-senders.ts`: the service, including `resolveSenderForSendNow` for WP-J.
  - `src/lib/server/comm-reply-to-token.ts`: the signed, expiring confirmation token.
  - `src/lib/server/comm-sender-http.ts`: error mapping.
- **API routes:**
  - `src/app/api/communications/email-senders/route.ts`: GET admin list, POST add a shared sender.
  - `.../email-senders/[id]/route.ts`: PATCH (shared sender), DELETE (archive).
  - `.../email-senders/defaults/route.ts`: PUT.
  - `.../email-senders/settings/route.ts`: PUT, the personal-sender switch.
  - `.../email-senders/available/route.ts`: GET, any internal user.
  - `.../email-senders/personal/route.ts`: POST and DELETE, the user's own sender.
  - `.../email-senders/reply-to/route.ts`: POST, request a confirmation.
  - `.../email-senders/reply-to/[id]/route.ts`: DELETE, revoke.
  - `src/app/api/public/communications/reply-to/confirm/route.ts`: POST, public.
- **UI:**
  - `src/app/dashboard/settings/messaging/email-senders/page.tsx`
  - `src/app/reply-to/confirm/page.tsx`: public.
  - `src/components/communications/senders/`: `types.ts`, `category-checkboxes.tsx`, `principal-picker.tsx`, `shared-sender-form.tsx`.
- **Tests:**
  - `tests/comm-sender-rules.test.ts`: 17 tests.
  - `tests/comm-sender-routes.test.ts`: 15 tests.
- **Native check:** `scripts/comm-sender-native-check.ts`.

### Shared registry edited (minimal)
`src/lib/settings-pages.ts` has one new "Email senders" entry (Messaging group, `gate: { feature: "communicationsEmailDomains" }`). `AtSign` was added to the icon import, because the registry test requires a unique icon per page.

The existing legacy route `src/app/api/communications/senders/route.ts` and `communications.ts` were **not** changed. See §7.

## 2. Schema (migration 0180)

The migration is additive and idempotent. It sets `lock_timeout` 5 s and `statement_timeout` 60 s. It contains no role, password or LOGIN. Both trigger functions are `SECURITY INVOKER` with a fixed `search_path`, EXECUTE is revoked from PUBLIC, and the triggers are `ENABLE ALWAYS`.

### `SenderIdentity`

The existing table gains `kind`, `domainId`, `ownerUserId`, `status`, `categories`, `replyToAddress`, `updatedBy`, `archivedAt` and `archivedBy`.

- **`kind` NULL** is a legacy B10 sender. Its behaviour is unchanged, and a CHECK keeps the new fields empty.
- **`kind` SHARED or PERSONAL** is a Communications sender:
  - email only;
  - bound to a domain through a **tenant-composite FK** to `CommunicationDomain(tenantId, id)`;
  - `providerConfigId` NULL;
  - **`isVerified` always false**: verified comes only from the domain's SES state at call time, which fixes F09 for these senders;
  - `isDefault` always false;
  - 1–3 tenant categories;
  - PERSONAL if and only if `ownerUserId` is set.
- **From name:** 1–100 characters, with no control characters (CR/LF), `< > " \ @` or bidi overrides. The address and Reply-To formats are dot-atom at an A-label domain.
- **Live-row indexes:** one live sender per (tenant, lower(address)), and one live personal sender per user. A new unique key (tenantId, id) supports the composite FKs.
- **Trigger `comm_sender_guard`:**
  - the address must be on exactly the bound domain (`SENDER_DOMAIN_MISMATCH`);
  - PERSONAL must be the owner's own live login email in the same workspace (`SENDER_NOT_OWN_ADDRESS`);
  - SHARED may not be any live workspace user's login email, compared case-insensitively (`SENDER_ADDRESS_BELONGS_TO_USER`);
  - kind, tenant, channel, address, domain and owner are immutable (`SENDER_IDENTITY_IMMUTABLE`);
  - ARCHIVED is final (`SENDER_ARCHIVED`);
  - the legacy save's "reset defaults" UPDATE stays harmless.

### New tenant tables

All four have the 0173 `tenant_scope` policy, enabled but not forced like 0173.

| Table | Content |
|---|---|
| `CommunicationSenderPermission` | ROLE, TEAM, USER or AUTOMATION (`WORKFLOW` or `API`) principals per shared sender. FK (tenantId, senderId), cascade |
| `CommunicationSenderDefault` | PK (tenant, channel=EMAIL, category). FK (tenantId, senderId) |
| `CommunicationSenderSettings` | `personalSendersEnabled`, default **false**; a missing row means OFF. `personalSenderCategories`, default TRANSACTIONAL and BUSINESS_COMMUNICATION (no marketing) |
| `CommunicationReplyToAddress` | PENDING, CONFIRMED, EXPIRED or REVOKED. `tokenHash` is the SHA-256 hex of the token and exists **only while PENDING** (CHECK). The token itself is never stored. Expiry, request count, requester, confirmed and revoked times. One live row per (tenant, lower(address)) |

Trigger `comm_sender_shared_only` makes sure permissions and defaults only ever point at a **live SHARED** sender. A personal sender can never be shared or used as a workspace default.

### Grants (restricted-login model)
- `revoke all ... from public` on the four tables.
- **Explicit DML grant to `crm_app` when the role exists.** It also receives DML through the runner's blanket grant and the owner's default privileges.
- **Explicit revoke from `comm_service`** when the role exists.
- **Restricted tenant runtime role:** after the migration, re-run the existing grant step (`scripts/db-setup-tenant-role-local.js`, or the equivalent at the hardening release) for the four new tables. That role has no fixed name, so the migration can't grant to it.

## 3. Service and routing

### `resolveSenderForSend` (pure)
WP-J calls it through `resolveSenderForSendNow(client, { tenantId, channel, category, requestedSenderId?, actor })` on its own transaction, at intent time and again in the claim.

**What is reloaded at call time:**
- the sender rows, permissions and defaults;
- **every live domain with its SES tenant state;**
- confirmed Reply-To mailboxes;
- whether a shared address has become a user's login email;
- the actor's **current** login email, role and teams, read from `User` and `TeamMember`, not from the session.

**Routing (spec §14, P2 subset; ordered rules are P3):**
1. An explicitly selected sender wins if the actor may use it now. **A refused explicit choice never falls back to the default.**
2. Otherwise the permitted default for the category is used.
3. Otherwise the result is `SENDER_REQUIRED`, with reason `NO_DEFAULT` or `DEFAULT_NOT_PERMITTED`.

**Sendable domain:** state VERIFIED, `verifiedForSending`, no drift codes, DKIM SUCCESS, MAIL FROM SUCCESS (E6), association present, SES tenant ACTIVE and sending status `ENABLED`. Anything else is **`DOMAIN_UNVERIFIED`** with a reason:
- `DOMAIN_MISSING` (removed)
- `DOMAIN_DRIFTED`
- `DOMAIN_NOT_VERIFIED`
- `DKIM_NOT_READY`
- `MAIL_FROM_NOT_READY`
- `ASSOCIATION_MISSING`
- `SES_TENANT_NOT_READY`
- `SES_TENANT_PAUSED`

**Stable refusal codes** (with messages in `constants.ts`):
- `SENDER_REQUIRED`
- `SENDER_NOT_FOUND`
- `SENDER_INACTIVE`
- `SENDER_NOT_PERMITTED`
- `SENDER_NOT_OWNER`
- `SENDER_CATEGORY_NOT_ALLOWED`
- `PERSONAL_SENDERS_DISABLED`
- `PERSONAL_SENDER_ADDRESS_CHANGED`
- `SENDER_ADDRESS_BELONGS_TO_USER`
- `DOMAIN_UNVERIFIED`
- `REPLY_TO_UNVERIFIED`
- `UNSUPPORTED_CHANNEL`
- `CATEGORY_INVALID`

**Permissions:**
- **Shared senders:** usable by tenant admins (the WP-A rule that admins pass every tenant rule), and by users who match a ROLE, TEAM or USER row. Automations need an AUTOMATION row for `WORKFLOW` or `API`. Partners are always refused.
- **Personal senders:** only the owner, never in an impersonation session, only while the switch is on, only for categories allowed for personal senders, and only while the owner's current login email still equals the address. Automations and admins are refused.

The success result carries `senderId`, `kind`, `fromName`, `fromAddress`, `replyTo`, `domainId`, `domain` and `route` (EXPLICIT or DEFAULT).

### Tenant Admin operations
- **Shared senders are created only on a sendable verified domain of the workspace.** The address is typed as local part + domain. It is checked against the live address index and against workspace users' login emails. The service checks that every principal exists in the workspace and that the Reply-To is usable now.
- Update covers name, categories, Reply-To, the permission set and ACTIVE/DISABLED. Defaults for removed categories are dropped and recorded in the audit row.
- Archive is final and removes the sender's defaults. An admin may archive someone's personal sender, which stops its use.
- Defaults and the personal-sender switch can be set.
- Writes take the same advisory lock the legacy save uses (`communication-senders:<tenant>:EMAIL`), as §7.2 requires.

### Users
- `GET available` returns **only** the senders this user may use now, plus defaults only when the user may use them. Senders they can't use are not leaked.
- A user may create a personal sender for themselves. The address is **always the session user's current login email, read on the server**; any address or owner in the request is ignored. This is refused while impersonating, for partners, while the switch is off, and when the email's domain is not sendable here.

### Reply-To confirmation
- A Reply-To on a sendable verified domain needs no confirmation (the request returns `VERIFIED_DOMAIN`).
- An outside mailbox gets a PENDING row and a token of the form `rt1.<keyId>.<tenant b64url>.<rowId>.<exp>.<32 random bytes>.<HMAC>`:
  - the HMAC uses a purpose key derived (HKDF) from a G5 keyring key named by id, so rotation keeps already-sent links valid;
  - the link expires in 72 h;
  - one new link per minute at most (429 `REPLY_TO_RESEND_TOO_SOON`);
  - 20 live mailboxes per workspace.
- The token is handed **only** to `setReplyToConfirmationHook`, after commit, as `…/reply-to/confirm#token=…`. The fragment never reaches access logs. The default hook returns `NOT_SENT`, and the API response never contains the token.
- **Confirmation:**
  - the public page posts the token only when the person presses Confirm, so a scanner's GET does nothing;
  - the route checks the MAC (constant time) and the expiry, rate-limits to 20 per 10 minutes per IP, and compares the stored hash (constant time) with the row PENDING;
  - success sets CONFIRMED and clears the hash, so the link works once;
  - a link past its stored expiry sets EXPIRED.
- The workspace id rides in the signed token, so confirmation is **fully tenant-scoped with no cross-workspace read**.
- Revoking a mailbox blocks the senders that use it (`REPLY_TO_UNVERIFIED`).

### Audit (`AuditLog`, in the same transaction as the change)
- `COMMUNICATION_SENDER_CREATED`, `_UPDATED` (before and after, including permissions) and `_ARCHIVED`
- `COMMUNICATION_SENDER_DEFAULT_CHANGED`
- `COMMUNICATION_SENDER_SETTINGS_CHANGED`
- `COMMUNICATION_PERSONAL_SENDER_CREATED` and `_ARCHIVED`
- `COMMUNICATION_REPLY_TO_REQUESTED`, `_CONFIRMED` and `_REVOKED`

The confirmation is recorded against the admin who asked, with metadata `confirmedVia: EMAIL_LINK`. Tokens and links never appear in audit rows; tests assert this.

### Database access
Every statement runs inside `withTransaction` with `app.tenant_id` set to the session's workspace. That is the restricted runtime pool when `ENFORCE_TENANT_RLS=true`. There are no owner-path or cross-tenant reads.

### WP-A gate, behind an interface (`SenderGate`, swappable for tests)
- **Manage:** `assertCommunicationAction(user, "communication.sender.manage", { client })`, which needs `COMMUNICATIONS_EMAIL` on and a workspace admin.
- **Use and listing:** `COMMUNICATIONS_EMAIL` on for an ACTIVE workspace; partners are refused.

Both use WP-A's exported `comm-gates.ts` and `registry.ts` functions without editing them. If WP-A renames these, only `wpaGate` in `comm-senders.ts` needs a change.

## 4. UI
**Settings › Messaging & AI › Email senders** is shown when the Email domains feature is visible, which today means workspace admins with domains on. The page is built from the existing primitives (PageHeader, Section, StatusBadge, EmptyState, ErrorState, useConfirm, Switch, Checkbox and native selects, as other admin pages use). Long values break, so there is no horizontal scroll on a phone.

- **Everyone:** "Senders you can use", plus their own personal sender (opt in or out).
- **Admins:**
  - shared senders with a readiness pill, edit, on/off and archive;
  - an add form, which offers verified domains only;
  - defaults per category;
  - the personal-sender switch, its categories and the list of personal senders in use;
  - outside Reply-To mailboxes: request, state and revoke. The page states plainly that the link is emailed once sending exists and is never shown.
- **Public `/reply-to/confirm`:** reads the token from the fragment, removes it from the address bar, and confirms on a button press.

## 5. Evidence (all run on 13–14 December 2026)

| Check | Result |
|---|---|
| `tests/comm-sender-rules.test.ts` + `tests/comm-sender-routes.test.ts` | **32/32 pass** |
| `tests/log-redaction-guard.test.ts`, `settings-pages-keywords`, `command-permissions`, `communication-sender-ownership`, `comm-domain-routes`, `comm-domain-rules` | pass |
| `tests/legacy-routes.test.ts` "each page has its own icon" | **fails because of another agent's entry**: "Email preferences" reuses `ShieldCheck`. My entry uses a unique icon |
| `npx tsc --noEmit -p .` | **errors only in another agent's in-progress `src/lib/communication-templates/{block-document,content,variables}.ts`**. None in WP-G files |
| eslint on every changed or new WP-G file | clean |
| `npm run lint:crm` | **fails only on two parse errors in the same `src/lib/communication-templates/*` files (not mine)** |
| `npm run env:check` | pass. No new setting: the token key comes from the existing G5 keyring |
| Native PG16 check | **PASS** (details below) |

### Native PG16 check
Logs are in the scratchpad: `wpg-native.log` and `wpg-migrate-*.log`.

**Cluster:**
- PostgreSQL 16.14 from `/opt/homebrew/opt/postgresql@16/bin`;
- data under `…/scratchpad/wpg-pg`;
- port 55541, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`.
- The dev database was never used. Every URL was asserted to be loopback, on port 55540–55549, with a database name starting `wpg_`.

**Migration phases:**
- **Phase 0:** a fresh database, `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js` with explicit `DATABASE_URL` and `DIRECT_DATABASE_URL`, and the target asserted. It ran the full chain to 0180 (applied), and a rerun skipped 0180.
  - It used a tree copy with migrations ≤ 0180, because other agents' 0181–0185 are in flight.
- **Phase 1:** bootstrap to 0179, then harden with `deploy/vps/sql/harden-db-roles.sql`. `check-db-roles.sql` reported **HARDENED**.
- **Phase 2:** **0180 applied by the non-superuser owner `crm_owner`** with `--upgrade` (NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE). The rerun skipped it, and the database was **still HARDENED**.

**Phase 3 (`scripts/comm-sender-native-check.ts`):**
- **Schema:** every constraint and trigger code above was exercised, legacy senders still save, the legacy default reset is harmless, and personal senders default OFF.
  - RLS is on, the four `tenant_scope` policies exist, `crm_app` has DML, `comm_service` and PUBLIC have nothing, and the tables are owned by `crm_owner`.
  - The functions are invoker with no PUBLIC EXECUTE, and the triggers are ENABLE ALWAYS.
- **Restricted login:** a generated NOSUPERUSER NOBYPASSRLS login was used. Two-workspace isolation held on all four tables and on `SenderIdentity`. There were no writes into another workspace (RLS and trigger), no cross-workspace domain binding, and nothing visible without a workspace context.
- **Service, run twice through the non-bypass role:**
  - `ENFORCE_TENANT_RLS=false` with `DATABASE_URL` = the restricted login;
  - `ENFORCE_TENANT_RLS=true` with `TENANT_DATABASE_URL` = the restricted login, which passes `assertRestrictedRuntimeRole`.
  - Both ran with the real WP-A gate and the real audit writer.
  - Covered:
    - create on verified, unverified and other-workspace domains;
    - a user's email refused;
    - a non-admin refused by the gate;
    - defaults and the switch;
    - a personal sender takes the login email even when the request names another address;
    - impersonation refused;
    - explicit, default and `SENDER_REQUIRED` routing;
    - `SENDER_NOT_OWNER`;
    - drift and an SES pause after setup block the send at call time, and recovery works;
    - users see only their senders;
    - B's admin can't list, update, archive, default or resolve A's sender;
    - the Reply-To flow end to end (hash only, single use, revoke blocks);
    - FEATURE_DISABLED from the gate;
    - exactly one `AuditLog` row per write, and none for refused writes.
- **Cleanup:** the generated role was dropped and the cluster was stopped and **removed** ("cluster removed: yes"). No postgres process is left on 55541.

**Not run:**
- the full vitest suite (other agents are editing shared files);
- `next build`;
- a browser pass of the new pages;
- the restricted-login release smoke (`scripts/db-restricted-login-smoke.ts`).

## 6. Deviations from P2_PLAN §7.2 / §8 (for review)
1. **Reply-To verification lives in its own table** (`CommunicationReplyToAddress`) rather than a state column on the sender. One confirmed mailbox can serve several senders, the token hash has a single home, and revocation blocks every sender that uses the mailbox. The sender keeps `replyToAddress`, and usability is derived at call time.
2. **The personal-sender switch is in its own table** (`CommunicationSenderSettings`, missing row = off). §8 M2-6 planned it inside `TenantCommunicationSettings`, which belongs to WP-J/N and doesn't exist yet. It can be folded in later.
3. **No `ACTIVE` domain state was added.** The 0173 comment said WP-G would add it. Instead, "sendable" is computed at call time from VERIFIED plus every underlying SES fact, so the provisioner projection (`projection.ts`) did not have to change. `serializeDomainSummary().sendingAvailable` stays `false` until WP-J actually sends.
4. **Workspace admins may use every shared sender.** This follows the WP-A rule. Shared senders with no permission rows are effectively admin-only.
5. **RLS is enabled, not forced**, like 0173.

## 7. Follow-ups for other packages (not done here, by design)
- **Legacy B10 path (`communications.ts`, `marketing-communications.ts`, legacy `GET/PUT /api/communications/senders`).** These files are being edited by other agents, so I left them alone.
  - Their sender lookups don't exclude `kind IS NOT NULL`.
  - A tenant admin could pick a Communications sender in the legacy composer, and B10 would send it through the tenant's own SMTP provider.
  - The database already refuses the dangerous changes: a legacy save that targets a Communications row fails on `isVerified`, `isDefault`, `providerConfigId`, or address immutability.
  - **Recommended:** add `and "kind" is null` to the legacy list, the enqueue check (communications.ts ~line 950 and marketing-communications.ts ~line 346), `getSenderForMessage`, and the legacy upsert's existing-row lookup. That is a few lines, best owned by WP-N.
- **WP-J:**
  - call `resolveSenderForSendNow` inside the intent transaction and again in the claim;
  - store `senderIdentityId` on the outbox;
  - wire `setReplyToConfirmationHook` to a SYSTEM/TRANSACTIONAL send of the confirmation email (it gets the address, URL and expiry; never log the URL);
  - add a "manage my sender" link from the composer, because non-admins don't see the settings entry today.
- **SES `REINSTATED` sending status:** `detectDrift` (domain slice) and `domainBlockReason` both treat only `ENABLED` as sendable. If REINSTATED should count as sending, change both together.
- **Restricted runtime role:** grant the four new tables to it at the hardening release, as noted in §2.
- **For coordinator awareness:** another agent's settings entry ("Email preferences") duplicates an icon (`legacy-routes.test.ts`), and `src/lib/communication-templates/*` currently fails tsc and eslint.

## 8. D/T mapping (this package only)
- **D04:** shared and personal senders with RBAC.
- **D05:** real Reply-To, with confirmation for outside mailboxes.
- **D19 (email, basic):** multiple senders, defaults, and the no-rule block.
- **T11:** spoofing: other users' addresses, impersonation, hidden fields (body tenant/owner/address ignored), two workspaces.
- **T05 (tenant part):** unverified, drifted, removed and SES-paused domains block.
- **T21 (email part):** no rule means block, and no fallback after a refused explicit choice.

No T row is marked passed beyond this local scope.
