# Tenant branding / custom subdomain handoff

Updated 14 December 2026. This covers the latest **working files**, including unrelated uncommitted work being changed by another agent. It is not a commit or deployment snapshot.

## Owner decisions and scope

The owner approved implementation after the UI review and made branding/custom domains the priority. Binding decisions:

1. Tenant logo replaces Unnatify in the signed-in workspace, tenant login pages and public CRM forms.
2. Support branded links on the canonical CRM domain **and** tenant-owned custom subdomains.
3. The intended custom address is `customdomain.unext.com`, not an apex/root `unext.com`.
4. **One custom subdomain per tenant.**
5. Preserve the existing CRM and another agent's Communications P0–P3 work. No independent Unnati Vidya changes.
6. Local implementation and isolated tests are authorised. No production deployment, live DNS changes, credential changes or Git writes were performed.

Workspace profile reflow and regional-save cleanup were also approved. Tracing refined the date finding: both backend and formatter intentionally fix day/month/year. Do not introduce a configurable date format as an assumed requirement.

## Current delivery

| Area | State |
|---|---|
| Workspace logo/name/optional compact icon editor | Implemented locally: upload, replace, remove, light/dark previews, discard, save/error feedback and revision conflict handling |
| Rendering | Shared contained-image/name fallback in workspace menu/mobile header, login, forgot/reset and saved public forms |
| Branded canonical login | Implemented: `/login?workspace=<publicKey>`; public display hint only, never tenant authentication |
| Custom-domain setup | Implemented: one hostname, unique across tenants, exact CNAME/TXT instructions, fresh DNS check and bounded pinned HTTPS identity probe |
| Host isolation | Implemented: saved mapping plus DNS proof; authenticated saved User tenant must match; foreign form/API/asset bindings rejected; legacy external integrations keep canonical URLs |
| Caddy | Updated local config: shared CRM policy snippet, private permission endpoint, on-demand TLS catch-all, canonical/website site routing preserved |
| Workspace profile | Bounded regional grid; preserved selected timezone/currency outside the shortlist; redundant dateFormat PATCH removed; display settings use server response |
| Database | Migration 0198 applied **only to a disposable PG16 fixture**; not normal development or production |
| Live custom domain | **Not activated or accepted**; requires a deployed image, real tenant DNS, certificate and browser checks |
| Whole repository release | **Blocked by concurrent workstream checks below** |

Tenant and operator instructions: [TENANT_BRANDING_AND_CUSTOM_DOMAINS.md](TENANT_BRANDING_AND_CUSTOM_DOMAINS.md). Single UI backlog: [UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md](UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md). Browser evidence: [verification.json](ui-branding-2026-12-14/verification.json).

## Implementation map

### New application files

- `src/lib/tenant-branding.ts`: client-safe types, upload limits, status labels and branded auth-link builder.
- `src/lib/server/tenant-branding-rules.ts`: hostname input, canonical/platform hosts, reserved-domain restrictions and DNS instructions.
- `src/lib/server/tenant-branding-read.ts`: tenant-scoped reads; exact public key/domain/form/asset lookups through the existing system pool; checksum-checked published rasters.
- `src/lib/server/tenant-branding-write.ts`: saved administrator rechecks, same-client AuditLog writes, revision control, sanitised private file writes and guarded cleanup, one-domain management and activation proof.
- `src/lib/server/tenant-branding-dns.ts`: bounded resolver and proof cache.
- `src/lib/server/tenant-branding-http.ts`: capped multipart/JSON input, rate limiting, private cache policy and user-safe error mapping.
- `src/lib/server/tenant-domain-host.ts`: additional custom-host boundary, saved User membership check and public-brand resolver. Existing authentication still runs in routes. Both present verified credentials (Bearer and cookie) must match the saved host tenant, covering existing helpers with different credential precedence.
- `src/lib/server/public-form-context.ts`: public form's saved tenant supplies temporary execution context; parent context is restored.
- `src/components/brand/tenant-brand.tsx`: shared brand renderer, scoped/abortable workspace loading and public loading.
- `src/app/dashboard/settings/workspace/branding/page.tsx`: settings editor and DNS wizard.
- `src/app/api/branding/route.ts`: minimal authenticated workspace display identity.
- `src/app/api/settings/branding/route.ts`: administrator GET and multipart PATCH.
- `src/app/api/settings/branding/domain/route.ts`: add/remove one custom hostname.
- `src/app/api/settings/branding/domain/verify/route.ts`: DNS/HTTPS check.
- `src/app/api/public/branding/route.ts`: host/public-key display resolver.
- `src/app/api/public/branding/health/route.ts`: HTTPS probe returns exact public key and hostname.
- `src/app/api/public/branding/[publicKey]/assets/[fileId]/route.ts`: only a currently referenced sanitised raster can be served.
- `src/app/api/internal/tenant-domains/allow/route.ts`: private Caddy certificate permission; denied when the feature is off.
- `migrations/0198_tenant_branding_domains.sql`: TenantBranding with one row/tenant, unique public key/hostname, state checks, composite tenant/file foreign keys and RLS.

### Existing files changed by this slice

- `src/proxy.ts`: retain CSRF/request IDs/sign-in redirects, add host boundary and relevant public-page matchers. Canonical traffic with custom domains disabled remains synchronous and avoids domain SQL. Unknown custom hosts fail closed, including with a cached certificate after disabling the flag.
- `src/app/dashboard/layout.tsx`: workspace branding provider around the current layout.
- `src/components/layout/NavigationDrawer.tsx`, `src/components/layout/header.tsx`: shared workspace identity and bounded menu link; generic Workspace home accessible label.
- `src/app/login/page.tsx`: public brand, branded recovery link, workspace mismatch explanation and authenticated profile check before navigation. Password/MFA/session issuance code was not changed.
- `src/app/forgot-password/page.tsx`, `src/app/reset-password/page.tsx`: same public brand, preserve the public branding hint on links back to sign-in.
- `src/components/forms/public-form-page.tsx`: saved form identity, including known closed forms; foreign/unavailable forms retain the normal unavailable shell.
- `src/app/api/public/forms/[identifier]/route.ts`, `submit/route.ts`, `progress/route.ts`: derive context from the saved form; GET includes only minimal public branding.
- `src/app/dashboard/settings/workspace/page.tsx`: reflow, date cleanup and branding link.
- `src/lib/settings-pages.ts`: discoverable Branding & domain entry; new ImageUp icon. Preserve another agent's Email setup entry and other registry changes.
- `package.json`, `package-lock.json`: declare `sharp` 0.35.5 directly (already installed through Next); isolated updater used. No shared node_modules install.
- `.env.example`, `deploy/vps/.env.example`: document `TENANT_CUSTOM_DOMAINS_ENABLED=false`.
- `deploy/vps/caddy/Caddyfile`: private ask endpoint and shared CRM listener configuration. Unnati Vidya site suffix preserved.
- `deploy/vps/README.md`: discoverable pointer to the tenant-domain setup, activation and rollback guide.
- `tests/proxy.test.ts`, `tests/proxy-and-return-path.test.ts`: await the optional asynchronous proxy and specify each fixture's canonical APP_URL.
- `tests/public-link-status.test.ts`: mock the new context/branding dependencies; preserve missing/closed public-link assertions.
- `tests/caddyfile-maintenance.test.ts`: inspect the extracted shared CRM policy snippet while retaining the maintenance/body-size assertions.

### New checks and documentation

- `scripts/tenant-branding-smoke.ts`: real local database checks, two temporary tenants, cleanup, normal/restricted execution, concurrent revision conflict, foreign file FK/public key denial and injected audit failure rollback. Requires a disposable local FILE_STORAGE_ROOT; refuses a remote database.
- `tests/tenant-branding-rules.test.ts`, `tests/tenant-branding-dns.test.ts`, `tests/tenant-branding-http.test.ts`, `tests/tenant-domain-host.test.ts`, `tests/tenant-domain-verification.test.ts`, `tests/public-form-context.test.ts`.
- This handoff, setup guide and `docs/ui-branding-2026-12-14/` evidence/screenshots.
- Consolidated UI review and all five historical audit entry points updated with the implementation status and refined date-contract finding. Phase A handoff/ledger receive a dated pointer; do not treat older audit wording as current implementation evidence.

## Database/auth/storage boundaries to preserve

- Reuse Tenant/User/Role, pg pools/transactions, RLS contexts, AuditLog, file abstraction and usage limits. No new auth system, storage driver or framework.
- The public logo is a deliberately published, raster-only derivative. PNG/JPEG/WebP input ≤2 MB; decoded pixels ≤16,777,216, dimensions ≤8192, no animated/multipage images. Re-encode metadata-free PNG, contain aspect ratio, cap output bytes. No configured antivirus; never label the placeholder as scanning.
- `TenantBranding` stores only current file references plus identity/domain metadata. Never accept an arbitrary private FileObject ID from the browser.
- Exact pre-auth system-pool readers are new permission-inventory entries. Coordinate their inclusion with the Communications security owner; do not grant its service principal CRM-table access. No system reader accepts a caller-supplied tenant ID or SQL.
- Admin authority is rechecked after acquiring the tenant lock. Required audit and branding/FileObject changes share the transaction. File writes happen before that transaction; on ambiguous failure cleanup checks for a committed row and conservatively keeps an unconfirmed private orphan.
- A fresh saved revision must match on logo saves. DNS/HTTPS completion also fences hostname, token and revision; a stale result cannot activate a replaced configuration.
- Host binding is looked up each request; DNS proof cache is bounded to 500 entries, 60 seconds positive / 5 seconds negative. Mapping removal or tenant suspension does not wait on that cache. Explicit Verify bypasses the proof cache.
- Keep APP_URL canonical. Hostnames do not choose auth scope. Session cookies are separate per origin; existing session, password, MFA, RBAC, module and record gates remain authoritative.
- Public-form page shells can render a generic unavailable state; only their same-host saved form's data/submit/progress endpoints are allowed. An authenticated session from another tenant never changes a public form's saved scope.
- Domain registry states are NONE/PENDING/DNS_VERIFIED/ACTIVE. DNS_VERIFIED is allowed to answer the bootstrap HTTPS probe so Caddy can issue the first certificate; Connected requires the exact HTTPS response. The deployment flag defaults false.
- External API keys, SCIM, provider callbacks, internal service endpoints, signed public download/report links and voice-bot service URLs retain canonical hosts. This does not add custom-domain integration endpoints or cross-domain SSO.

## Verification completed

All commands used Node 24 from `/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin/node`.

| Check | Actual result |
|---|---|
| Final focused Vitest | **14 files / 185 tests passed**: branding, host, DNS/HTTPS proof, HTTP input, context, proxy/CSRF/return path, Caddy maintenance, forms and workspace settings |
| Native smoke, normal execution | **26 checks passed** on disposable PostgreSQL 16 |
| Native smoke, restricted non-owner role with ENFORCE_TENANT_RLS=true | **27 checks passed**, including exact foreign-tenant read denial |
| Browser | **16 viewport/theme scenarios passed** (profile and branding × 320/390/768/1280 × light/dark); no document overflow; images loaded; no unlabelled main-area icon buttons; upload/save/domain add/check/cancel/remove/login/public form interactions passed |
| Browser limits | Isolated source copy and intercepted API fixtures. CSP bypass used only for Next webpack development's eval conflict with the existing production CSP. Not actual provider, production CSP, role-session or HTTPS acceptance. Later tiny source refinements keep the unavailable/closed-form branding state and bound the no-image menu fallback; do not misrepresent them as additional browser scenarios. |
| Touched-file ESLint and full `npm run lint:crm` | Passed; the temporary cross-origin navigation warning was explained/suppressed at that exact line |
| Caddy config | **Valid configuration**, downloaded Caddy v2.11.9; validation only, no Caddy listener or certificate issuance |
| Environment documentation / lockfile | Passed: 70 CRM and 30 Communications settings documented; manifest/lock match |
| Migration 0198 / current upgrade retry | 0198 applied and native checks passed; latest full migration retry passed with 199 files through 0200, only in the disposable PG16 database |
| Latest whole-repository TypeScript | Passed, after the parallel owner corrected its earlier BigInt issue |
| Refreshed isolated production build | Passed: webpack, TypeScript and static generation; no skipped checks |

Temporary files/logs are under `/private/tmp/crm-branding-20261214/`. The port-3101 test server and port-55442 disposable Postgres were stopped. Smoke fixtures removed their tenants/files; the task storage directory contained no files on the final check. No normal development database or VPS connection was used.

## Shared working-tree release blockers observed

These are **not branding acceptance failures** and were left to the active owner. They prevent a blanket ready-to-deploy claim.

1. Latest full Vitest snapshot: **547 files: 536 passed / 3 failed / 8 skipped; 7,028 tests: 6,957 passed / 4 failed / 67 skipped**. Failures:
   - `tests/legacy-routes.test.ts`: another active settings entry, **Email setup**, reuses an icon. Branding's own icon is unique.
   - `tests/module-gate-audit.test.ts`: Reports has an unchecked handler in the active analytics additions.
   - `tests/provider-secrets-at-rest.test.ts`: two existing provider upsert mock/assertion failures (`COMMUNICATION_PROVIDER_UPSERT_FAILED`).
   The initial full run also caught failures in then-changing Communications campaign tests and the public-link mocks. The public-link integration mocks were fixed in this slice; the final focused suite passes. Counts changed as the other agent added files; do not combine snapshots.
2. **Latest whole-repository `tsc --noEmit --incremental false`: passed.** The concurrent owner resolved the earlier BigInt/ES2017 problem; earlier Communications test/analytics type errors also changed during this slice. Preserve that fix.
3. **Refreshed isolated production build passed** (webpack compilation, TypeScript and static generation) after syncing the current source/tsconfig/contracts into the task copy. The initial copied snapshot failed on the then-current BigInt/analytics type errors; the parallel owner fixed those. No `ignoreBuildErrors`, weakened type checking or repository TypeScript configuration change was introduced. This is a source build, not a production boot/provider/HTTPS acceptance test.
4. **Latest current migration-runner recheck passed: 199 migration files checked, including 0199 and 0200.** Earlier retries hit a syntax error in the other agent's then-changing 0199 rollup SQL; its owner fixed it. The earlier frozen through-0198 run and branding smokes remain separate evidence. All migration execution was confined to the disposable database.

A targeted recheck of the three failing files subsequently passed the settings-icon test; **Reports module-gate and the two provider upsert tests still failed** (2 files failed / 1 passed; 3 tests failed / 10 passed). The full-suite totals above are the earlier full-run snapshot, not that targeted retry.

Re-read current files and re-run only the affected checks after the owner finishes them. Do not fix, remove, suppress, or revert their work opportunistically. No Git commits were created; the owner commits at the end.

## Remaining work and next order

1. Have the active Communications/analytics owner resolve the three remaining targeted Reports/provider-secret test failures; rerun the full test gate on the chosen release snapshot. Latest type/build/migration retries now pass; repeat them when later source/schema changes justify it.
2. Review the new fixed-purpose public/system readers in the current permission inventory; verify normal deployment grants include TenantBranding for the CRM tenant runtime only.
3. Run the operator activation checklist with a real test tenant subdomain on an approved deployment. Confirm CNAME/TXT, ACME, HTTPS, separate cookies, wrong-tenant sessions, form/asset isolation, DNS revocation, cached-certificate removal, flag-off rollback and unchanged canonical/website routes.
4. Manual native zoom, keyboard/focus, screen-reader and real-device acceptance. Use a long display name, no logo, a narrow wordmark, corrupt image fallback and real dark-mode artwork.
5. Continue **UI-04 list context / Back navigation** and the remaining packages in the consolidated UI backlog. Do not redo UI-01/02/03 or build Communications P4/P5 without a separate scope decision.

## Copyable continuation prompt

```text
Continue the approved CRM UI/tenant-branding work against the latest working files in
/Users/arjunh/Documents/crm/crm. Read AGENTS.md, docs/TENANT_BRANDING_HANDOFF.md,
docs/TENANT_BRANDING_AND_CUSTOM_DOMAINS.md and the current UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md.
Also read the relevant current Communications and Phase A handoffs before shared-file edits.

Binding decisions: tenant logo in workspace, tenant sign-in and public CRM forms; branded
canonical login links and one tenant-owned custom subdomain per tenant; no apex domains.
Branding and custom domains are priority. They are implemented locally with isolated test
evidence, not deployed or live-domain accepted. Preserve the independent Unnati Vidya website.

Inspect current changes first. Preserve all unrelated Communications/analytics/telephony work,
deleted files and user edits. No Git writes, normal-dev database mutation, production/DNS/provider
change or real credential change is authorised by this handoff. Coordinate the recorded shared
release blockers with their owner. Do not claim a full release gate passed from focused tests.

Complete the documented remaining acceptance appropriate to the user's current request;
after release prerequisites, proceed to UI-04 and the other open UI packages only within the
approved local scope. Ask genuine new product decisions one at a time. Update this handoff,
the consolidated UI statuses and test evidence after each meaningful slice, distinguishing
source, fixture-applied/tested, normal-dev-applied, deployed and production-accepted states.
```
