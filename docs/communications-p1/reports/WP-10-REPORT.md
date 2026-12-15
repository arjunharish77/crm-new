# WP-10 report: platform templates, invitation email, forced password change

Date: 2026-12-13. Status: **implemented locally, locally tested** (unit + real PostgreSQL 16 on a disposable cluster). Not reviewed, not committed, not deployed. No email was sent, no AWS call, no production/VPS access, no git writes, no `npm install`.

Scope: p1-4 tasks P1-4.1, P1-4.4, P1-4.5 (recorded), parts of P1-4.6/P1-4.8, plus owner decision 2 (forced password change). P1-4.2 and P1-4.3 (reset and MFA notice on the intent path) wait for WP-5's producer; P1-4.7 (platform admin route/canary controls) is not built here (see "Not done").

## 1. Files

### New
| File | What |
|---|---|
| `migrations/0175_invitations_forced_password_change.sql` | Invitation columns on `PasswordResetToken`; `User.mustChangePassword` |
| `src/lib/server/platform-email-templates.ts` | Versioned templates `auth.password_reset` v1, `system.mfa_change` v1, `auth.invite` v1; senders; escaping; link checks |
| `src/lib/server/platform-email-dispatch.ts` | Injectable `PlatformIntentProducer` interface, `disabled`/`smtp` producers, `registerPlatformIntentProducer` (WP-5 hook), `PLATFORM_INVITATION_EMAIL` flag |
| `src/lib/server/user-onboarding.ts` | Temporary-password user creation (flag + audit in one transaction); invitation create/resend/revoke; admin status list |
| `src/lib/server/password-change-required.ts` | Forced-change gate: error type, exact allow-list, request target helper |
| `src/app/api/users/access-status/route.ts` | GET (workspace admins): pending change + latest invitation per user, `invitationEmail: ON/OFF` |
| `src/app/api/admin/users/[id]/invitation/route.ts` | POST resend, DELETE revoke |
| `src/app/api/auth/invitation/route.ts` | POST accept (public; token in body) |
| `src/app/api/auth/invitation/check/route.ts` | POST check link + password rule (public; token in body) |
| `src/app/change-password/page.tsx`, `layout.tsx` | Forced change page |
| `src/app/accept-invitation/page.tsx`, `layout.tsx` | Invitation page (token read from the URL fragment) |
| `tests/platform-email-templates.test.ts` (+ `tests/__snapshots__/platform-email-templates.test.ts.snap`) | 11 tests |
| `tests/password-change-required.test.ts` | 10 tests (direct API bypass attempts, MFA at sign-in) |
| `tests/user-onboarding.test.ts` | 12 tests |
| `scripts/wp10-auth-native-check.ts` | Real-PG16 check, 47 checks (`seed` before 0175, `verify` after) |
| `docs/communications-p1/reports/WP-10-REPORT.md` | This report |

### Modified pre-existing files (for the owner's commit ordering)
Files marked **P0** already carried uncommitted P0 changes before WP-10; WP-10 edits in them are minimal and listed.

| File | P0? | WP-10 change |
|---|---|---|
| `src/lib/server/mfa.ts` | **P0** | import line + `notifyMfaChange` body now renders `system.mfa_change` (text verbatim, HTML part added, Reply-To when set). `MFA_CHANGE_SUBJECT` moved into the template module. |
| `.env.example` | **P0** | 7 comment lines: `SYSTEM_EMAIL_REPLY_TO`, `PLATFORM_INVITATION_EMAIL` |
| `deploy/vps/.env.example` | **P0** (+WP-1) | same 7 comment lines after `SYSTEM_EMAIL_FROM` |
| `src/lib/server/auth.ts` | clean | the gate in `resolveUserFromPayload` (+ `target` threading, `passwordChangeRequired` on the user, non-throwing entry points treat the error as signed out) |
| `src/lib/server/http.ts` | clean | `serverError` maps `PasswordChangeRequiredError` → 403 `{code:"PASSWORD_CHANGE_REQUIRED"}` |
| `src/lib/server/password-policy.ts` | clean | reset email rendered from the template; reset invalidation scoped to `purpose='RESET'`; token lookups bound to purpose; `acceptInvitationWithToken`; setting any own password clears `mustChangePassword`; forced change must differ from the temporary password and adds audit `REQUIRED_PASSWORD_CHANGE_COMPLETED`; local `escapeHtml` moved to the template module |
| `src/lib/server/system-email.ts` | clean | optional `replyTo` on `SystemEmail` |
| `src/lib/repositories/auth-admin-postgres.ts` | clean | `getCurrentUserById` selects `mustChangePassword`; `CreateUserInput.mustChangePassword`; `createTenantWithAdmin` option `adminMustChangePassword` |
| `src/lib/server/admin.ts` | clean | `CreateUserInput.mustChangePassword`; `createTenantWithAdmin` passes the option |
| `src/lib/server/partners.ts` | clean | partner logins created by an admin get `mustChangePassword: true` (2 call sites) |
| `src/app/api/users/route.ts` | clean | `sendInvitation: true` path; temporary-password path goes through `createUserWithTemporaryPassword`; duplicate email now 409 (was 500); invitation rate limit 429 |
| `src/app/api/platform-admin/tenants/route.ts` | clean | new workspace admin gets `adminMustChangePassword: true` |
| `src/app/dashboard/settings/access/users/invite-user-dialog.tsx` | clean | "How they get their password": temporary password / Email an invitation; note when sending is off |
| `src/app/dashboard/settings/access/users/page.tsx` | clean | status lines (Password change pending, Invited, Invitation expired/revoked, email not sent/failed); Resend/Revoke invitation actions |
| `src/lib/api.ts` | clean | 403 `PASSWORD_CHANGE_REQUIRED` → `/change-password` |
| `src/providers/auth-provider.tsx` | clean | redirect to `/change-password` while `passwordChangeRequired` |
| `src/types/auth.ts` | clean | `passwordChangeRequired?` |
| `tests/user-role-admin-authorization.test.ts` | clean | fake transaction + audit mock; expectation now includes `mustChangePassword: true` and the unit of work |

No file owned by WP-3, WP-5, WP-6/7/8, WP-9 or the P2 domain work was touched.

## 2. Migration 0175

- `PasswordResetToken`: `purpose text not null default 'RESET'` (`RESET`|`INVITE`), `invalidatedReason` (`SUPERSEDED`|`REVOKED`, requires `usedAt`), `invalidatedBy`, `deliveryStatus` (`NOT_SENT`|`QUEUED`|`SENT`|`FAILED`, INVITE only) in one named CHECK; unique partial index `PasswordResetToken_live_invite_key (userId) where purpose='INVITE' and usedAt is null` (one live invitation per user, so concurrent resends can't leave two working links); index for the admin status query.
- `User`: `mustChangePassword boolean not null default false`, `mustChangePasswordSetAt timestamptz`. Existing rows false: nobody is forced because the feature shipped.
- **Why a purpose column (the plan's P1-4.4 choice), not a new table:** an invitation is exactly a single-use set-password link (Q6), so it reuses the reset-token code path unchanged: SHA-256 hash only, one-time consumption under the `User` row lock, sibling links ended when any password is set, the existing tenant RLS policy (0103) and grants. Ending a link sets `usedAt` as well as the reason, so every existing validity check refuses it without modification.
- Additive; no role/grant/policy/function; constant defaults (metadata-only). Lock/statement timeouts like 0165–0172. Idempotent (`if not exists`, named-constraint guard).
- Proven on PG16: applied as a **non-superuser owner** (`nosuperuser nocreaterole nocreatedb`, owning the tables) after the chain to 0173, twice (second run no-op); and through the normal runner on a fresh database (bootstrap + all 175 files).

## 3. Invitation flow (LEDGER Q6)

1. Admin chooses **Email an invitation** in Invite User. `POST /api/users {…, sendInvitation: true}` (Tenant Admin; impersonation read-only as before).
2. One tenant transaction (admin's saved context, existing user writer via the unit of work): user created with a random password nobody is told (SCIM convention), a 32-byte token whose SHA-256 is stored (`purpose INVITE`, 72 h), the email rendered from `auth.invite` v1, handed to the producer (`enqueue` in the transaction, no network I/O), audit `USER_INVITATION_CREATED` (id, expiry, route; never the token). Rate limits: 30/hour per admin, 5/hour per invited address.
3. After commit: at most one send (`smtp` producer) and `deliveryStatus` recorded; with sending off it is `NOT_SENT`.
4. Link: `APP_URL/accept-invitation#token=…`. The token is in the **fragment** (never sent to a server, never in access logs or Referer); the page removes it from the address bar, checks it with `POST /api/auth/invitation/check` and sets the password with `POST /api/auth/invitation`. Same rules as reset: purpose-bound, one-time, workspace policy, sessions ended, no auto sign-in (the user then signs in normally, TOTP included). Audit `USER_INVITATION_ACCEPTED`.
5. **Resend** (`POST /api/admin/users/:id/invitation`): locks the user, refuses if they already set a password, ends every unused invitation (`SUPERSEDED`, producer `cancel`), then issues a new one. Audit `USER_INVITATION_RESENT`.
6. **Revoke** (`DELETE …/invitation`): ends every unused invitation (`REVOKED`, `cancel`). Audit `USER_INVITATION_REVOKED`. The user row stays (admin can deactivate separately).
7. **Admin status**: `GET /api/users/access-status` → per user `mustChangePassword` (+since) and the latest invitation's status (`PENDING`/`EXPIRED`/`ACCEPTED`/`REVOKED`), expiry and delivery. No token or link.
8. A reset link and an invitation can't stand in for each other; a forgot-password request no longer ends a pending invitation (reset invalidation is `purpose='RESET'` only). The admin-set password path stays.

## 4. Forced password change (owner decision 2)

- **Enforcement point:** `resolveUserFromPayload` in `src/lib/server/auth.ts`, the one function every session-authenticated request resolves through (`requireCurrentUser`, `requireTenantAdmin/PlatformAdmin/InternalUser`, `getCurrentUser`, `getUserFromToken`). It runs after the session row is validated and **before tenant context is entered**. While `User.mustChangePassword` is true it throws `PasswordChangeRequiredError` for everything except an exact method+path allow-list: `GET /api/auth/me`, `GET /api/auth/password-policy`, `POST /api/auth/change-password`, `POST /api/auth/logout`, `GET /api/sessions`, `DELETE /api/sessions/:id`, `POST /api/sessions/revoke-others`, `GET /api/mfa/status`, `POST /api/mfa/enroll/(start|confirm)`. Paths with `//`, `..`, `%2f`, `%5c` are refused; a caller with no request (`getCurrentUser()`) is refused (closed by default). `requireCurrentUser` → 403 `PASSWORD_CHANGE_REQUIRED`; the non-throwing entry points → signed out.
- Not gated: sign-out (always works), impersonation sessions (a platform admin's support session, which can't change passwords anyway).
- **MFA preserved:** sign-in is unchanged: the temporary password only yields the TOTP challenge when TOTP is on, an expired MFA grace period still refuses sign-in, and the change happens inside the fully authenticated session. Turning TOTP off is not allowed while the change is pending; enrolment is.
- **Change:** `POST /api/auth/change-password` (existing) with the temporary password; the new one must pass the workspace policy and differ from the temporary one; the flag and its time are cleared in the same `UPDATE`; **all other sessions are revoked, the current one stays**; audit `PASSWORD_CHANGED` + `REQUIRED_PASSWORD_CHANGE_COMPLETED`. Any own-password path (reset link, invitation, expired change) also clears the flag.
- **Who gets the flag:** users created with a temporary password by a workspace admin (`POST /api/users`, audit `USER_TEMPORARY_PASSWORD_SET` in the same transaction), partner logins created by an admin, and the first workspace admin created by a platform admin (`POST /api/platform-admin/tenants`). Set by server code only, never from a request body. Scripts, demo/CI seeding, SCIM and bootstrap don't set it.
- No plaintext password is logged or stored (proven by scanning every text/json column and the captured console output).
- UI: `AuthProvider` and `apiFetch` send the browser to `/change-password` (temporary password, new, confirm, Sign out).

### Bypass tests
- Unit (`tests/password-change-required.test.ts`): real route handlers with a valid bearer session: `GET /api/users` → 403 and the handler's data function never runs; 13 method/path variants incl. `PATCH /api/auth/me`, `POST /api/mfa/disable`, `/api/auth/me/../../leads`, `/api/auth/%2e%2e/leads`, `//api/auth/me` → refused; `getCurrentUser()` and the query-token path → null; allowed endpoints work; revoked session still 401; flag false/absent users and impersonation unaffected; login with TOTP → only `mfaRequired`, no cookie; MFA past grace → 401.
- Native (PG16): `GET /api/users`, `POST /api/leads`, admin-only `GET /api/users/access-status` refused for a real temp-password session; `/api/auth/me` reports the flag; same/wrong temporary password refused; change succeeds; flag cleared; other session revoked, current valid; both audit rows; same session then uses ordinary APIs; the pre-existing user is not flagged and passes the gate.

## 5. Templates (P1-4.1)

`renderPlatformTemplate(id, vars)` → `{subject, text, html, templateId, templateVersion, category, purpose}`.
- `auth.password_reset` v1 (AUTHENTICATION) and `system.mfa_change` v1 (SYSTEM): texts moved verbatim (reset text/HTML and MFA text identical for ordinary names; names are now also cleaned of control characters; MFA gains an HTML part). `auth.invite` v1 (AUTHENTICATION).
- No tracking: the only image is the static logo from `APP_URL`; no pixels, redirects or utm; links never rewritten. Links must be `APP_URL` + the template's own page (`/reset-password`, `/accept-invitation`); anything else throws `PLATFORM_TEMPLATE_LINK_INVALID`.
- Names, inviter and workspace names: control characters removed (no header/line injection), bounded, HTML-escaped; doubled braces neutralised; unresolved-placeholder check.
- Senders (Q4/Q5): `PLATFORM_FROM` constants `Unnatify <no-reply@auth.unnatify.com>` / `Unnatify <notifications@notify.unnatify.com>` (`platformSender(category)`), never a workspace address. Reply-To from `SYSTEM_EMAIL_REPLY_TO` only when it is one plain address; otherwise none. The current SMTP path keeps `SYSTEM_EMAIL_FROM` as its From (the SMTP account can only send as itself) and adds Reply-To when set.
- A snapshot pins every v1 output; a wording change must bump the version.

## 6. Flags and settings

| Setting | Default | Meaning |
|---|---|---|
| `PLATFORM_INVITATION_EMAIL` | `off` | `off`: invitations are created and stored (`NOT_SENT`), nothing is emailed. `smtp`: one send through `SYSTEM_SMTP_*` after commit (today's reset path). `intent`: the producer WP-5 registers; behaves as `off` until one is registered. |
| `SYSTEM_EMAIL_REPLY_TO` | unset | Monitored support mailbox (input I4). Unset: no Reply-To. |

Both documented in `deploy/vps/.env.example` and `.env.example`; `env:check` passes for the CRM.

## 7. Connection to WP-5 / WP-12

- WP-10 never imports `comm-intents*`. WP-5 provides an adapter implementing `PlatformIntentProducer` (`src/lib/server/platform-email-dispatch.ts`) and calls `registerPlatformIntentProducer(adapter)` at start-up (e.g. `instrumentation.ts`):
  - `enqueue(client, req)`: `createPlatformMessageIntent({ purpose: req.purpose, category: req.rendered.category, subjectUserId, subjectTenantId, recipient, templateId/Version, expiresAt: req.expiresAt, idempotencyKey: req.idempotencyKey, sealed payload = {subject, text, html, from/replyTo from platformSender} }, client)` in the caller's transaction; return `{route:"INTENT", initialStatus:"QUEUED", afterCommit}`. For an SES-routed intent `afterCommit` does nothing (the service sends); for an SMTP-routed intent (Q7 rollback window) it sends once via `sendSystemEmail` and calls `markPlatformIntentSmtpResult`. No second route is ever tried.
  - `cancel(client, key)`: if the intent with that idempotency key is still `QUEUED`, set `CANCELLED` and clear the sealed payload (resend/revoke rely on this so an outdated link is never delivered).
- WP-12 cutover: set `PLATFORM_INVITATION_EMAIL=intent` (and `SYSTEM_EMAIL_REPLY_TO` once I4 is known). `deliveryStatus` stays `QUEUED` for intent-routed invitations; later projection (WP-9) can update it, or the admin view can join `PlatformMessageIntent` on `idempotencyKey = 'invite:'||id`.
- P1-4.2 / P1-4.3: reset and MFA notice already render from the templates; moving them onto the same producer interface (token + intent in one transaction) is the remaining step once WP-5's producer exists.

## 8. P1-4 task coverage

| Task | State |
|---|---|
| 4.1 templates | Done (reset and MFA use them; invite added) |
| 4.2 reset on intent path | Not done: needs WP-5 producer. Reset still SMTP, same contract; template + purpose scoping applied |
| 4.3 MFA notice on intent path | Not done: needs WP-5 producer. Template applied |
| 4.4 invitation | Done (+ resend invalidation, revoke, admin status per Q6) |
| 4.5 email OTP | Not a product flow: "OTP: TOTP only; no email OTP flow exists or was requested (owner decision Q6)" — for the LEDGER/exit evidence |
| 4.6 facade | Partial: `invitationEmailAvailable()`; one route per message by construction. `isSystemEmailConfigured()` unchanged (SES readiness part belongs with 4.2/WP-5) |
| 4.7 platform admin controls | Not built (not in the WP-10 build list for this round; needs WP-5 intent states) |
| 4.8 proofs | Done for what exists: no tracking, escaping, no token in DB/log/reply/audit, single use, expiry, purpose binding. Intent-history, enumeration-on-intent, priority and expiry-of-queued-intent proofs belong with 4.2/WP-5/WP-6 |

## 9. Test results (exact)

- `npx tsc --noEmit -p .`: **0 errors in WP-10 files**. 4 errors remain, all in other agents' in-progress files (`scripts/comm-domain-registry-smoke.ts` ×2, `tests/communications-service/config.test.ts` ×2). (An earlier run showed 5 errors in WP-5's `comm-claims.ts`/`comm-intents.ts`/`tests/comm-wp5-operations.test.ts`; those were fixed by WP-5 meanwhile.)
- `npx eslint` on every changed/new file: **0 problems**.
- `npm run lint:crm`: **0 problems**.
- `npm run env:check`: CRM part **passes** ("All 61 settings the code reads are documented"); the command exits 1 because the communications-service part lists `COMM_SES_*` settings read by WP-7's in-progress `apps/communications/src/ses/settings.ts` (not WP-10).
- WP-10 tests: `tests/platform-email-templates.test.ts` 11, `tests/password-change-required.test.ts` 10, `tests/user-onboarding.test.ts` 12 → **33/33 pass**. Related existing suites (auth, password-policy, mfa, mfa-enrolment-guard, user-role-admin-authorization, log-redaction-guard, tenant-provisioning, sessions, …) pass.
- Native PG16 (`scripts/wp10-auth-native-check.ts verify`): **47/47** in legacy mode, and **47/47** again with `ENFORCE_TENANT_RLS=true` through a restricted runtime role (`nosuperuser nobypassrls`, DML grants). `scripts/forgot-password-smoke.ts` on the same database: **9/9** (reset email from the template).
- Full `npx vitest run` (final, after the last code change): **445 files passed, 1 failed, 5 skipped; 5,586 tests passed, 3 failed, 43 skipped**. The 3 failures are all in `tests/communications-service/config.test.ts` (WP-7's in-progress SES settings). The first full run also failed `tests/log-redaction-guard.test.ts` on WP-10's SMTP-failure log line; fixed (now through `redactForLog`, purpose only) and passing.
- Disposable cluster: PG 16.14 on 127.0.0.1:55443, scram + password file, no Unix socket; databases `wp10_check`, `wp10_fresh`; roles `wp10_owner`, `wp10_runtime`. Stopped and its data directory, password files and temporary tree removed. The normal dev database was never used.

## 10. Owner browser checks (local)

1. Settings › Users › Invite User → "Set a temporary password" → create. Sign in as that user in a private window: you land on **Set your own password**; try opening `/dashboard/leads` directly (redirects back) and `fetch('/api/leads')` in the console (403 `PASSWORD_CHANGE_REQUIRED`). Enter the temporary password and a new one → dashboard. The user's other sessions are signed out. As admin, the user's row no longer shows "Password change pending".
2. With TOTP turned on for such a user: sign-in still asks for the code before the change page.
3. Invite User → "Email an invitation" with `PLATFORM_INVITATION_EMAIL` unset: the dialog says emails aren't on; the row shows "Invited (email not sent)". Resend / Revoke from the row menu update the status.
4. With `PLATFORM_INVITATION_EMAIL=smtp` and a local mail catcher in `SYSTEM_SMTP_*` (never a real inbox from a dev machine): the invitation arrives; the link opens `/accept-invitation`, the `#token` disappears from the address bar, set a password, sign in. The same link again says it has expired or was used. Resend, then try the older email's link: refused.
5. Platform admin: create a workspace → the new workspace admin is asked to set their own password on first sign-in.

## 11. Open questions / notes for the owner

1. **Reply-To address (input I4)** still to be given; until then no Reply-To. Note WP-7's service reads its own `COMM_SES_REPLY_TO` / `COMM_SES_FROM_*`: decide whether the sealed payload's From/Reply-To (from `platformSender`) or the service settings win, so there is one source of truth.
2. **Scope of "administrator-set"**: WP-10 also flags partner logins created by an admin and the first workspace admin created by a platform admin. Confirm, or limit to `POST /api/users`.
3. **Invitations while sending is off**: they can be created (stored as `NOT_SENT`, resend later, or the admin uses "Generate password reset link"). Alternative: refuse until the flag is on. Current choice follows "produced and stored, sending behind a flag".
4. Revoking an invitation does not deactivate the user; the admin deactivates separately.
5. Behaviour changes to note in release notes: admin-created users must change their password at first sign-in; duplicate email on `POST /api/users` now answers 409 instead of 500; the MFA notice now has an HTML part; a forgot-password request no longer ends a pending invitation.
6. Deploy order: migration 0175 before the new image (the image reads `User.mustChangePassword` on every request). The release runner already migrates first.
7. LEDGER/HANDOFF were not edited (other agents are writing them in parallel); the coordinator should add the WP-10 entry and the P1-4.5 OTP line.
