# P1 — Section 4: Authentication and system templates through SES, and the controlled cutover

> Plan only (13 December 2026). Nothing here is built. Start only after the [P1 entry criteria](P1_PLAN.md#3-entry-criteria-p1-implementation-may-start-only-when-all-hold). Tasks 4.4 and 4.5 depend on decision **Q6**; 4.1 and 4.2 need **Q4/Q5**; 4.9 needs **Q7** and SES production access.

## Section summary

Today the platform sends two kinds of email through `SYSTEM_SMTP_*` (`src/lib/server/system-email.ts`, nodemailer):
- the self-service password reset link: `requestPasswordResetByEmail` in `src/lib/server/password-policy.ts`, triggered by `POST /api/auth/forgot-password` (`src/app/api/auth/forgot-password/route.ts`), which answers the same way whether or not the account exists and sends after the reply (`void …`);
- the MFA-change security notice: `notifyMfaChange` in `src/lib/server/mfa.ts`.

There is **no invitation email** (`POST /api/users` takes an admin-set password) and **no email OTP** (MFA is TOTP). Admin-generated reset tokens (`adminGeneratePasswordResetToken`) are shared by the admin and stay out of scope.

This section:
- defines code-defined, versioned platform templates with no tracking (spec §9; E13);
- moves token creation and the intent into one transaction, with the rendered email sealed (p1-2.3), so the HTTP request does no network work and the reset link is never in Redis, logs or history;
- keeps the existing token rules exactly: 32 random bytes, SHA-256 hash, 1-hour expiry, single use, earlier unused links invalidated, sessions revoked on reset (B08 transaction unchanged);
- adds the invitation email and/or OTP only as decided in Q6;
- provides the platform admin controls (route flag, canary, unknown-acceptance list);
- proves no tracking and no secrets in logs (T03);
- documents the cutover and rollback (spec §9 "Migration from Zoho"), with no dual send and no silent fallback after the final migration.

Requirements: D02, D03, D05, D23; T03, T05 (platform headers), T08 (auth holds), T26 (platform auth not blocked by tenant suspension where allowed).

**What existing users will notice:**
- Until the cutover: nothing.
- After it: reset emails come from the new platform address (Q4/Q5) and arrive through SES. The text and link behavior are unchanged.
- If Q6(a): admins get an "email an invitation" option when adding a user.

**Migrations used:** M-E only if Q6 adds invitations (4.4). Everything else uses M-D (p1-2.2).

**Order:** 4.1 → 4.2 → 4.3 → 4.6 → 4.7 → 4.8; 4.4/4.5 per Q6 after 4.2; 4.9 last.

**Task list**
- P1-4.1 Platform templates: code-defined, versioned, no tracking
- P1-4.2 Password reset on the intent path (token + sealed intent in one transaction)
- P1-4.3 MFA-change notice on the intent path (SYSTEM category)
- P1-4.4 Invitation email (only if Q6 chooses it)
- P1-4.5 Email OTP (only if Q6 chooses it; otherwise record "not a product flow")
- P1-4.6 System-email facade: availability, route choice, never dual-send
- P1-4.7 Platform admin controls: route flag, canary list, unknown-acceptance list with audited manual resolution
- P1-4.8 Proofs: no tracking, no secrets in logs/history, enumeration-safe, priority (T03)
- P1-4.9 Controlled cutover and rollback runbook (staff canary → everyone → SMTP removal)

---

### Task P1-4.1: Platform templates: code-defined, versioned, no tracking (spec §9; E13; D03)

**Why:** The reset and MFA texts are inline strings today. Each intent must record exactly which template version produced it, and auth templates must contain no tracking pixel and no redirect link. The existing logo (`emailLogoHtml()`, a static image from `APP_URL`) is not a tracking pixel and is kept.

**Files:**
- Create: `src/lib/server/platform-email-templates.ts`
- Modify: `src/lib/server/password-policy.ts`, `src/lib/server/mfa.ts`: use the templates (texts moved verbatim first, so the first diff changes no wording)
- Test (create): `tests/platform-email-templates.test.ts`

**Interfaces:**
- `PLATFORM_TEMPLATES`: `{ id: "auth.password_reset", version: 1, category: "AUTHENTICATION", render(vars) }`, `{ id: "system.mfa_change", version: 1, category: "SYSTEM", … }`, and `auth.invite` (4.4) if Q6 chooses it.
- `renderPlatformTemplate(id, vars)` → `{ subject, html, text, templateId, templateVersion }`. Variables are a fixed typed set per template (`firstName`, `link`, `change`); HTML is escaped by context (`escapeHtml` already exists in `password-policy.ts`, moved here); links must start with `appBaseUrl()`; any other URL scheme or host fails rendering (closed by default).
- `platformSender(category)` → `{ from, replyTo? }` from Q5 (env `SYSTEM_EMAIL_FROM_AUTH`, `SYSTEM_EMAIL_FROM_SYSTEM`, `SYSTEM_EMAIL_REPLY_TO`; documented in `deploy/vps/.env.example`). Never a tenant address in P1 (tenant-branded auth waits for verified tenant domains, P2).

- [ ] **Step 1: failing tests.** Rendered reset HTML/text contain the link exactly once, no `<img` other than the logo, no `?utm`, no redirect host, no `{{`; a link on another host throws `PLATFORM_TEMPLATE_LINK_INVALID`; a name containing `<script>` is escaped; a snapshot test pins version 1 output (a wording change must bump the version); `platformSender("AUTHENTICATION")` never returns a tenant domain.
- [ ] **Step 2–4:** implement, run, pass (`npx vitest run tests/platform-email-templates.test.ts tests/password-policy.test.ts`).
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`; `npm run lint:crm`; `npm run env:check`.
- **Manual check:** none.

---

### Task P1-4.2: Password reset on the intent path (spec §9; G2 §6; T03)

**Why:** Today the reset token is written with `executeAsSystem` calls and the email is sent afterwards through SMTP, outside any transaction; a crash between them leaves a valid token with no email, and the link sits in process memory during a network call made from the web request path. With SES the token and the sealed intent must commit together, and the web request must do no network I/O.

**Files:**
- Modify: `src/lib/server/password-policy.ts` (`requestPasswordResetByEmail`)
- Modify: `src/app/api/auth/forgot-password/route.ts` (unchanged contract; keeps both rate limits and the constant reply)
- Modify: `scripts/forgot-password-smoke.ts` (still uses `setSystemEmailTransportForTests` for the SMTP route; add an SES-route case that checks a sealed intent instead)
- Test (modify/create): `tests/password-policy.test.ts`, `tests/forgot-password-intent.test.ts`; native `scripts/lib/comm-auth-intent-check.ts`

**Interfaces:** `requestPasswordResetByEmail(email)` keeps its signature and its silent-return rules (inactive user, suspended workspace, unknown email → nothing). New behavior inside:
1. One platform transaction (the same owner-scoped path B08 uses for platform users; `subjectTenantId` from the saved user): invalidate earlier unused tokens, insert the new token, `renderPlatformTemplate("auth.password_reset", …)`, `createPlatformMessageIntent({ purpose: "AUTH_PASSWORD_RESET", expiresAt: token expiry, idempotencyKey: "reset:" + tokenId, … }, client)`.
2. If the intent's route is `SMTP`: after commit, `sendSystemEmail(rendered)` exactly as today, then `markPlatformIntentSmtpResult`. If `SES`: nothing more; the service sends it.
3. The audit `PASSWORD_RESET_REQUESTED` keeps its current best-effort call (tenant users); for platform users it waits for the platform audit writer (entry criterion E1-G1).
- The raw token exists only in the sealed payload and in the email; it is never logged, never in a queue payload, never in `comm.*` tables.

- [ ] **Step 1: failing tests.**
  - token row and intent commit together; an injected intent failure rolls back the token (native, real PG16);
  - SES route: no `sendSystemEmail` call, intent `QUEUED` with ciphertext payload, `expiresAt` equals the token expiry;
  - SMTP route: `sendSystemEmail` called once after commit (existing smoke passes);
  - a second request invalidates the first token and creates a second intent; the first intent, if still queued, is cancelled (status `CANCELLED`, payload cleared) so an outdated link is not delivered after a newer one;
  - unknown/inactive/suspended-workspace emails create nothing and the HTTP reply is byte-identical;
  - the user of a **suspended tenant** gets nothing (existing rule kept); a platform admin (null tenant) gets an intent (D23).
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npx vitest run tests/password-policy.test.ts tests/forgot-password-intent.test.ts`; focused harness → 0 (B08 checks unchanged); `forgot-password-smoke` on a disposable migrated DB with every variable inline (P1_PLAN §9).
- **Manual check (local, SES route against the stand-in from p1-3.2):** request a reset; the intent row shows `route=SES`, `status=QUEUED`, no plaintext link; the service sends it; the row ends `SENT` with `sealedPayload` null; the reset page accepts the link once.

---

### Task P1-4.3: MFA-change notice on the intent path (SYSTEM category)

**Why:** The second system email must use the same durable path (no fire-and-forget network call), the `SYSTEM` configuration set and the `transactional` workload.

**Files:**
- Modify: `src/lib/server/mfa.ts` (`notifyMfaChange`)
- Test (modify): `tests/mfa.test.ts`

**Interfaces:** `notifyMfaChange(userId, change)` creates a `SYSTEM_SECURITY_NOTICE` intent (24-hour expiry, idempotency key `mfa:<userId>:<change>:<minute bucket>`) in its own short platform transaction; SMTP route behaves as today. Still best effort for the MFA change itself (a notice failure never blocks the change, as now).

- [ ] **Step 1: failing tests.** Intent created with category `SYSTEM`; repeated identical changes within a minute → one intent; no payload in logs; SMTP route unchanged.
- [ ] **Step 2–5:** implement, run, verify (`npx vitest run tests/mfa.test.ts`, `npm run lint:crm`).
- **Manual check:** enable TOTP locally, see one intent.

---

### Task P1-4.4: Invitation email (only if Q6 chooses (a) or (b))

**Why:** §20 exit evidence names "invite". Today no invite email exists; if the owner chooses to add one, it must reuse the existing token rules rather than invent a parallel auth mechanism (spec §9: preserve token generation, hashing, expiry, rate limits; no unrelated auth redesign).

**Files (if chosen):**
- Create: `migrations/<next>_password_token_purpose.sql` (M-E: `PasswordResetToken.purpose text not null default 'RESET' check in ('RESET','INVITE')`; invite expiry handled by `expiresAt`)
- Modify: `src/lib/server/admin.ts` (`createTenantScopedUser`: optional `sendInvitation`; when set, the user is created without a usable password, and an invite token + `AUTH_INVITE` intent are created in the same transaction)
- Modify: `src/app/api/users/route.ts` (accept `sendInvitation: true` without `password`; Tenant Admin only, unchanged guard)
- Modify: `src/lib/server/password-policy.ts` (`resetPasswordWithToken` accepts `INVITE` tokens with the same one-time/hash/session rules; the reset page wording varies by purpose)
- Modify: `src/app/dashboard/settings/access/users/invite-user-dialog.tsx` (an "Email an invitation" option that hides the password fields)
- Modify: `src/lib/server/platform-email-templates.ts` (`auth.invite` v1)
- Test (create): `tests/user-invitation.test.ts`; native `scripts/lib/comm-auth-intent-check.ts` extension

**Interfaces:** invite expiry default 72 hours (Q6 recommendation); resend creates a new token and cancels the queued older intent; rate limit per admin and per target email using `checkRateLimit` (`src/lib/server/rate-limit.ts`); seat checks unchanged (B02).

- [ ] **Step 1: failing tests.** Invite creates user + token + intent atomically; the link sets the first password once; expired invite refused; a reused invite refused; the reply to the admin contains no token; a non-admin cannot invite (existing guard).
- [ ] **Step 2–5:** implement, run, verify (unit + focused harness + `npm run lint:crm`).
- **Manual check:** invite a test user locally; follow the link; sign in.

If Q6 is (c), this task is replaced by one ledger line: "Invitation email: no such flow; admin-set password retained (owner decision Q6)".

---

### Task P1-4.5: Email OTP (only if Q6 chooses (b))

**Why:** Only if the owner explicitly asks for an email OTP. The recommended path records "OTP: not a product flow (TOTP only)" and adds nothing.

**If chosen:** a separate design note first (where in the login flow, OTP length/expiry/attempt limits, rate limits per user/IP, enumeration safety, interaction with TOTP and MFA policy), approved by the owner before code, because it changes authentication semantics. Then the same intent path with purpose `AUTH_OTP`, expiry equal to the OTP's validity (minutes), `auth` workload, and the T03 proofs in 4.8.

**If not chosen:** ledger line "OTP: TOTP only; no email OTP flow exists or was requested (owner decision Q6)"; exit evidence item 1 records the same.

---

### Task P1-4.6: System-email facade: availability, route choice, never dual-send (spec §9)

**Why:** `isSystemEmailConfigured()` decides whether "Forgot password?" is shown. With SES it must also be true when the SES path is ready, and exactly one path must be used per message.

**Files:**
- Modify: `src/lib/server/system-email.ts` (keep `sendSystemEmail` for the SMTP route only; `isSystemEmailConfigured()` becomes "SMTP configured, or the SES route is enabled in `PlatformCommunicationSettings` and `COMM_INTERNAL_API_ENABLED=true`")
- Test (modify): `tests/password-policy.test.ts` or a new `tests/system-email-facade.test.ts`

**Interfaces:** route choice lives only in `createPlatformMessageIntent` (p1-2.3). No code path may call both `sendSystemEmail` and create an SES-route intent for the same message; after an SES send fails there is **no** fallback to SMTP (spec §9: no silent provider fallback).

- [ ] **Step 1: failing tests.** `GET /api/auth/forgot-password` → `available: true` when SMTP is unset but route is `SES` and the internal API is on; an SES-route intent that fails is never handed to `sendSystemEmail`; a source scan asserts `sendSystemEmail` is called only from the SMTP branch.
- [ ] **Step 2–5:** implement, run, verify.
- **Manual check:** none.

---

### Task P1-4.7: Platform admin controls (spec §18 Super Admin; P0 invariant 4)

**Why:** The canary and cutover need an audited switch, and `UNKNOWN_ACCEPTANCE` needs a visible manual decision (spec §3: "reconcile events or manually resolve, not blind resend").

**Files:**
- Create: `src/app/api/platform-admin/communications/route.ts` (GET status; PATCH `systemEmailRoute`, `canaryUserIds` with a required reason)
- Create: `src/app/api/platform-admin/communications/unknown/route.ts` (GET list of `UNKNOWN_ACCEPTANCE` platform intents flagged for manual decision, showing purpose, created/attempt times, redacted recipient (domain + hash prefix), no payload; POST resolve as `TREAT_AS_SENT` or `TREAT_AS_FAILED` with a reason; **no** "resend" action)
- Create: `src/app/platform-admin/communications/page.tsx` (existing platform-admin layout and components; route radio, canary list, counts per status, service readiness from the signed ping, the unknown list)
- Test (create): `tests/platform-admin-communications.test.ts`

**Interfaces:** `requirePlatformAdmin` (`src/lib/server/auth.ts`) on every route; every change audited with before/after, reason, actor and time (spec §4) through the platform audit writer from entry criterion E1-G1; changing to `SES` is refused while the service reports `ses_live_blocked` (no production access) unless the canary list is used with simulator mode.

- [ ] **Step 1: failing tests.** Non-platform user → 403; PATCH without reason → 400; switching to `SES` while `ses_live_blocked` → 409; resolve requires a reason and writes an audit row; the list response contains no payload or full address.
- [ ] **Step 2–5:** implement, run, verify (`npx vitest run tests/platform-admin-communications.test.ts`, `npm run lint:crm`).
- **Manual check (local):** as a platform admin, open `/platform-admin/communications`, switch to `SES_CANARY` with a reason, see the audit entry.

---

### Task P1-4.8: Proofs: no tracking, no secrets, enumeration-safe, priority (T03)

**Why:** T03's pass criteria: correct one-time flow; no secrets in logs; no tracking; campaigns cannot starve reserved auth capacity.

**Files:**
- Create: `tests/comm-auth-proofs.test.ts`
- Modify: `scripts/lib/comm-auth-intent-check.ts` (native)

**Checks:**
- **Logs:** capture all CRM and service log output during a full reset flow (unit level with fakes and native with the stand-in) and assert the raw token, the link and the rendered body never appear; the same for invite/OTP if built.
- **History:** after `SENT`, `PlatformMessageIntent.sealedPayload` is null; no `comm.*` row contains the token or link (scan text/jsonb columns); `CommunicationDeliveryEvent` and `Activity` have no row for platform intents.
- **No tracking:** the configuration sets used for auth/system are the ones from config; the adapter never adds tracking options; an `OPEN`/`CLICK` event on a platform intent raises an alarm line (p1-3.5).
- **Enumeration:** the forgot-password reply is byte-identical and takes the same code path up to the response for existing and non-existing accounts (no awaited work that differs).
- **Expiry:** an auth intent still queued after the token expiry becomes `EXPIRED` and is never sent; a reset link from an `UNKNOWN_ACCEPTANCE` intent stays valid only until its normal expiry and a new request supersedes it.
- **Priority:** with the p1-2.8 simulation saturating `transactional`, auth intents are still dispatched within the reserved rate.
- **Tenant suspension:** a suspended tenant's user gets no reset (existing rule); a platform admin always can (D23). A tenant business module disable has no effect on platform intents.

- [ ] **Step 1–5:** write the tests, see them fail where the behavior is missing, implement fixes in the owning task, re-run; `npm test`; focused harness → 0.
- **Manual check:** none.

---

### Task P1-4.9: Controlled cutover and rollback (spec §9 migration, §19 release; Q7)

**Why:** The spec requires simulator, then controlled production verification, canary, no dual send, temporary rollback only during the migration, and removal of the old provider's credentials once verified.

**Files:**
- Modify: `deploy/vps/README.md` (cutover and rollback section)
- Modify: [LEDGER](LEDGER.md) and [HANDOFF](HANDOFF.md) at each step with real dates and evidence

**Procedure (owner/operator, after WP-12a simulator evidence and SES production access):**
1. **Inventory (spec §9):** confirm every current system-email trigger (`requestPasswordResetByEmail`, `notifyMfaChange`, plus 4.4/4.5 if built) and the env names (`SYSTEM_SMTP_HOST`, `SYSTEM_SMTP_PORT`, `SYSTEM_SMTP_SECURE`, `SYSTEM_SMTP_USER`, `SYSTEM_SMTP_PASSWORD`, `SYSTEM_EMAIL_FROM`). Record which provider `SYSTEM_SMTP_HOST` points to (input I2). The independent website's ZeptoMail settings (`ZEPTOMAIL_*` on `unnatividya-web`) are **not** part of this migration and must not be touched.
2. **Allowlist check:** `COMM_SES_SEND_MODE=allowlist` with the operator's own inbox; send one reset to it via `SES_CANARY`. In the received message, check `Authentication-Results` shows SPF, DKIM and DMARC pass with alignment for the `auth.` domain (T05 platform part), the From/Reply-To match Q5, and there is no tracking.
3. **Staff canary:** `COMM_SES_SEND_MODE=live`, `systemEmailRoute=SES_CANARY` with platform admins (and any named staff). Monitor for the agreed window (suggest 7 days): queue age, auth wait p95, `UNKNOWN_ACCEPTANCE` count (target 0), bounces/complaints, DLQs, SES reputation dashboard.
4. **Owner approval** recorded (date, approver, evidence links) → `systemEmailRoute=SES` for everyone. Queue drained before switching back if ever needed: switching the route only affects new intents.
5. **Rollback window (Q7, suggest 14 days):** SMTP stays configured. Rollback = `systemEmailRoute=SMTP` (new intents only); queued SES intents are left to send or expire, never re-sent by SMTP. Unknown-acceptance rows are resolved manually.
6. **Final migration:** after the window with no rollback, remove the `SYSTEM_SMTP_*` values from `deploy/vps/.env` (operator), remove the SMTP branch and `setSystemEmailTransportForTests` use in a follow-up change with its own tests, and record "SES only; no fallback" (D02, spec §22). Any later rollback would then need a new owner decision.

- [ ] **Verify** at each step: the platform admin page counts; CloudWatch alarms quiet; `aws sesv2 get-account --region ap-south-1 --profile <admin>` shows `ProductionAccessEnabled: true` and the expected quota (owner's terminal, read-only).
- **Manual check:** a real password reset by a staff member during the canary; the link works once; a second use fails; the email shows no tracking and correct alignment headers.
