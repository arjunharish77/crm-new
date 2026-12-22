# Communications service and email

Covers the independent Communications service (`apps/communications`), Amazon SES (platform and client domains), the send intent/outbox, senders, domains, routing, credits, consent/do-not-contact, templates and the block builder, email campaigns (P3), timeline/history, reports, alerts, approvals, preferences and unsubscribe, the platform email console, and the record-page Send email composer. Legacy marketing campaigns, journeys and frequency limits are in [marketing.md](marketing.md).

## What it is

The "Unnatify CRM — Communications platform" specification (approved Dec 2026, decisions D01–D23, acceptance tests T01–T30, phases P0–P6) replaces the old SMTP/HTTP-connector email with:
- a separate Docker service (one image `unnatify-comm`, roles **sender**, **events**, **provisioner**, plus its own `comm-redis`) that talks to SES and SQS;
- a durable send intent + outbox in the CRM (`CommunicationOutbox`, platform `PlatformMessageIntent`), claimed by the service over a signed internal API (`/api/internal/communications/*`, HMAC, nonce, claim fence);
- automated SES tenant provisioning per workspace (SES tenant, verified domain identities, MAIL FROM, two configuration sets per workspace);
- a credits ledger, consent/do-not-contact checks, suppression, reputation guards, templates and a drag-and-drop builder, and full email campaigns.

**Owner launch line (12 Dec 2026):** customer go-live waits for spec phases P0–P3; WhatsApp (P4–P5) follows after launch.

**Live state (22 Dec 2026):**
- Platform email (sign-in, reset, MFA notice, invitations) goes through SES for everyone since 16 Dec ~00:30 IST, from `Unnatify <no-reply@auth.unnatify.com>` (auth) and `Unnatify <notifications@notify.unnatify.com>` (notices). Invitations are emailed (`PLATFORM_INVITATION_EMAIL=intent`).
- **Unnati Vidya** sends from its own domain `unnatividya.com` (shared sender `Unnati Vidya Admissions <admission@unnatividya.com>`), route **SES** since 15 Dec 23:39 IST, legacy rollback allowed until **29 Dec 2026 23:39 IST**. DKIM, SPF and DMARC pass (DMARC record `p=none` added 15–16 Dec).
- **UNext** has the email modules on but no domain or sender yet (onboarding deferred by the owner).
- All four dispatch workloads on (`auth,interactive,transactional,campaign`); campaign tracking (opens + clicks) on (`COMM_CLICK_TRACKING=on`); reputation in **observe** mode; default price INR 0 per credit.

## How it works

### Send path
1. A producer (Send email composer, Views "Send message", bulk send, automation/journey `send_email`, API key `/api/v1/communications/messages`, campaign engine, platform auth/system mail) calls `createSendIntent` (`src/lib/server/comm-send-intent.ts`). Routing per workspace (`TenantEmailRouting`: LEGACY → SES_CANARY → SES → BLOCKED; missing = LEGACY) decides once in `queueCommunicationOnClient` whether a message goes the new way or through the legacy connector (B10 path, `communications.ts`).
2. Checks in order: feature gate (`checkTenantCommunicationGate`, emergency stop, trial, suspension, reputation) → sender (`resolveSenderWithRoutingNow`: explicit authorised choice → first matching routing rule → permitted default → `SENDER_REQUIRED`) → configuration set READY → template → record scope (recipient must be the named record's email, `RECIPIENT_RECORD_MISMATCH`) → recipient eligibility (`checkRecipientEligibility`: invalid → suppressed → Do not Email) → render (block templates through the WP-3C pipeline; one compliance footer; `List-Unsubscribe` + RFC 8058 one-click on marketing) → sealed sent-content snapshot written (G5-encrypted, S3) → one transaction: recheck, `checkSendingAllowance`, `reserveCreditsBulk`, outbox row (no subject/body stored).
3. The sender container claims rows (`/api/internal/communications/claim`), gets the payload (snapshot), inserts a `comm.attempt` (database claim fence 0183), calls SES `SendEmail` with the workspace's SES tenant and configuration set, reports the outcome. Ambiguous 5xx → UNKNOWN_ACCEPTANCE (never resent automatically). Throttling is a hold code (F11).
4. SES events → SNS `unnatify-ses-events` (SignatureVersion 2) → SQS `unnatify-ses-events-queue` → events container → `comm` inbox → CRM projection (`comm-projection.ts`): delivery status, bounce/complaint suppression, Do not Email on every lead with that address, credits capture/release/hold, timeline (`comm-timeline.ts`).
5. Opens/clicks use the CRM's own tracking endpoints `/t/o/<token>`, `/t/c/<token>` (no SES tracking). Opens are labelled estimates; scanner/burst clicks are flagged automated. Campaign mail gets the open pixel and click redirects (campaign-variant catalogue). **Since 22 Dec 2026 every other workspace email to leads (one-to-one composer, automation/workflow, bulk, API) gets them too**: tracked after rendering (`communication-html/message-tracking.ts`), web links redirected only when catalogued, its links catalogued per email at send (migration 0208, scope `MESSAGE`), outbox `payload` = `{openTracking, clickTracking, linkCatalogue: "MESSAGE"}` for the reports and the redirect. Never tracked: platform sign-in/password-reset/invitation/verification mail, unsubscribe/preference links, `mailto:`/`tel:`, author no-track links, text-only email. `COMM_CLICK_TRACKING`: `on` = opens + clicks, `clicks` = clicks only, `off` = nothing. Workspaces still on LEGACY routing aren't tracked (SMTP path).

### Main tables and files
- Migrations 0165–0167 (P0), 0169–0170 (B21 audit, G5), 0171–0205 (P1–P3; 0174, 0192 unused; 0198 is tenant branding), 0207 template rename (deployed in `05c5c97`, APPLIED 22 Dec; tested before on a disposable PG16 with the full chain).
- Schema `comm` (service-only: attempts, results, inbox, heartbeats, nonces) owned by `comm_service` grants; the tenant runtime login never gets the comm reader grant (G-W1 ruling); `crm_app` keeps the reader grant.
- CRM server: `src/lib/server/comm-*.ts`, `communication-*.ts`, `communications.ts` (legacy), `manual-email*.ts` (composer), `platform-comm-console*.ts`, `platform-email-*.ts`, `system-email.ts`, `smtp-sender.ts`.
- Libraries: `src/lib/communication-html/` (sanitizer `sanitizeEmailHtml`, renderer, link policy, click tracking), `src/lib/communication-templates/`, `src/lib/communication-domains/` (normaliser with Public Suffix List via `tldts`), `src/lib/communication-preferences/`, `src/lib/communication-copy/codes.ts` (codes in words), `src/lib/communication-gates/registry.ts`.
- Service: `apps/communications/src/` (dispatch, ses adapters, events, provisioner, `ses/pause-watch.ts`, `ops/credential-check.ts`); contracts in `packages/communication-contracts/`.
- UI: `/dashboard/communications/*` (Email campaigns, Templates with builder, Senders, Domains, Reports, Email setup), Settings › Messaging & AI (Email preferences, routing, alerts, credits, frequency limits, AI), Platform admin › Communications (controls/emergency stop, platform email console, email credits, email routing, reputation, email health, domains list).
- Jobs (registry): snapshot retention, credits reconciliation, timelines sync, low-credit alerts, message-history retention, email-routing rollback expiry, campaign materialise/audience build/expand/execute, reputation evaluation, analytics rollups/reconcile/retention, automation engagement + fallbacks + purge, suppression expiry.

### AWS (account 433464105528, ap-south-1)
- SES production access granted (quota 50,000/24 h, 14/s; increase to 200,000/24 h and 50/s requested 16 Dec). Account-level suppression BOUNCE + COMPLAINT. Native tenant `unnatify-platform`.
- Platform identities `auth.unnatify.com`, `notify.unnatify.com` (DKIM 2048, MAIL FROM `bounce.auth.`/`bounce.notify.`, REJECT_MESSAGE). Configuration sets `unnatify-prod-platform-auth/-system/-test` (destination `crm-email-events`, 7 event types, no SES tracking). `admin@unnatividya.com` kept as an internal test identity.
- Client tenant for Unnati Vidya: `unnatify-prod-tenant-x6dsa6p2hg9b` with sets `…-tx` and `…-mkt`.
- IAM users: `unnatify-prod-comm-send` (platform send), `unnatify-prod-comm-events` (SQS), `unnatify-prod-comm-provision` (A2: create + read only, inline policy + managed policy `unnatify-prod-comm-provision-tenant-create`), `unnatify-prod-comm-send-tenant` (A3). Keys are Docker secret files under `/opt/unnatify-secrets/comm/` (uid 10010, 0400).
- SNS topic policy: `OwnerManage`, `AllowSesPlatformConfigSets`, `AllowSesTenantConfigSets` (A1). DLQs `unnatify-ses-events-dlq`, `unnatify-prod-ses-sns-dlq`. Alarms (bounce 3/4.5 %, complaint 0.05/0.08 %, queue age, DLQ) to `unnatify-prod-alerts` (email subscription confirmed).
- Read-only verifier: `deploy/aws/p1/verify-event-pipeline.sh`.

## Owner decisions

**Specification decisions D01–D23** (approved register): D01 existing VPS, independent Docker service · D02 central SES account by default, optional customer-owned SES later · D03 verified tenant domains mandatory for business email; platform domain only for auth/system · D04 shared and registered-user addresses with RBAC · D05 outbound only; replies to real mailboxes; no mailbox sync · D06 prepaid, postpaid, subscription quota, configurable pricing · D07 rich text, HTML, drag/drop, system/tenant templates · D08 individual, bulk, workflow and campaign email, schedules, recurring, A/B, engagement triggers · D09 consent, preferences, suppression, reputation, Super Admin controls · D10 operational, financial, reputation, engagement and conversion analytics · D11 reuse CRM storage, PostgreSQL metadata, S3 archive, per-tenant retention · D12 configurable approvals · D13 one activity per message, nested history, latest-event sort, actual sent-content modal · D14 realtime and notifications via the CRM framework · D15 manual account-level AWS setup, automated tenant provisioning · D16 Communications parent module (Email, WhatsApp; future channels later) · D17 WhatsApp outbound / inbound / two-way per tenant and connector · D18 customer-owned WhatsApp initially · D19 multiple connectors/senders, RBAC, defaults, rule-based routing · D20 WhatsApp template lifecycle · D21 unified campaigns with channel fallback; complex journeys in the workflow engine · D22 CRM entities and external recipients (narrowed by P3-Q16) · D23 feature-level licensing via entitlements.

**P0 (12–13 Dec 2026):**
- A01 credits ledger and manual settlement approved; A02 opaque notification IDs and compatible-reader-first rollout; A03 durable platform-alert outbox; A04 API-key rotation completed by the requester, secret shown once.
- P0-28 (12 Dec): follow the spec order; go-live waits for the new Communications module (P0–P3 line).
- P0-33 Group 2 design: split data access (`comm_service` sees only schema `comm`), signed requests (rotating HMAC key, nonce, claim fence), `crm_app` hardening release before go-live.
- P0-35: storage AWS S3 Mumbai, same account as SES; separate buckets/keys for backups and app files.
- B21 platform audit: no hash chain, kept forever, view/filter only (see [platform-admin.md](platform-admin.md)). G5 decisions: see [security-secrets.md](security-secrets.md).
- 13 Dec scope decision: no commit or push until clients can send email and full P3 campaigns from their own domains (met; committed as one release 15 Dec).
- 14 Dec: combined release (P0–P3 + tenant branding in one commit); roll forward only after 0186/0195/0197.

**P1 (13 Dec 2026):** Q1 (a) owner does SES console steps from an MFA admin; Q2 test in production only with the SES simulator / staff allowlist and set `unnatify-prod-platform-test`; Q3 (a) separate IAM users per role, keys in Docker secret files, rotated at least every 90 days; Q4 (a) `auth.unnatify.com` / `notify.unnatify.com` with custom MAIL FROM; Q5 (a) From addresses above, Reply-To = monitored support mailbox; Q6 (a) invitation email (72 h single-use set-password link, resend allowed), no email OTP (TOTP stays); Q7 (a) reset and MFA notice move to SES with a staff canary, SMTP kept 14 days as rollback then removed; Q8 (a) auth reserve = max(1/s, 20 % of max rate) + 10 % of 24 h quota (3/s and 5,000/24 h today). Also: AWS runbook approved with revisions; app-files disaster recovery = option C (S3 versioning 30 days, same account; risk accepted, revisit before many customers); AWS baseline accepted and closed for provisioning; `deploy/aws/p1/01–05` retired; two-container runtime; forced password change kept for admin-created users, partner logins and first workspace admins; removing a canary user or switching back to SMTP cancels pending SES intents; invitations while sending is off show "Invited (email not sent)"; latency targets, quota behaviours and auth priority hold accepted; SNS SignatureVersion 2 at the dark deploy (done 15 Dec); comm image built on the VPS (G-9 accepted); M-3 database claim fence (0183); I2 SMTP is live and stays as the comparison path; **I4 Reply-To `support@unnatify.com`** — but **A5 (15 Dec): the mailbox doesn't exist, so all Reply-To settings stay empty until it exists**.

**P2 (13–16 Dec 2026):** Q1 pull client-domain setup forward; Q2 provisioning in a third container; Q3 provisioner can create and read only (no deletes, no sending); Q4 Super Admin enables the domain feature per workspace, the workspace admin adds domains; Q5 verify the From domain (DKIM CNAMEs + MX/SPF on `bounce.<domain>`; apex records untouched); Q6 guided manual DNS wizard, no DNS-provider credentials; I2 default limit 3 domains per workspace; REMOVAL_REQUESTED still counts toward the limit; add the Public Suffix package (`tldts` 7.6.3). Q7 shared senders plus opt-in personal senders; nobody sends as another user. Q8 consent basis — **superseded 14 Dec by the do-not-contact flags decision**. Q9 1 credit = 1 recipient accepted by SES; reserve at intent, capture at acceptance, release on known failure, hold on unknown. Q10 bucket order included → prepaid (oldest expiry) → postpaid (hard-capped). Q11 replace `maxMonthlyMessages` with the included quota on the new path. Q12 **no BYO SES** (removed from P3 too). Q13 snapshots in private S3, per-tenant prefix, hash in PostgreSQL. Q14 per tenant: SES after a healthy canary; legacy email connector kept 14 days as rollback, then blocked. I7 retention: 2 years for snapshots, recipient addresses and per-message history; raw SES events 90 days. Snapshot encryption: app-level per-object keys with the G5 keyring (AAD = tenant + message). I5 starter purposes + `admissions_offers`; erasure keeps opt-outs as a hash only; I3 prices "decide later" (then INR 0, below). **Do-not-contact flags (14 Dec):** four lead flags (Do not Email/Call/SMS/WhatsApp, default false); Do not Email blocks all email to that lead and is set automatically on unsubscribe, hard bounce and complaint on every lead with the same address; the other three are manual; editors with field permission can change them, single and bulk. Bulk credit reservation approved ("apply it"). I1 pilot = Unnati Vidya; pilot domain and I8 round-trip domain = `unnatividya.com` (owner chose a domain shared with the website knowingly); I9 staff recipient `admin@unnatividya.com`; canary minimum duration: none; reputation enforcement stays observe until the owner switches it; DKIM restart permission (G-W6) yes.

**Go-live decisions (15–16 Dec 2026):**
- 15 Dec: P2/P3 preparation during P1 Phase J; client sends were to wait for J to close on 22 Dec — **overridden 15 Dec ~23:15 IST: "go live now for both Unnati Vidya and UNext"**.
- M4 (15 Dec): shared sender `admission@unnatividya.com` (display "Unnati Vidya Admissions"), Reply-To empty by choice; postal address and support email set; policy version 2026-12; Unnati Vidya price INR 0 per credit (workspace-scoped); 10,000 included credits per month, postpaid off; feature keys EMAIL, WORKFLOW, BULK, API and CAMPAIGNS on ("keep Campaigns on"). UNext's email modules (set at creation) kept on.
- DMARC for unnatividya.com: `p=none` monitoring record; "move all email" only after DMARC passes (passed 16 Dec).
- 16 Dec "everything live": invitations through the new route; campaign tracking clicks + opens; reputation observe; platform default price INR 0 per credit for every workspace without its own price (credits still limit volume); SES quota request 200,000/24 h and 50/s; **platform sign-in/security/invitation email to SES for all users** (ended the Phase J canary early); clarified that platform mail always comes from `no-reply@auth.unnatify.com`, never client domains (client-domain invitations would be a new feature).
- UNext onboarding deferred by the owner (16 Dec).

**P3 (13–14 Dec 2026):** Q1 start now; Q2 no existing campaigns (no data migration); Q3 rights "Email campaigns: Manage" and "Approve", no self-approval; Q4 **(c) no approvals by default, no platform review**; Q5 own block editor + small rich-text editor + sanitised custom HTML; Q6 https image links until a scanner exists; Q7 **(b) open/click tracking on by default for marketing**; Q8 30-minute grace then skip and notify; opt-in late send ≤ 24 h; Q9 snapshot audience for one-time, dynamic for recurring; Q10 author picks A/B winner, optional rule "not proof"; Q11 **(c) unlimited resends to non-openers**; Q12 spec thresholds warn → restrict → pause, observe first, only a Super Admin restores; Q13 warm-up 500/day doubling every 2 healthy days, ≤ 30 % of account quota per tenant; Q14 **(c) no default frequency limit**; Q15 last eligible click within 7 days, "attributed, not caused"; Q16 **(c) no external recipients** (CRM records only); Q17 new Communications navigation (Campaigns, Templates, Senders, Domains, Reports); Journeys stay under Marketing. P3-05: legacy campaigns (incl. SMS/WhatsApp) skip approval unless a review is requested. P3-10: approval rules apply to new email campaigns only. P3-12: budget cap per run (resends share their run's budget). F6: keep the full runtime-role check on every transaction; measure on the VPS. F11 (ruling): `SES_THROTTLED` is a hold code. Coordinator risk note: Q4 + Q7 + Q11 + Q14 together raise complaint risk on the shared SES account; WP-3K guards and warm-up must stay on.

**22 Dec 2026:** opens tracked on every one-to-one email ("Always on for 1:1 emails", no workspace setting), then clicks too ("Yes, track clicks too"; migration 0208 approved), then **all workspace emails to leads** ("All workspace emails to leads": one-to-one, automation/workflow, bulk, API; never sign-in, password-reset, invitation or verification mail; never unsubscribe/preference links). Opens are estimates (Apple Mail, Gmail proxy, scanners; scanner clicks flagged automated); privacy-notice wording is the owner's to add (B4).

**UI work (16–21 Dec 2026):**
- 16 Dec: pieces 1 (External push masking), 2 (Send email on lead/opportunity pages), 4 (import wizard) approved; piece 3 = audit first. Overnight: build quick wins, consistency and builder fixes automatically; larger workflow changes (Batch D) to the owner.
- Piece 2 answers: rich text; simple templates editable, designed templates sent as designed (read-only preview); one-to-one only, no marketing templates; lead + opportunity pages; no CC/BCC (attachments and scheduling also out).
- **MF-02 (21 Dec): "Fix the wording"** — Communications email campaigns never use the frequency limits; the Frequency limits page now says they apply to Marketing campaigns (email, WhatsApp, SMS), journeys and automations.
- **X-06 (21 Dec): "Sub-headings in the hub"** — Settings home groups Messaging & AI under Email setup / Sending rules / Credits & alerts / Channel providers / AI; same pages and addresses.

## Done

| Item | Status | Release |
|---|---|---|
| P0 B01–B21, G2 role + signing module, G5 keyring, B07 ID-only notifications, S3 driver + copy tool | deployed | `c606f5e` (13 Dec), `0373aa6`, `sha-7eafaae` (15 Dec) |
| P0 exit recorded 15 Dec (G5 steps 1–5, B2-6, B07; restore test with new roles passed same evening) | production accepted (owner) | 15 Dec |
| P1 WP-1…WP-10, WP-12A producer (invitations, reset, MFA notice), P1-4.7 platform email console (route switch, canary, quarantine, suppressions, manual decisions TREAT_AS_SENT/FAILED), simulator acceptance script, claim release, M-3 fence (0183), review fixes, nonce purge | deployed | `sha-7eafaae` + comm `sha-f0458a2` (15 Dec) |
| P1 phases A (except A5), B–I; J canary started 15 Dec, ended early 16 Dec; K1 rehearsed. Phase H simulator 4/4; Phase I real reset email (SPF/DKIM/DMARC pass) | deployed + integration tested | 15 Dec |
| Platform mail on SES for everyone; invitations emailed | production accepted | 16 Dec |
| P2 domain slice (0173), WP-A gates + emergency stop (0179), WP-F config sets (0184), WP-G senders (0180), WP-H recipients/consent/preferences/unsubscribe (0181), WP-I credits ledger (0182), WP-J guarded send intent (0188), WP-K encrypted snapshots (0185), WP-L timeline/history/realtime/notifications (0194), WP-M reports + Email setup checklist + Email health, WP-N per-tenant routing (0195), do-not-contact flags (0197), DKIM restart, review fixes (0205), bulk credit reservation | deployed | `sha-7eafaae` |
| P3 WP-3A campaigns (0186), 3B template catalogue (0187), 3C HTML pipeline + builder, 3D audiences (0189), 3E scheduling (0190), 3F execution (0196), 3G estimate, 3H approvals (0193), 3I A/B + resends (0200), 3J routing rules (0201), 3K reputation + warm-up (0191), 3L analytics + own tracking (0199), 3M flags on import/API/push (0203), 3N workflow integration (0202), 3O UI/navigation, 3P load (20k campaign, 0 duplicates) + fixes (0204) | deployed | `sha-7eafaae` |
| Provisioner (A2 + managed policy), A1 topic policy, A3 tenant send user; Retry setup for FAILED domains | deployed | `sha-f9d9b59` (15 Dec) |
| unnatividya.com VERIFIED, config sets READY, M4 checklist "Ready to send 7/7", M5 tenant send on, M6 canary → SES (15 Dec 23:39) | production accepted (first email headers checked by owner) | 15 Dec |
| Piece 1 External push URL sealed + masked; Piece 2 Send email composer (+ DB e2e `comm-composer-email-e2e` in CI); Piece 3 Batches A+B (codes in words, shared OptionSelect/RowActionsMenu/FormSkeleton, stale copy, AI assistant load bug) and Batch C (builder approval bar, Insert field menu, three-pane layout, unsaved guard, versions dialog, list toolbar); Integrations follow-up IN-06…IN-12 | deployed | `sha-1a09c6a` (16 Dec); rewrap done after release |
| MF-02 wording, X-06 Settings sub-headings | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| Piece 3 Batch C leftovers + Batch D (+ CA-20, DO-04 from the Batch A/B report), migration 0207 template rename | production accepted (`05c5c97`, 22 Dec), 21–22 Dec | — |

## Pending

See [../BACKLOG.md](../BACKLOG.md) for priorities. Every item, with its source:

**Reminders and owner actions**
- **Before 29 Dec 2026 23:39 IST:** check Unnati Vidya SES sending (bounces/complaints, delivery, DMARC reports) before the legacy rollback window closes; after that the route can no longer go back to LEGACY (P2 ledger 15 Dec).
- **SES quota increase** (200,000/24 h, 50/s) submitted 16 Dec: when AWS approves, read back `get-account` and set the account daily quota in Platform admin › Reputation (the 30 % warm-up cap reads that setting, G-W8) (P2 ledger 16 Dec).
- **Early March 2027: rotate the Communications AWS keys.** `comm-send` and `comm-events` keys created 13 Dec 2026 → due **13 Mar 2027** (calendar reminder **3 Mar 2027**); provisioner and tenant-sender keys created 15 Dec → due **15 Mar 2027**. `check-upgrade-env.py` warns from day 80 (P1 ledger, G-8).
- **UNext email onboarding** (browser, when the owner is ready): U1 Email domains on → U2 add `onlinemanipal.com` and `smu.onlinemanipal.com` → UNext IT adds 10 DNS records + DMARC check → sender, postal address, price (I3 for UNext), credits, feature keys → route canary → SES (P2 ledger 16 Dec).
- **Create `support@unnatify.com`** and confirm it receives outside mail; then set `SYSTEM_EMAIL_REPLY_TO`, `COMM_PLATFORM_REPLY_TO`, `COMM_SES_REPLY_TO` and record the test (P1 A5, I4).
- **Retire SMTP:** P1 Q7 keeps SMTP only as a 14-day rollback after the SES cutover (16 Dec). **Owner 22 Dec: decide after the Unnati Vidya SES check** (before 29 Dec 23:39); if SES is healthy, prepare the removal for approval on or after 30 Dec. Nothing changes before that.
- Owner browser checks still owed: Send email composer, import wizard, External push, template builder, preference page, Email setup, Email health, timeline modal, platform email console, invitation and forced-change flows, the WP-3O 14-step checklist (P2 ledger 16 Dec; P1/P2/P3 handoffs).
- Old `ExternalPushAttempt.requestPayload.url` rows still hold raw URLs (masked on read); one-off cleanup is the owner's call (Piece 1 report).
- AWS budget: only "My Zero-Spend Budget" (USD 1) existed on 13 Dec; adjust to the planned monthly budget once the alert email (P1 input I3) is named — unverified whether done (P1 ledger 13 Dec).
- Inputs not recorded as answered: P1 I1 (DNS provider/editor), I3 (incident owner / alert email), I5; P2 I6 values per workspace (privacy URL, acceptable-use URL); P3-I1 campaign forecast, P3-I5/P3-I6 privacy and legal wording (P1/P2/P3 handoffs).
- `my-first-configuration-set` (unused) may be deleted later (P1 ledger).
- Optional: rotate the `comm-send` key after the 15 Dec laptop hidden-prompt incident (coordinator: not needed) (P1 ledger).

**Production accepted in `05c5c97` (22 Dec 2026; owner browser checks passed)**
- Batch C leftovers: TB-22 real rename (migration 0207: the version guard allows a pure name change only; `renameTemplate` renames every version, one audit row; Rename… in the list and builder); TB-15/16 shared ColorPicker (custom hex field) and Checkbox/DropdownMenu instead of native inputs; TB-25 column blocks use the canvas rows (`BlockRowList`, drag/move/duplicate/delete); TB-19 composer unsaved-changes guard; the builder's approval/blocker/link-decision words moved to `src/lib/communication-copy/template-copy.ts` (also used by the Settings approval card and the composer).
- Batch D: SU-05/X-04 `EmailSetupStrip` (admins: "Email isn't ready yet: N of M steps left"; next-step links Domains → Senders → Routing → Templates → Campaigns); CA-12 dialog after submit (owner choice: schedule / send now / later, or "sent for approval"); CA-13 subject from the template; CA-14 "Check recipients and cost" saves first; CA-15 ready-to-submit checklist, optional sections collapsed; CA-16 no-conditions warning + confirm; CA-17 email preview on the campaign page; CA-18 approve/reject disabled for creator/submitter/version author; CA-19/RE-04 `comm_campaign_overview` + `comm_campaign_daily` datasets and `CampaignOverview` (4 tiles + delivered-per-day chart, colours validated); CA-20 campaign list search + status filters; DO-04 domain list first; MR-01/02 routing test result inline + record picker; MP-01 each preferences form saves its own fields; MF-01 no-marketing dates in the workspace time zone (owner choice); MF-02 wording; IN-01 structured SMTP/HTTP connector fields (JSON under Advanced); IN-02 designed templates edited/approved only in Communications (server 409 `TEMPLATE_DESIGNED_IN_BUILDER`, fixes plain versions being added to designed templates); IN-09 webhook layout; PA-07 workspace search/filters (Controls, Email domains, Credits); PA-08 `EmailOnboardingPanel` on Controls; X-06 Settings › Messaging sub-headings.
- Not done by choice: moving Email setup first in the Communications nav (audit "consider"); IN-04 "See all" link (judged misleading by Batch A/B). Not checked in a browser yet: the trend chart and the new screens (owner browser check owed).

**Product follow-ups (not built)**
- Subject field in the Views "Send message" row action (P2 ledger 16 Dec; Piece 2 report).
- Email setup checklist: visible warning for a missing DMARC record (P2 ledger 15 Dec).
- Invitations/system mail from client domains — new feature idea, not decided (P2 ledger 16 Dec).
- IN-04 "See all" link from the Integrations outbox to email reports — needs a product call (Batch A+B report).
- Tenant-side UNKNOWN_ACCEPTANCE resolution action (F8, G-W17); tenant action for `needsManualDecision` rows; "configurable significant events"; domain/tenant pause notifications (WP-L, G-W17).
- Split mixed-rule bulk sends instead of refusing `SENDER_ROUTING_AMBIGUOUS` (P3-16).
- Super Admin stalled-runs list; held-run owner reassignment; tenant reputation panel; run-history read API (WP-3O, WP-3F).
- CAMPAIGN sender principal (today needs `AUTOMATION:WORKFLOW`) (WP-3F).
- Message reference in the unsubscribe token so unsubscribe triggers carry campaign/link context (WP-3N, WP-H).
- Form builder and marketplace app endpoints don't map the four contact flags; API-keys page has no `contactFlags` switch (WP-3M).
- Scheduled email reports not wired into `report-schedules-postgres.ts` (WP-M).
- Refuse intents with `TENANT_SEND_DISABLED` while tenant dispatch is off, and show the flag in WP-N readiness; "reputation inputs incomplete" notice on Email health; native concurrent-budget race test (P2/P3 review fixes "Open (later)").
- Approval requests not bound to the snapshot membership hash + inbox record count; role/team/template approval conditions not built (WP-3H; exit evidence P3-6).
- BLOCKED routing state is final: Super Admin break-glass reopen not built (G-W5, WP-N); journey throttle/quiet hours/delayed fallback on the routed legacy path (WP-N follow-up; partly built in WP-3N).
- Live SES quota/enforcement status published via the service heartbeat (G-W8, WP-3K); optional per-scope send mode for a tenant allowlist (G-W4); credential check for the tenant-sender file (G-W9).
- WP-3C: UTM not added in the plain-text part; renderer version not stored; custom-HTML permission not separately enforced (Tenant Admin only today).
- Sent snapshots store the real one-click unsubscribe URL (the viewer hides it) (WP-K).
- DKIM restart doesn't cover DRIFTED + DKIM FAILED (DKIM report).
- Bulk do-not-contact changes don't fire lead-updated automations/webhooks (DNC report).
- Invitation `deliveryStatus` projection back to invitations (P1 WP-12A ruling).
- Piece 2 limits: designed TRANSACTIONAL templates not offered in the composer; legacy route sends plain text only from the default sender; custom fields in simple templates stay unfilled (Piece 2 report).
- Piece 1 limit: URL masking is by parameter name (`SENSITIVE_URL_PARAMS`); add names if needed (Piece 1 report).

**Engineering and hardening**
- **Independent review** of `apps/communications/**`, WP-12A, the P1 console, the simulator script, the WP-3O pages, the WP-3P load fixes, the final-gate fixes and the Retry setup change (recommended, not decided; P1/P2/P3 handoffs).
- Runbook fix: M5 must also set `COMM_DISPATCH_WORKLOADS=auth,interactive,transactional,campaign` (found live 15 Dec; archived runbook not updated) (P2 ledger).
- G-4 narrow the SNS verifier to SignatureVersion 2 only (setting not wired in `service.ts`); G-10 service alerts are log lines only (`comm.service_alert` table + CRM job "before go-live" — not built); G-11 runtime read-back of the auth reserve; G-17 separate `comm_sender`/`comm_events` database roles (decide); keyed HMAC instead of SHA-256 for recipient hashes (owner, later) (P1 runbook gap table, P1 ledger).
- Group 4 capacity: replace placeholder limits (`comm_service` connection limit 5, 512m / 0.75 CPU per comm container, comm Redis 128 MB) with busy-hours measurements; measure the F6 runtime-role check cost on the VPS (P0 AGENT_HANDOFF §5, P3-22).
- Load follow-ups: F8, F10 (bounded headroom source), F12 (weighted fairness); F9 = Q13 cap (15,000/day per workspace at 50k quota); T28 CRM web latency under campaign load not measured; spec §21 performance targets (p95 intent < 500 ms, event-to-UI < 10 s, auth wait < 2 s, ≤ 10 % CRM regression) not measured; production simulator load run (owner) (WP-3P, exit evidence).
- F7 relies on SES showing `SendingEnabled=false` during an account pause — unverified against real SES (P3-21).
- **Phase F prerequisites** (before `ENFORCE_TENANT_RLS=true` in production): F2 stored normalised email column (the `lower(btrim(email))` index is unusable under RLS); `processDueAutomationJobs` tenant context (G-W16) (P2/P3 handoffs).
- Real SES response shapes not validated for `GetConfigurationSet` without `ReputationOptions` (WP-F).
- Drop the unused 0177 tag index later (P1 review fixes).
- `COMM_CLICK_TRACKING` was turned on 16 Dec; the precondition "manual check through real mail clients and corporate scanners" (runbook Phase P) is not recorded as done — unverified.
- Manual checks: builder drag/keyboard/Tiptap in a real browser; rendering in Outlook, Gmail and Apple Mail (dark mode) (WP-3C).
- Reputation enforcement (`COMM_REPUTATION_ENFORCE`) stays observe until the owner switches it (runbook Phase Q).
- Concurrent-request isolation harness across API/worker/export/file/realtime paths (G-W18).
- Uploaded files are not malware-scanned (raise at every release review) — see [security-secrets.md](security-secrets.md).

**Later phases**
- **P4** customer-owned WhatsApp outbound: common adapters, Meta Direct + Engati, generic connector, template lifecycle, routing and metering (planned, after launch).
- **P5** WhatsApp inbound tracking, two-way inbox, handover, multi-channel campaigns and fallback, unified analytics (planned).
- **P6** hardening, full acceptance, performance and recovery evidence, gradual rollout (planned).
- BYO (customer-owned) SES: deferred by owner (P2 Q12 c); P3 exit item "cross-account role" recorded as deferred.
- SMS/voice channels are not in the Communications spec scope ("No SMS/voice build"); the round-2 multi-provider Channels plan covers them (see [marketing.md](marketing.md)).

## Known issues / risks
- **Independent review, 22 Dec 2026 — all six fixed the same day and **deployed** in `f99273c` (CRM, then `unnatify-comm:sha-f99273c`, 22 Dec 2026):** (1) SES events lost to the DLQ after a ~10-minute Postgres/SNS-certificate outage, no backoff and no redrive runbook; (2) one workspace's SES configuration/pause error latches the whole tenant sender (and the platform adapter latches the same way) until restart, alert = log line; (3) transient CRM/S3 failures hold the lease and burn the 5-attempt budget → FAILED without a send; minor: stuck SENDING workspace rows keep credits reserved, `/messages/bulk` no de-duplication, no final payload size check. Details in LEDGER 22 Dec.

- Complaint/unsubscribe risk on the shared SES account from Q4 + Q7 + Q11 + Q14 (no approvals, tracking on, unlimited resends, no frequency cap); reputation is observe-only.
- At 50,000/day the 30 % per-workspace warm-up share caps a workspace at 15,000/day until the quota increase lands.
- One shared `COMM_SES_SEND_MODE` for platform and tenant mail (`live`); no tenant allowlist mode (G-W4).
- BLOCKED is final; after the 14-day window an SES problem stops that workspace's email (G-W5).
- Roll forward only: 0186 breaks legacy launches on older images; 0195/0197 are read on every email enqueue.
- Rolling a workspace back to LEGACY makes template automation steps fail until switched to text (WP-3N release note).
- No Reply-To on platform mail until `support@unnatify.com` exists.

## Where the code is

`apps/communications/`, `packages/communication-contracts/`, `src/lib/server/comm-*.ts`, `src/lib/server/communication-*.ts`, `src/lib/server/communications.ts`, `src/lib/server/manual-email*.ts`, `src/lib/server/platform-comm-*.ts`, `src/lib/server/platform-email-*.ts`, `src/lib/server/system-email.ts`, `src/lib/communication-*/`, `src/app/dashboard/communications/`, `src/app/dashboard/settings/messaging/`, `src/app/api/communications/`, `src/app/api/internal/communications/`, `src/app/api/public/comm/`, public pages `src/app/preferences/`, `src/app/unsubscribe/`, `src/app/reply-to/`, tracking `src/app/t/`, platform pages under `src/app/platform-admin/`, `src/components/communications/`, `deploy/vps/communications.env.example`, `deploy/vps/scripts/deploy-communications.sh`, `deploy/vps/scripts/comm-service-role.sh`, `deploy/aws/p1/`, migrations 0165–0207. Tests: `tests/comm-*.test.ts`, `tests/communications-service/**`, smokes `scripts/comm-*.ts`, `scripts/dnc-flags-native-check.ts`, `scripts/comm-load-e2e.ts`.

## Older sources

`Unnatify_Communications_Engineering_Spec.md`, `COMMUNICATIONS_PHASE_0_AUDIT.md`, `communications-phase-0/**` (AGENT_HANDOFF, PROGRESS, NEXT_AGENT_PROMPT, TRACEABILITY, contracts B04–B21, G2, G5, inventories, reports), `communications-p1/**` (P1_PLAN, p1-1…p1-5, HANDOFF, LEDGER, RELEASE_RUNBOOK, reports), `communications-p2/**` (P2_PLAN, p2-1, HANDOFF, LEDGER, EXIT_EVIDENCE, RELEASE_RUNBOOK_P2_P3, reports), `communications-p3/**` (P3_PLAN, HANDOFF, LEDGER, reports), `ui-work-2026-12-16/**` (Piece 1–4 reports, Piece 3 audit). All under `docs-archive/crm-repo/docs/`.
