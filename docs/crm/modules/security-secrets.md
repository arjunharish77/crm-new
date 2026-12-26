# Security, secrets and compliance

The G5 secret keyring and sealed values, database roles and RLS, hardening, security audits, file scanning, privacy/erasure and the legal/DPDP work (phase B section B4).

## What it is

- **G5 keyring:** stored secrets (integration credentials, provider keys, webhook secrets, telephony headers, External push URLs, sent-email snapshots) are sealed with a `v2:<keyId>:` envelope bound to tenant and purpose. The master keys live in a root-only key file on the VPS, never in backups; the owner holds offline copies.
- **Database roles (B2-6, 15 Dec 2026):** `crm_app` (web/worker runtime) is restricted: no superuser, owns nothing, no DDL, no other databases, no TEMP; keeps BYPASSRLS until phase F. `crm_owner` runs migrations (`migrate` service). `crm_admin` is socket-only inside the postgres container (no password). The old bootstrap superuser was renamed `crm_bootstrap` (NOLOGIN). `comm_service` sees only schema `comm`. PUBLIC lost CONNECT/TEMP on crm, postgres, template1, unnatividya and USAGE/CREATE on public.
- **RLS:** policies exist on every tenant table (audit WP07, 230+ tables); enforcement (`ENFORCE_TENANT_RLS=true` with a non-bypass role) is built and tested in disposable clusters but **off in production** until phase F.

## How it works

- Keyring file `/opt/unnatify-secrets/crm/secret_keyring` (root-only folder 0700), switched on by `CRM_SECRET_KEYRING_HOST_FILE`, mounted into web and worker only. Current key **`k202612`**; `legacyV1` (the old `MARKETPLACE_SECRET_ENCRYPTION_KEY`) still present until step 6. `SECRET_WRITE_FORMAT=v2`. Start-up refuses to serve until the key-check canary (`SecretKeyCheck`) verifies. Tools: `deploy/vps/scripts/keyring-init.sh`, `keyring-add-key.sh` (`--status`, `--remove-legacy --yes`), `keyring-verify.sh`, `check-upgrade-env.py`, and in the container `scripts/secrets-rewrap.ts` (dry run unless `--apply`) and `scripts/secrets-keycheck.ts status|replace|retire`. Runbook: [../../runbooks/SECRET_KEYS.md](../../runbooks/SECRET_KEYS.md).
- Secret access audit: reveals, service lookups, failures and hourly counts (`SecretAccess`, `secret-access.ts`); audited Reveal for telephony signing secrets; kept-value protocol (`********`) for write-only fields; `mergeSecretBag` keeps saved credentials when an edit leaves them blank.
- Outbound requests: `safeOutboundFetch` with SSRF guard and DNS-rebinding pinning (undici; phase A decision 30), used by webhooks, connectors, telephony, recordings, branding HTTPS probes. `no-bare-fetch` lint test allow-list.
- Rate limits: atomic Redis counters, per-user **1,200 requests/min** (was 300 until the 22 Dec 2026 fix, deployed `sha-a169e20`), capacity-scaled tenant budget 5,000/min (audit F29). Five refusals in 10 minutes alert the workspace's oldest user (`abuse-alerts.ts`); a per-person alert names the person. The five are counted per workspace and may all fall in one second, so one burst is enough. **Since 26 Dec 2026 (implemented locally, locally tested):** the per-person alert also lists the busiest screens (with how many different records) and requests, and no longer says "several times". From the 301st request in a minute, `rate-limit.ts` counts each request's screen (Referer path) and address in Redis (`ratelimit-busy:<user id>`, about a minute); `request-activity.ts` turns ids, numbers, addresses and tokens into `:id` before anything reaches the alert, and never keeps query strings. A refused live-notifications stream (`/api/notifications/sse`) answers with an SSE `retry:` (Retry-After + up to 10 s spread) so the tab reconnects by itself.
- Sentry (hosted) for web and worker, user id only (round-2 decision 11).
- Platform audit `PlatformAuditLog` (append-only, kept forever) and tenant `AuditLog`; append-only ledgers list kept in sync in five places (G-W2 closed).
- CI security: gitleaks v8.24.3 with `.gitleaks.toml` allowlist and `.gitleaksignore` fingerprints for reviewed false positives; `npm audit` (isolated); Trivy image scan.

## Owner decisions

- **G5 (13 Dec 2026):** Q1 = A protected key file (not KMS), never in backups, offline copies; Q2 = C rotate the master key, service signing key and DB passwords **only when needed** (suspected compromise, someone with server access leaving, a security finding), procedure built and tested; **AWS access keys every 90 days**; Q3 = A the owner holds the keyring offline copies (password-manager entry "Unnatify CRM keyring" + sealed printout), apart from the backup `age` key's copies; Q4 telephony header values write-only, signing secret shown once then audited Reveal; Q5 audit reveals, service lookups and failures, plus hourly counts.
- **Phase B (13 Dec 2026):** D5 = A `crm_app` loses superuser, ownership/DDL, other-database access and TEMP; RLS stays bypassed until phase F. D6 = B the owner adapts legal templates from a facts sheet; lawyer review before the first customer signs. D7 = A signed order form/MSA with the DPA (no click-through). D8 = A privacy notice above Submit on forms, optional unticked per-channel consent boxes, publishing a form needs a notice link. D9 = C minimal age question / guardian tick, off by default, switchable per form. D10 = A mandatory call-recording notice; 90-day default recording retention. D11 = A retire the website-visit tracker.
- **Group 2 (12 Dec 2026, P0-33):** `crm_app` hardening release before customer go-live, after backups and a tested restore (done 15 Dec).
- Round-2 decision 7 (4 Oct 2026): turn the old shared provider-webhook secret off at once (S1); phase A decision 18: old global provider-webhook URL off immediately; decision 23: no SMTP without TLS.
- 25 and 26 Dec 2026: Sign-in activity and Export activity stay two menu entries; support sessions are left off Sign-in activity; a partner invoice opened by its link is recorded under the partner, marked "by link"; the privacy export file is refused to an admin with any hidden lead or opportunity field.
- 16 Dec 2026: External push endpoint URLs are stored sealed and masked everywhere; re-entry required to change.

## Done

| Item | Status | Release |
|---|---|---|
| **Sign-in activity and Export activity (old checklist #38, #121; 25 Dec 2026):** Settings › Security & compliance, workspace admins, read-only. Sign-in activity: failed sign-ins with the reason and address, two-factor failures, password and two-factor changes, sign-ins that worked (new address marked), lockouts, who is locked out now, chart by day. Export activity: every queued export, scheduled report file, privacy export, campaign figures download, dashboard PDF, payout statement, partner invoice (also by its link), import report and app delivery log, with rows, approval and approver, and downloads; by person and by kind. Call recordings are left off the page (owner, 25 Dec 2026); their audit line stays. Only the workspace's own rows: an attempt on another workspace's account or on an unknown email is never shown. `src/lib/server/{sign-in-activity,export-activity}.ts`, `src/app/dashboard/settings/security/{sign-in-activity,export-activity}/`, `scripts/security-dashboards-smoke.ts` | committed 26 Dec 2026 (`e686fb3`), not deployed | — |
| **What those pages record (owner, 25 Dec 2026: "A", all three):** a lockout is its own audit line (`ACCOUNT_LOCKED`); the page counts the saved ones, works out only those before a workspace's first saved line, and says from when the figure is exact. The five downloads without an audit line now have one (`src/lib/server/download-audit.ts`). A failed sign-in with an email nobody has goes to the platform audit only (Super Admin › Audit log, `PLATFORM_SIGN_IN_UNKNOWN_EMAIL`), at most 600 lines an hour, kept for good; it is answered like a wrong password and locks like an account under the default policy (`src/lib/server/sign-in-audit.ts`). Four indexes for the two pages are in migration 0212 | committed 26 Dec 2026 (`e686fb3`), not deployed | — |
| Round-2 wave 0 security (S1/S14, S2, S3, S6, S7, O1, S9–S13, S17–S19), dedicated encryption and signing keys | deployed | 5 Oct 2026 |
| Audit WP02–WP07 (sessions, admin authorisation, permission policy, cookies/SSE, SSRF, RLS parity) | deployed | Sep–Oct 2026 |
| Phase A A1 secrets at rest + backfill, A6 DNS pinning and telephony secrets | deployed | `c606f5e` |
| G5 keyring (0170), steps 1–5 on production: readers, writers v2, rewrap (final clean dry run 15 Dec: rewrap 0, unreadable 0), shared secrets reissued (`JWT_SECRET`, `ML_SERVICE_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET`), master key out of `.env`, backups aligned (restore test with canary keys) | deployed + production accepted | 15 Dec 2026 |
| B2-6 restricted DB login release incl. step 7 restore test | deployed + production accepted | 15 Dec 2026 |
| Old env copies with secrets removed from the VPS (`.env.bak-*`, `.env.before-*`, `.env.pre-hardening`, `.env.before-p1-dark`, `.env.before-p2`) | done | 15 and 21 Dec 2026 |
| External push URL sealing + post-release rewrap (52 rows, 0 unreadable) | deployed | `sha-1a09c6a` (16 Dec) |

## Pending

- **15 Jan 2027 (on or after): retire `legacyV1` (G5 step 6):** remove legacyV1 from the keyring (`keyring-add-key.sh --remove-legacy --yes`), add `CRM_SECRET_KEY_RETIRED_IDS=legacyv1` to `.env` for 31 days, run `secrets-keycheck.ts retire legacyv1`; keep the separate "master key" password-manager entry until then; legacyV1 stays in the offline copy until the oldest backup that could need it expires (P1 ledger 15 Dec; SECRET_KEYS.md step 6).
- **Early March 2027: rotate the Communications AWS keys** (13 Mar / 15 Mar 2027 due dates; reminder 3 Mar) — see [communications-email.md](communications-email.md). Also check the app-files and backup IAM keys (created 13 Dec 2026 → also due about 13 Mar 2027 under the 90-day rule; not listed in the ledgers — unverified).
- `SECRET_REJECT_PLAINTEXT` is not set (optional hardening, safe now that the rewrap is clean) (P1 ledger).
- **Uploaded files are not malware-scanned** (the storage placeholder reports "clean"); raise at every release review; image uploads in campaigns wait for a scanner (P0 group 5; P3-Q6).
- App-files bucket retention/lifecycle rules (P0 group 5) — unverified.
- Phase F: RLS enforcement only after a full staging test; prerequisites F2, `processDueAutomationJobs` context, MfaBackupCode bypass (phase A finding), platform-admin 2FA enrolment (found 23 Dec 2026, review B11) (audit; P2/P3 handoffs).
- Wider worker effects, full IdP/ingress and broader credential-transition review (P0 checklist, still unchecked).
- Optional: call-update and routing-lookup URLs shown to admins on each load (later sealed with masked URLs and audited reveal — likely closed; verify) (phase-a ledger).
- `CommunicationProviderConfig.webhookToken` stored in plain text (phase A messaging M-13; may be covered by G5 secret locations — unverified).
- Security M5: public form submit `utm_*` cap — keep only the five standard keys (phase A FIX-B NEEDS_CONTEXT; unverified).
- Export downloads don't re-check access after rights are removed (messaging M-16; unverified).
- MH-10 trust hygiene: provider signature checks everywhere, sandbox sink and banner (H3), security whitepaper, ISO 27001 readiness (phase C/later) (audit §7.1).
- **Phase B B4 legal and privacy (none built):** B4-1 facts sheet; B4-2 legal pages (terms, privacy, DPA; never ship placeholder text); B4-3 privacy settings; B4-4 form notice and consent with evidence (migration; `CommunicationConsentHistory.evidence` stores salted SHA-256 of IP/UA); B4-5 consent card and publish rule; B4-6 age gate (D9 = C minimal); B4-7 call-recording notice (D10); B4-8 erasure finder; B4-9 erasure engine (today erasure runs immediately with no confirmation, touches only the oldest lead with that email, isn't one transaction, misses calls/recordings/transcripts/applications/cases/audit snapshots, and deletes the opt-out proof — ADM-15, LEGAL-6, BE-25); B4-10 retire the website-visit tracker (`src/app/api/tracking/page-visit` still exists; SEC-14, LEGAL-8, S8); B4-11 unsubscribe-all including PHONE. DPDP core obligations apply from **13 May 2027**; MH-9 DPDP pack (versioned notice, per-purpose consent, age and parental consent, request tracker with 90-day limit, breach register, DPO contact, DPA template) (phase B plan; audit §3.4, §7.1).
- B3-5 breach runbook (phase B) — not written.
- Privacy erase deletes files before rows; a failed export leaves its written file unreferenced (phase-b ledger, parked).
- AI-4 / LEGAL-12: personal data goes to US AI providers with no workspace control (matters with minors) (audit §6).

## Known issues / risks

- After G5 step 4 the keyring and its offline copies are the only master-key copies: losing both makes every stored secret unreadable.
- The 15 Dec laptop incident (comm-send key typed at a hidden prompt on the laptop, nothing transmitted) — no rotation judged necessary.
- A workspace with its own number of sign-in attempts or lockout minutes can still answer an unknown email differently from a real account. With the default policy both get the same answer (26 Dec 2026, local).
- A WhatsApp login code waits sealed with the workspace's key until its message is sent, fails or is reported on by Meta (`src/lib/server/whatsapp/login-code.ts`). The rewrap job doesn't know these rows; they live seconds, and one that can't be opened fails its message.
- The lookup of a partner invoice's link, and of a payout's invoice history (`/api/payouts/[id]/invoices`, which doesn't check whether Payouts is on), need a look: the first names no workspace and finds nothing once isolation is enforced (phase F).
- RLS is bypassed at runtime: tenant isolation relies on application-level scoping until phase F.

## Where the code is

`src/lib/server/{secret-keyring,secret-encryption,secret-locations,secret-rewrap,secret-access,secret-key-check,secret-bag-merge,safe-fetch,outbound-request-guard,rate-limit,privacy,retention,error-reporting,audit-write,platform-audit,sign-in-audit,download-audit}.ts`, `scripts/secrets-rewrap.ts`, `scripts/secrets-keycheck.ts`, `scripts/encrypt-secrets-at-rest.ts` (alias, dry run unless `--apply`), `scripts/db-restricted-login-smoke.ts`, `deploy/vps/scripts/{keyring-*.sh,keyring_tool.py,harden-db-roles.sh,check-upgrade-env.py,comm-service-role.sh}`, `deploy/vps/sql/{harden-db-roles.sql,check-db-roles.sql}`, `.gitleaks.toml`, `.gitleaksignore`. Runbooks: [SECRET_KEYS.md](../../runbooks/SECRET_KEYS.md), [RESTRICTED_LOGIN_RELEASE.md](../../runbooks/RESTRICTED_LOGIN_RELEASE.md).

## Older sources

`communications-phase-0/G5_CREDENTIAL_CONTRACT.md`, `G2_SERVICE_PRINCIPAL_DESIGN.md`, `RUNTIME_PERMISSION_REVIEW.md`, `SCHEMA_PERMISSION_INVENTORY.md`, `SYSTEM_CALLER_INVENTORY.md`, `SYSTEM_CALLER_PERMISSION_MATRIX.md`, `B06_FUNCTION_PERMISSION_PLAN.md`, `B08`–`B15` contracts, `reports/G5_*`, `phase-b/b2-db-hardening.md`, `b4-legal-privacy.md`, `reports/B2-3-4-5-report.md`, `PHASE_B_PLAN.md`, `product-readiness-audit/01-security.md`, `07-ops-compliance.md`, `crm-audit-bundle*/` (September audit: findings F01–F30, `SOURCE_EVIDENCE.md`, `ROUTE_AUDIT_INVENTORY.csv`, `CHECKLIST_TRACE.csv`), `25_AUDIT_REMEDIATION_PLAN.md`, `UI_UX_ROUND_2_PLAN.md` §7.1.
