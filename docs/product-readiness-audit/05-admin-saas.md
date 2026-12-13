# 05 — Workspace Settings, Platform Admin and commercial SaaS readiness

Audit date: 2026-12-03. Read-only code review of `/Users/arjunh/Documents/crm/crm` (paths below are relative to it). No app was run.
Target market (owner): education first (Indian universities, colleges, ed-tech, admission consultants), still a general SMB CRM. Scale in 6–12 months: 10–50 paying workspaces, up to 500 users, a few million leads.

Status: COMPLETE (sections A, B, C, prior-findings status, inventory and strengths).

Severity: Blocker (can't sell/operate without it) · High · Medium · Low · Polish. Effort: S < ½ day, M ≈ 1 day, L = several days.


## Summary

52 findings: **4 Blocker, 16 High, 21 Medium, 10 Low, 1 Polish** (Settings ADM 25, Platform admin PA 16, SaaS readiness SAAS 11).

The product's *engineering* governance is unusually strong for its stage: module entitlements enforced on every handler, seat locks, impact previews, second-admin approvals, impersonation with reason, expiry and audit, request ids, and health. The *commercial* layer around it is mostly missing: plans and billing, trials, offboarding, legal acceptance, backups, invitations, customer-facing help. A few tenant-admin controls are unsafe for real customers: all-records visibility grants admin, one-click irreversible erasure, no last-admin guard.

### Top 15 by business impact
| # | ID | Sev | Finding |
|---|---|---|---|
| 1 | ADM-1 | Blocker | "All records" role visibility silently grants full workspace admin |
| 2 | PA-12 | Blocker | No off-server backups (O3 deferred); files not backed up at all |
| 3 | PA-1 | Blocker | No plans, subscriptions, invoices/GST or payments; "plan" is a decorative label |
| 4 | SAAS-2 | Blocker | No Terms, Privacy policy or DPA, and no acceptance or versioning (DPDP) |
| 5 | ADM-2 | High | "Invite" means the admin sets a password; no invitation email, no forced change |
| 6 | PA-2 | High | No tenant offboarding: no export, delete, rename or cancel |
| 7 | ADM-15 | High | Privacy erasure runs instantly, no confirmation, only the oldest matching lead |
| 8 | ADM-16 | High | Email/SMS/WhatsApp setup needs raw JSON; no SPF/DKIM verification, no DLT |
| 9 | ADM-5 / ADM-6 | High | Customers can't set MFA, password or session policy; "IP restrictions" switch does nothing |
| 10 | ADM-3 | High | Deactivated users can't be reactivated; leavers' records not reassigned |
| 11 | PA-4 | High | Provisioning: vendor types admin password, unbuilt modules on by default, no locale or starter template |
| 12 | PA-5 / SAAS-5 | High | Usage metering and limits thin, default unlimited, no per-tenant usage table |
| 13 | ADM-4 | High | Admin role deletable; no last-admin or self-deactivation guard |
| 14 | SAAS-3 | High | One email = one workspace; no Google/Microsoft sign-in; duplicate email gives a 500 |
| 15 | PA-3 / SAAS-1 | High | No tenant trial or expiry; no self-serve signup |

Next in line: PA-6 (Tenants list and Overview load every Lead row: a scaling problem at millions of leads), ADM-8 (unbuilt modules requestable), ADM-18 (no help or support entry), PA-9 (support tooling), PA-7 (sandbox sends real messages).

### Suggested order for launch with 10–50 customers
1. **Before the first paying customer (≈2 weeks):** ADM-1, ADM-4, ADM-15, PA-12, SAAS-2, ADM-2, ADM-6 (hide), PA-6 query fix, SAAS-8 copy, ADM-8 hide unbuilt modules.
2. **First month:** PA-1 manual billing tab + plan definitions (PA-16), PA-2 export/offboarding, PA-3 trials, PA-4 invite-based provisioning + education template, ADM-3, ADM-5, PA-9, ADM-18, SAAS-6.
3. **Quarter:** ADM-16 Channels (DLT, WhatsApp, domain verification), Razorpay subscriptions + GST invoices, SAAS-3 Google/Microsoft sign-in, PA-5 usage table, PA-7 sandbox sink, white-label (SAAS-4).

---

## A. Workspace Settings (tenant admin)

### ADM-1 · Blocker · "All records" access silently makes someone a full workspace admin
- **Evidence:** `src/lib/repositories/auth-admin-postgres.ts:345` — `isTenantAdmin: rolePermissions?.recordAccess === "ALL" || rolePermissions?.modules?.admin === "full"`. The role dialog offers `{ value: "ALL", label: "All Records", description: "Can see all organization data" }` (`src/app/dashboard/settings/access/roles/role-dialog.tsx:87-90`) with no warning. `requireTenantAdmin` (`src/lib/server/auth.ts:293-300`) only checks `isTenantAdmin`, and every Settings page, user admin, API keys, roles and so on hang off it (`src/app/dashboard/settings/layout.tsx:14` RoleGuard "Tenant Admin").
- **Impact:** A university that gives a "Head of Admissions" or "Sales manager" role *read visibility of all leads* also gives that role full control: invite and deactivate users, change roles, create API keys, export rules, privacy erasure. This is privilege escalation through a visibility setting. The earlier label "All Records (Tenant Admin)" (N9) was softened to "All Records", which hides the effect completely.
- **Change:** Separate "Workspace administrator" (an explicit role flag or `modules.admin = full`) from record visibility. Run a migration that keeps today's admins (roles with ALL) admins only if they are flagged. Show "Administrator" as a separate, clearly worded switch in the role dialog. Add a unit test.
- **Effort:** M

### ADM-2 · High · "Invite user" sets a password instead of sending an invitation; no forced change on first sign-in
- **Evidence:** `src/app/dashboard/settings/access/users/invite-user-dialog.tsx:51,206-215` (required "Temporary Password"); `src/app/api/users/route.ts:33-45`; `src/lib/repositories/auth-admin-postgres.ts:427-456` writes `status: "ACTIVE"`, `passwordChangedAt: now` and has no must-change flag (searched `mustChangePassword|forcePasswordChange`: absent). The only system email is the password reset (`src/lib/server/system-email.ts`; the only caller of `sendSystemEmail` is `src/lib/server/password-policy.ts:193`).
- **Impact:** Admins have to choose and share a password for every person (WhatsApp, Slack), and that password stays valid forever because nothing forces a change. Customers see this as insecure and amateur in a demo. With 500 users it's a support burden. There's no "pending invitation" state and no "resend invite".
- **Change:** An invitation email with a single-use set-password link (reuse the reset-token machinery), user status `INVITED` until accepted, Resend/Revoke invitation actions, and a "must change password at next sign-in" flag for any admin-set password.
- **Effort:** M

### ADM-3 · High · Deactivated users can't be reactivated from the UI; nobody's records are handed over
- **Evidence:** `src/app/dashboard/settings/access/users/page.tsx:264` shows "Deactivate user" only when `status === 'ACTIVE'`. There's no Activate action anywhere on the page or in `edit-user-dialog.tsx` (no status field). The bulk bar only offers Deactivate (`page.tsx:313-321`). Deactivation is a plain PATCH (`src/app/api/users/[id]/route.ts`). Searched for transfer or reassign on deactivate: absent (ownership transfer exists only for views, reports and dashboards).
- **Impact:** A counsellor who leaves keeps owning their open leads, tasks and opportunities, and the dashboards don't show it. An accidental deactivation can only be undone through the database or platform support.
- **Change:** A "Reactivate" action (with the seat check that already exists server-side). A deactivation dialog that shows counts of owned open leads, opportunities and tasks, with "Reassign to ▾" (user, team queue or round-robin rule), done in one transaction and audited.
- **Effort:** M

### ADM-4 · High · No guard against deleting the admin role or deactivating the last admin or yourself
- **Evidence:** `src/lib/repositories/auth-admin-postgres.ts:572-574` `delete from "Role" where ...` with no checks. The roles panel shows a Delete button on every role, including the seeded "Tenant Admin" (`roles-panel.tsx:143-151`). `User.roleId` FK is `ON DELETE RESTRICT` (`db-bootstrap/base-schema.sql:6185`), so deleting a role in use gives an unexplained 500 "Failed to delete role". Searched for last-admin or self-deactivation guards: absent. Deactivating your own account is allowed (`users/page.tsx:130-158`). An admin can also edit the "Tenant Admin" role down to OWN records and lock everyone out of Settings (ADM-1 mechanism).
- **Impact:** A customer can lock their own workspace and need vendor support. Error messages are unhelpful.
- **Change:** System roles can't be deleted (allow renaming). Refuse deleting a role with users and say how many. Refuse removing the last active administrator or deactivating yourself.
- **Effort:** S

### ADM-5 · High · Workspace security (MFA enforcement, password rules, session timeout) can only be set by the vendor
- **Evidence:** The Settings index has no security-policy page (`src/lib/settings-pages.ts:52-56`: Approvals, Audit log, Privacy requests, Export rules, API keys). The policy editor is only in `src/app/platform-admin/security-policies/page.tsx` (password, session, `mfaEnforcementMode`, approvals, reassignment governance). Searched `src/app/api/settings` for a policy route: absent.
- **Impact:** University IT teams ask "can we require 2FA for all counsellors?" The answer today is "email us". That's unacceptable for enterprise or education procurement, and it adds support load.
- **Change:** Settings › Security & compliance › **Sign-in & security**: MFA enforcement and grace period, password rule, session timeout, failed-login lockout, all within platform-set minimums. Platform admins keep a "floor".
- **Effort:** M

### ADM-6 · High · "Enforce IP restrictions" and "Enforce audit logging" are switches that do nothing
- **Evidence:** `src/app/platform-admin/security-policies/page.tsx:383-397` card text: "Saved, but not yet enforced -- ... there's no IP-allowlist mechanism yet". IP allowlisting exists only per API key (`src/lib/server/http.ts:76`).
- **Impact:** Security questionnaires (common in university procurement) ask for an IP allowlist. Having a toggle that saves but doesn't work is a compliance risk if a sales person or admin relies on it.
- **Change:** Hide both switches until they're built. Build a workspace sign-in IP allowlist (CIDR list, admin bypass, audit) as a paid or enterprise feature.
- **Effort:** S to hide / M to build

### ADM-7 · Medium · Workspace profile is thin: 8 time zones, 5 currencies, "Hindi" that does nothing, a fixed date format, no logo, address, tax ID, fiscal year or business hours
- **Evidence:** `src/app/dashboard/settings/workspace/page.tsx:19-30` (8 zones, 5 currencies, `["hi","Hindi"]`), `:68` always sends `dateFormat: "dd/MM/yyyy"`, `:97` "Dates show as dd/MM/yyyy." (U19 **still open**). Searched for i18n/translation: absent (G8 English only), so "Hindi" changes nothing. No logo/branding upload, no company address/GSTIN, no business hours or holidays at workspace level (holidays exist only under Voice bots), no week start, no fiscal year.
- **Impact:** Offering Hindi and then showing English looks broken. International ed-tech customers (Dubai, Singapore, Africa) can't choose their time zone or currency (AED, SGD, NGN…). Reports with targets need a fiscal year (Indian universities use Apr–Mar). SLA timers can't respect working hours.
- **Change:** Full IANA time-zone list with search; ISO 4217 currencies; remove the language picker until translations exist; a date-format choice with a live example; a branding section (logo, colour); company legal details (name, address, GSTIN, for invoices and email footers); business hours and holidays used by SLA, assignment and voice bots; fiscal-year start.
- **Effort:** M

### ADM-8 · Medium · Module list shows unbuilt modules as requestable, and internal "platform administrator" wording
- **Evidence:** `src/lib/server/module-access.ts:19-40` returns every catalog row, including `COUNSELING`, `QUALITY_MANAGEMENT`, `DEVOPS_OPS`, which are marked not built (`src/lib/server/module-health.ts:51`; `migrations/0037_module_entitlements.sql:85-92`: "DevOps & Ops — Release management and operations tooling"). `workspace/modules/page.tsx:101,128-130,155` invites "Request {module}" and "Your platform administrator is notified".
- **Impact:** A paying customer can request "DevOps & Ops", or see "Learning and Counseling Operations" (which an education buyer will want) and then find it doesn't exist. "Platform administrator" means nothing to a customer; to them it's the vendor (Unnatify support). No prices or plan names are shown, so "Request" has no commercial meaning.
- **Change:** Hide modules flagged `NOT_BUILT` (and unpublished ones) from tenants. Rename to "Your plan" with the plan name, what's included and "Ask to add / upgrade" wording addressed to Unnatify. Show the price or "contact sales".
- **Effort:** S

### ADM-9 · Medium · The Settings home still shows the sidebar (two searches, two lists); no "My account" card (U8 still open)
- **Evidence:** `src/app/dashboard/settings/layout.tsx:42-44` always renders `<SettingsSidebar />`, including on `SETTINGS_HOME`. The home page itself (`settings/page.tsx`) has a search and the full list. The "Your own settings" card isn't there (only a text line).
- **Change:** As U8.
- **Effort:** S

### ADM-10 · Medium · Integrations is still one page with deep links (U2 still open; U1 fixed)
- **Evidence:** `src/lib/settings-pages.ts:76` "Phone system" → `integrations?section=phone-system`; `:85` "Email, SMS & WhatsApp" → `integrations?section=messaging`; Imports still live in `settings/integrations/section-imports.tsx`. U1 is fixed: the page now filters by real ids and modules (`integrations/page.tsx:~50-56`, comment citing module 21).
- **Impact:** Admins don't find Imports under Data. The page loads every section's data (`use-integrations-settings.tsx`, 962 lines).
- **Change:** As U2.
- **Effort:** M

### ADM-11 · Medium · Users page: no search or filter, raw statuses, mixed wording, wrong claim about emails
- **Evidence:** `users/page.tsx`: `Input` is imported but there's no search box; status shown raw uppercase (`{status}`, `:234`); headers "Last Login" and "Invite User" in Title Case; "Active Sessions -- name" and "MFA reset -- the user can log in…" use `--` (`:106,359`); the reset-link dialog says "this app doesn't send reset emails" (`:403`), which is wrong when system SMTP is set (`system-email.ts`, `login/page.tsx:303`). The invite dialog's phone help hard-codes "Plivo rings this number" (`invite-user-dialog.tsx:201`) whatever provider is connected. "Permission Template Override" is jargon (`:242`). Role chips are uppercased (`:201`).
- **Change:** Search and filters (status, role, team); readable statuses (Active, Deactivated, Invited); sentence case; correct the reset-link copy depending on SMTP; provider-neutral phone help; "Extra permissions (optional)".
- **Effort:** S

### ADM-12 · Medium · Role cards show internal keys and broken formatting
- **Evidence:** `roles-panel.tsx:175` renders `Leads: write` from raw module keys; `:189` `recordAccess.replace("_", " ")`. Uppercase tracking labels "Module Access" and "Record Data Access" (`:162,184`; U13 still open here).
- **Change:** Map keys to module names and levels to "Can edit / View only / No access"; record access to "Own records / Team's records / All records".
- **Effort:** S

### ADM-13 · Medium · User creation and the tenant's first admin aren't in the audit log
- **Evidence:** `src/lib/server/admin.ts:87-89` `createTenantScopedUser` passes no actor and writes no `createAuditLog` (unlike update and role changes at `:91-137`). Permission-template create/update/delete (`admin.ts:139-150`) also have no audit.
- **Impact:** "Who added this person?" can't be answered, which is a basic compliance question.
- **Change:** Audit user create, reactivate and deactivate, and permission-template changes.
- **Effort:** S

### ADM-14 · Low · Dead admin components remain (F5 partly open)
- **Evidence:** `src/components/admin/create-tenant-dialog.tsx` and `features-dialog.tsx`, and `src/components/roles/role-editor-dialog.tsx`, have no importers (searched `components/admin/<name>` across `src`).
- **Change:** Delete them.
- **Effort:** S

### ADM-15 · High · A data-privacy "deletion" runs immediately, without confirmation, and only on the oldest lead with that email
- **Evidence:** `src/app/dashboard/settings/security/privacy-requests/page.tsx:209-249`: the dialog has a radio "Data Deletion (Right to be Forgotten)" and an "Initiate Request" button that calls `handleCreateRequest` (`:84-99`) directly, with no confirmation, preview or approval. Server: `src/lib/repositories/privacy-postgres.ts:34-46` picks `... from "Lead" where lower(email) = $2 ... order by "createdAt" asc limit 1` and runs `runPrivacyDeleteForLead` synchronously. The dialog promises "We will search all modules for matching records" (`:222-223`), but only one Lead is matched (duplicates, cases, applications and partner contacts aren't). The success toast says "GDPR request completed" (`:95`) for an Indian (DPDP) audience. Labels are Title Case ("New Privacy Request", "Contact Email").
- **Impact:** One mis-typed email irreversibly erases a student's record with no undo. Duplicates holding the same person's data survive, so the erasure is incomplete (a compliance failure). The copy overstates what happens.
- **Change:** Step 1 "Find records" shows every match across leads (including duplicates), opportunities, applications, cases and activities. Step 2: a typed confirmation, plus the existing privileged-action approval when it's switched on. Log it. DPDP wording ("Data principal request: access / erasure / correction"). Add correction and grievance request types.
- **Effort:** M

### ADM-16 · High · Email, SMS and WhatsApp setup needs raw JSON; no sender-domain verification and no Indian DLT fields
- **Evidence:** `src/app/dashboard/settings/integrations/section-messaging.tsx:60-72` provider type is only "SMTP" or "Generic HTTP API". `:98-111` "Public Config JSON" and "Secret Config JSON" textareas. Searched `dkim|dmarc|spf`, `domain verif`: absent. Searched `\bDLT\b|dlt[A-Z]`: absent. Native WhatsApp, MSG91 or Gupshup connectors: absent (the Channels redesign, plan §4 / wave 5, isn't started).
- **Impact:** A college admin can't connect WhatsApp or SMS without a developer. In India, promotional or transactional SMS without a DLT entity and template ID is blocked by operators. Email from the customer's domain without SPF/DKIM lands in spam, which hurts admissions campaigns, the core use case.
- **Change:** Prioritise the Channels work: guided connectors (WhatsApp Cloud API / BSP, MSG91/Gupshup SMS with DLT entity ID and per-template DLT ID, SMTP/SES/SendGrid), and a sending-domain check page (show the SPF/DKIM/DMARC records to add, verify by DNS lookup, block sending until verified).
- **Effort:** L

### ADM-17 · Medium · First-run checklist still misleading (N8 still open)
- **Evidence:** `src/lib/repositories/onboarding-readiness-postgres.ts:55-91`: "Set up your first pipeline" is done when `OpportunityType` count > 0, but provisioning always seeds "Standard Opportunity" (`auth-admin-postgres.ts:641-675`), so it's ticked on day 1. "Create an automation" links to `/dashboard/automations-v2` even when the Automations module is off. "Connect a channel" goes to the top of Integrations. Missing steps: workspace profile (time zone, currency), lead statuses, assignment rules, sender verification, import.
- **Change:** As N8; make the checklist module-aware; add an education template choice at first run.
- **Effort:** S

### ADM-18 · Medium · No help, documentation, what's-new or support contact anywhere in the app (N11 still open)
- **Evidence:** The header's menu offers only "Keyboard shortcuts" (`src/components/layout/header.tsx:182-184`). Searched `mailto:|support@|help centre|docs` in layout: absent. The login footer says "Need help? Contact your administrator" (`login/page.tsx:340`), which is wrong for the administrator themselves.
- **Impact:** Every question becomes a WhatsApp message to the founder. With 50 customers that doesn't scale.
- **Change:** A Help menu: docs site link, contextual "Learn more" links on Settings pages, what's new, "Contact support" (email or WhatsApp with workspace id pre-filled), status page link.
- **Effort:** M

### ADM-19 · Medium · Developer UX and wording for API keys, audit-log filters, external push (N9 still open; G7 still open)
- **Evidence:** `security/api-keys/page.tsx:172-177` (when off): "Ask a platform admin to enable it under tenant features", a hand-made `<h1>API Keys</h1>`. The only documentation is one curl example (`:340-343`). The public API covers only `src/app/api/v1/{leads,leads-with-opportunity,opportunities,opportunity-types,apps}`, with no API reference, OpenAPI spec or sandbox. Audit log filters are free-text "Filter by Entity (e.g. LEAD)", "Filter by Action (e.g. UPDATE)", "Filter by User ID" (`security/audit-log/page.tsx:270-284`). The export button says "Export Evidence".
- **Change:** OpenAPI reference generated from the v1 routes; "Your plan doesn't include API access — ask Unnatify"; dropdowns (object, action, person picker) in the audit log; plain wording.
- **Effort:** M

### ADM-20 · Low · Whole-workspace data export isn't available to tenant admins
- **Evidence:** `src/lib/server/exports.ts:60-101` export modules are LEADS, OPPORTUNITIES, ACTIVITIES and TASKS only. Searched "full export|workspace export|download all": absent. Cases, applications, notes, files, forms submissions and settings can't be exported.
- **Impact:** Procurement asks "how do we get all our data out?" (exit clause). See also PA-2.
- **Change:** "Export all workspace data" (zip of CSVs plus files), tenant-admin only, approval-gated, audited.
- **Effort:** M

### ADM-21 · Polish · create-next-app leftovers in `public/`
- **Evidence:** `public/next.svg`, `vercel.svg`, `file.svg`, `globe.svg`, `window.svg` (unused starter assets).
- **Change:** Delete.
- **Effort:** S

### ADM-22 · Medium · Service desk settings: 7 one-click deletes with no confirmation or message
- **Evidence:** `src/app/dashboard/settings/service/desk/page.tsx:23-31` `SettingsRow` calls `onDelete` directly (aria-label "Delete item"). The `remove` handlers at `:56-63, 108, 179, 232, 331, 422, 707` delete case types, statuses, priorities, queues, SLA policies, macros and inbound addresses with no `confirm`, and show no success toast. Only knowledge-base categories confirm (`:527-532`).
- **Impact:** Deleting a queue or inbound email address by mis-click silently breaks case intake.
- **Change:** The shared confirmation (with usage counts: "12 open cases use this queue"), a specific aria-label, and a success toast. Prefer archive over delete for anything referenced.
- **Effort:** S

### ADM-23 · Medium · Information architecture: 43 pages in 11 groups, overlapping concepts, three naming systems
- **Evidence:** 43 entries in `src/lib/settings-pages.ts`. "Teams" ("Organize users for assignment and reporting", `access/teams/page.tsx:178`) vs "Sales groups" ("Organize users for routing and reporting", `access/sales-groups/page.tsx:204`), plus service-desk queues and call queues. Module catalog names differ from Settings names: "Distribution Engine" vs "Assignment rules", "Predictive Scoring" vs "Lead scoring", "Next-Best Action" vs "Recommended actions" (the page still says "Next-Best-Action isn't enabled… Ask a pla[tform admin]", `automation/recommended-actions/page.tsx:442`, and names strategies "Lead Next-Best-Action Strategy", `:146`), "AI Copilot" vs "AI assistant", "Marketing Communications" vs "Campaigns" (`migrations/0037_module_entitlements.sql:65-92`). Header mismatches: "SCIM Provisioning" vs menu "User provisioning (SCIM)" (`access/provisioning/page.tsx:100,110`); "Commission Rules" vs "Commission rules" (`rewards/commission-rules/page.tsx:169-173`). "Voice bots" in the Settings menu jumps out of Settings to `/dashboard/voice-bots` (`settings-pages.ts:80`). N10 **partly open**.
- **Impact:** A non-technical admin (a college admissions head) faces 43 pages, and the plan, the menu and the module list use different words for the same thing.
- **Change:** Merge Sales groups into Teams (a team "type"), use one glossary across modules, menu and pages, add a "Getting started" group on Settings home with the 8 pages a new workspace needs, and collapse rarely used pages (Annotations, Data catalog) into their parent feature.
- **Effort:** M

### ADM-24 · Low · Layout consistency items still open from round 2 (U10, U13, U16, U18)
- **Evidence:** Local tabs instead of `usePageTab`: lead scoring, gamification, AI assistant, recommended actions, catalog, marketplace (each has `TabsList`, 0 `usePageTab`). Hand-made headers or "Back to …" links: `data/activity-types/page.tsx:254`, `access/teams/[id]/page.tsx:197-229`, `access/partners/[id]/page.tsx:85-105`, `integrations/marketplace/page.tsx:828`, `security/api-keys/page.tsx:173`. Settings "Approvals" still not renamed (`security/approvals/page.tsx:81`). Uppercase labels remain (users 3, roles 2, opportunity types 4, gamification 9, audit log 5 `uppercase` occurrences). `--` used as a dash in 80+ strings (marketplace page alone 32).
- **Change:** As U10/U13/U16/U18/N14.
- **Effort:** M

### ADM-25 · Low · Data retention is vendor-only; tenants can't see or set it
- **Evidence:** Retention policies exist only at `src/app/platform-admin/retention/page.tsx` → `components/admin/retention-policies.tsx` ("Nothing is anonymized or deleted unless a period is set for that tenant"). No Settings page (searched `settings-pages.ts` for retention: absent).
- **Impact:** DPDP expects purpose-limited retention. Universities will ask to set "delete enquiries not converted after 2 years".
- **Change:** A read-only (later editable) "Data retention" page under Security & compliance.
- **Effort:** S (read-only)


---

## B. Platform Admin console (findings so far)

### PA-1 · Blocker · No billing, subscriptions, invoices or payments at all
- **Evidence:** Searched `src` for stripe, razorpay, subscription (only webhook/app event subscriptions), invoice (only partner payouts), MRR, churn: all absent. "Plan" is a free label (`tenants/create-tenant-dialog.tsx:151-165` Basic/Pro/Enterprise, stored uppercased at `auth-admin-postgres.ts:683`). The dialog says itself: "The plan label does not choose modules automatically" (`:181`). The plan can't be changed after creation (no route under `src/app/api/platform-admin/tenants/[id]/`; `config` is GET-only).
- **Impact:** You can't charge 50 customers, track who has paid, send GST invoices, or stop service for non-payment, except by hand in spreadsheets. Plan, bundle and limits drift apart.
- **Change:** A `Plan` table (price, seats, limits, bundle), `Subscription` per tenant (plan, seats, period, status: trialing / active / past_due / cancelled), Razorpay Subscriptions (India) with webhooks, GST invoices (GSTIN, HSN/SAC 998314, CGST/SGST/IGST), and a dunning → suspend flow. Short term (10 customers): a manual "Billing" tab per tenant recording plan, seats, renewal date, invoice number and paid status, plus renewal reminders.
- **Effort:** L (manual tab: M)

### PA-2 · High · No tenant offboarding: can't delete, export or rename a workspace
- **Evidence:** Routes under `src/app/api/platform-admin/tenants/[id]/` are config (GET), demo-data, environment, feature-flags, maintenance, module-health, modules, suspend, unsuspend, usage and users (GET). No delete, export, rename or contact-details route. `changeTenantStatus` accepts only ACTIVE/SUSPENDED (`auth-admin-postgres.ts:~760`).
- **Impact:** When a customer leaves you can't give them their data (a DPDP Act and contract expectation) or erase it at the end of the retention period. Suspended tenants accumulate forever.
- **Change:** Offboarding flow: Cancelled → full export (CSV/JSON per object plus files, a zip with a signed link) → 30/60-day grace → typed-confirmation hard delete by two admins, with a certificate of deletion. Allow renaming and editing contact details.
- **Effort:** L

### PA-3 · High · No tenant-level trial or trial expiry
- **Evidence:** Tenant status vocabulary is ACTIVE/SUSPENDED only (`src/lib/server/admin.ts:182-185` comment: trial is "reported honestly as 0"). Only per-module trials exist (`migrations/0118_module_lifecycle.sql`).
- **Impact:** You can't run "14-day free trial, then convert" for colleges and consultants, which is the usual SMB motion.
- **Change:** Tenant `trialEndsAt` with warnings at 7 and 1 day, a banner for tenant admins, "Convert to paid" / "Extend trial" actions, and an automatic read-only or suspended state at expiry.
- **Effort:** M

### PA-4 · High · Tenant provisioning: admin password typed by the vendor, every module (even unbuilt ones) on by default, no region settings, no welcome email
- **Evidence:** `create-tenant-dialog.tsx:65` defaults each module to on (`row.isCore || previous.modules[row.key] !== false`), so the 3 unbuilt modules are enabled unless switched off. `:237-247` the platform admin types the admin's password. Provisioning (`auth-admin-postgres.ts:677-740`) seeds lead statuses, one "Tenant Admin" role, one opportunity type with 4 stages, and object definitions only: no time zone, currency or company name; no starter roles (Counsellor, Team lead), teams, activity types or templates. Nothing is emailed. No audit entry in the tenant's AuditLog (module audit only).
- **Impact:** The vendor knows every customer admin's password. The first login lands in an empty, wrongly localised workspace. Unbuilt modules appear enabled.
- **Change:** Invite-link provisioning, bundle default = the chosen plan's bundle, time zone/currency/country fields, an "Education" starter template (roles, lead statuses such as Enquiry → Counselled → Applied → Admitted → Enrolled, activity types, sample templates), welcome email, and an audit entry.
- **Effort:** M

### PA-5 · High · Usage metering covers 4 limits; no per-tenant usage table, no records, AI/voice or API limits
- **Evidence:** `migrations/0119_tenant_usage_limits.sql` (users, partner logins, storage MB, monthly messages). `src/app/platform-admin/usage/page.tsx` shows platform totals only; `users.byTenant` is fetched but never shown; the description promises "storage" but none is shown. AI and voice spend is metered per tenant (`src/lib/server/voice-providers.ts:71-82`, `ai-assistant.ts:54-55` spend limits) but set by the tenant itself, against its own provider keys, and is invisible to the platform admin. Totals include demo data and SANDBOX/TEST tenants although the environment select claims "reporting/billing exclusion" (`tenants/[id]/page.tsx` environment card; `admin.ts:165-200` has no environment filter).
- **Impact:** With 50 customers you need "who is near their seat limit, who stores 40 GB, who sent 200k WhatsApps" in one table, to upsell and protect margins.
- **Change:** Usage page = one sortable table per tenant: plan, seats used/limit, leads, storage, messages this month, AI/voice spend, last activity, health. Exclude non-production tenants. Add limits for leads/records and API calls if they're priced.
- **Effort:** M

### PA-6 · Medium · Overview page is three counters built by loading every User and Lead row
- **Evidence:** `src/app/platform-admin/page.tsx:22-29` derives counts on the client; `listTenants` (`auth-admin-postgres.ts:615-627`) runs `select "tenantId" from "User"` **and** `select "tenantId" from "Lead"` (every lead in the platform) and filters in JavaScript. The 4-column grid has 3 cards and a leftover comment (`:85` "Recent Activity or Tenant List Snippet could go here").
- **Impact:** With a few million leads, the Tenants list and Overview move millions of rows on each load (seconds of latency, memory pressure on the web container). No business metrics: MRR, trials ending, renewals due, inactive tenants (churn risk), signups this month.
- **Change:** `count(*) group by "tenantId"` in SQL. An Overview with MRR/ARR, active vs trial vs past-due, renewals in the next 30 days, tenants with no login in 14 days, failed jobs and module health.
- **Effort:** S (query) / M (overview)

### PA-7 · Medium · Sandbox/Test environment flag does nothing (H3 still open)
- **Evidence:** Only references to `SANDBOX` are the route validator (`api/platform-admin/tenants/[id]/environment/route.ts:6`) and `tenantEnvironment` on the user object (`auth-admin-postgres.ts:351`). No banner, no outbound sink.
- **Impact:** A demo or sandbox workspace given to a university for UAT can send real SMS, WhatsApp, email and calls.
- **Change:** As H3: banner plus test sink for outbound channels and webhooks.
- **Effort:** M

### PA-8 · Medium · Impersonation has no customer-side consent or notification
- **Evidence:** `src/app/api/platform-admin/impersonate/route.ts` requires a reason and optional second-admin approval. The session is audited into the tenant's audit log (`src/lib/server/admin.ts:328-331`) and shows a banner (`components/layout/impersonation-banner.tsx`). Searched for tenant-side "allow support access"/consent: absent; no notification to tenant admins.
- **Change:** A tenant setting "Allow Unnatify support to access my workspace (until <date>)", an email or in-app notice to tenant admins when a session starts, and read-only impersonation by default.
- **Effort:** M

### PA-9 · Medium · Missing support tooling
- **Evidence:** Tenant detail Users table (`tenants/[id]/page.tsx` "users" section) shows name, email, role and joined, plus Impersonate, for every user including inactive ones. No status, last login or MFA state. No reset-MFA, reset-link or deactivate action from the platform side. No cross-tenant user search page (searched `platform-admin` for user search: absent).
- **Impact:** A typical ticket ("I'm locked out, which workspace am I in?") requires impersonating the admin.
- **Change:** Global user search (email → tenant, status, last login, MFA); actions: send reset link, reset MFA, unlock, resend invite.
- **Effort:** M

### PA-10 · Low · Platform audit log: hand-made header, no tenant or date filter, no export (U14/N10 partly open)
- **Evidence:** `src/app/platform-admin/audit-logs/page.tsx:108-116` custom `<h1>` "Audit Logs" (nav says "Audit log"); filters are action, type and search only; `:210` "No matching logs on this page." Server search is fixed (F8): `:63,76-80`.
- **Change:** PageHeader, tenant and date-range filters, CSV export.
- **Effort:** S

### PA-11 · Low · Tenant detail page: Title Case and mixed controls (U14 partly open)
- **Evidence:** `tenants/[id]/page.tsx` uses `SettingsSections` with 4 sections (Environment & demo, Users & usage, Feature flags, Modules), not the proposed Overview/Users/Modules/Usage/Support tabs. Labels "Suspend Tenant", "User Management", "Save Maintenance Banner", "Seed Demo Data", "Start Impersonation". Raw status badges `{tenant.status}`, `{module.status}`, plan `PRO`. Toast "`${module.name} set to ${status}`" with raw enum.
- **Change:** As U14; readable labels.
- **Effort:** M

### PA-12 · Blocker · No off-server backups (O3 deferred, "risk accepted")
- **Evidence:** `docs/UI_UX_ROUND_2_PLAN.md:542` answer to question 10: "**No backups for now.** O3 is deferred". `deploy/vps/scripts/backup-postgres.sh:10-12`: copying off-host is "left as a manual/cron step". Uploaded files (invoices, recordings, exports) aren't backed up (plan :748).
- **Impact:** Losing one VPS disk loses every paying customer's data. You can't sign a contract or answer a university's security questionnaire ("RPO/RTO?", "backup location?") with that. This decision was fine for an internal tool; it isn't fine for a commercial launch.
- **Change:** Nightly encrypted database and files backup to an Indian-region object store (S3 Mumbai, B2, etc.), 30-day retention, weekly automated restore test (`verify-backup-restore.sh` exists), and an age alert (`check-backup-age.sh` exists). State the RPO/RTO in the contract.
- **Effort:** M

### PA-13 · Medium · Maintenance and announcements are per-tenant only; no platform-wide banner or status page
- **Evidence:** Maintenance banner per tenant (`tenants/[id]/page.tsx` "Maintenance Banner" switch → `api/platform-admin/tenants/[id]/maintenance`; rendered by `components/layout/maintenance-banner.tsx`). Searched `announcement|statuspage|status page`: absent.
- **Impact:** For a planned upgrade you'd have to toggle 50 tenants by hand. Customers have no place to check "is it down?".
- **Change:** Platform announcement (all or selected tenants, schedule, severity, dismissible) and a public status page (hosted, such as Instatus or Better Stack) linked from Help.
- **Effort:** S–M

### PA-14 · Medium · Naming and copy inconsistencies in the console
- **Evidence:** Nav "Approvals" → page "Privileged Actions" with the same description as Impersonation ("Review platform access and privileged activity.", `privileged-actions/page.tsx:125`; `impersonation-review/page.tsx:77`). Nav "Schema" → "Schema Status" (`schema-status/page.tsx:67`). Nav "Audit log" → "Audit Logs". "Impersonation Review", "Pending Review", "Mark Reviewed" Title Case. Overview cards "Total Tenants" while the list says "workspaces". Tenants list says "Workspace" but the button says "Create Tenant"/"Provision New Tenant" (`create-tenant-dialog.tsx:128,133`). Usage page duplicates the Overview cards.
- **Change:** One word ("workspace" for customers, "tenant" only in code), sentence case, distinct descriptions; merge Overview and Usage.
- **Effort:** S

### PA-15 · Low · Failed jobs can't be retried or discarded; payload shown raw
- **Evidence:** `jobs/page.tsx:17-19` "The endpoint is read-only, so there is no retry or discard here"; payload rendered as JSON (`:243-246`), which may include lead PII.
- **Change:** Retry or discard with audit; mask personal fields in payload.
- **Effort:** S–M

### PA-16 · Low · Feature flags section is two switches; plan, bundles, limits and flags are four separate concepts
- **Evidence:** `tenants/[id]/page.tsx` `FEATURE_FLAG_LABELS` = API access and Sales groups only. Bundles only fill switches at creation and are never linked afterwards (`module-bundles/page.tsx:81` "Editing a bundle changes only tenants created afterwards"). Limits are set separately (`tenant-usage-limits.tsx`).
- **Impact:** Changing a customer from Starter to Pro means changing a label you can't edit, ~10 module switches, 4 limits and 2 flags by hand, with drift guaranteed.
- **Change:** Fold into PA-1: a Plan defines bundle, limits and flags; tenant overrides are shown as differences from the plan; "Change plan" applies everything in one audited transaction.
- **Effort:** M (with PA-1)


---

## C. Commercial SaaS readiness (findings so far)

### SAAS-1 · High · No self-serve signup, email verification, trial or checkout
- **Evidence:** `src/proxy.ts:40-42` redirects `/register` to `/login`; `src/lib/repositories/onboarding-readiness-postgres.ts:15` "no self-serve signup flow"; searched `verifyEmail|emailVerified`: absent. `src/app/page.tsx` redirects `/` to `/login`.
- **Impact:** Acceptable for sales-led university deals, but admission consultants and small colleges expect "Start free trial". Every new customer currently needs a platform admin.
- **Change:** Phase 2: signup → verify email → workspace wizard → trial (PA-3) → checkout (PA-1). For the first 10–50 customers, a sales-led flow plus PA-4 is enough.
- **Effort:** L

### SAAS-2 · Blocker · No terms of service, privacy policy, DPA acceptance or versioning
- **Evidence:** Searched `terms of service|termsAccepted|terms of use|privacy policy`: absent in `src`. The login page footer is only "Need help? Contact your administrator" (`login/page.tsx:339-341`).
- **Impact:** Selling to Indian universities under the DPDP Act 2023 needs a contract trail: the customer admin accepts the Terms/DPA (version, time, IP). It's also a legal-exposure issue for the vendor.
- **Change:** `LegalDocument` (type, version, url) and `LegalAcceptance` (tenant, user, version, at, ip); a blocking acceptance step for the first tenant admin and on each new version; links in the login footer and app menu.
- **Effort:** M

### SAAS-3 · High · One email = one workspace; no workspace switching; no SSO
- **Evidence:** `db-bootstrap/base-schema.sql:4372` `CREATE UNIQUE INDEX "User_email_key" ON "User"(email)` (global). Login takes email and password only (`login/page.tsx:24-28`). Creating a user whose email exists in another workspace fails with a generic 500, because `createTenantScopedUser` doesn't map 23505 (`src/app/api/users/route.ts:51`; compare provisioning, which does at `api/platform-admin/tenants/route.ts:45`). SSO is absent: `settings/access/provisioning/page.tsx:119` "This app has no SSO/SAML login of its own".
- **Impact:** Consultants and group institutions (one trust, several colleges) can't use one login for several workspaces. Google/Microsoft sign-in is expected by universities on Google Workspace or Microsoft 365. The error also hints that the email exists elsewhere.
- **Change:** Short term: a friendly 409 "This email already has an account". Medium term: Google and Microsoft OIDC sign-in per workspace (domain-restricted). Later: a membership table (user ↔ tenants) with a switcher.
- **Effort:** S (409) / L (OIDC, multi-workspace)

### SAAS-4 · High · Product name and branding are hard-coded and not white-labellable; customer-facing developer copy
- **Evidence:** `src/app/layout.tsx:16-17` title "Unnatify", description "Secure, multi-tenant CRM SaaS" (same in `manifest.ts:6-8`, which is shown when installing the PWA). "Powered by Unnatify" on public forms (`components/forms/public-form-page.tsx:32`). System email logo and alt are fixed (`system-email.ts:33-34`). The voice-bot builder placeholder has "Unnati Vidya" (`components/voice-bots/builder/conversation-panel.tsx:45`). "e.g. LeadSquared" (a competitor) in `settings/integrations/section-external-push.tsx:22`. Searched `customDomain`: absent.
- **Impact:** "Multi-tenant CRM SaaS" is engineering language in the browser tab, the install prompt and link previews. Customers can't brand public forms, emails or the login page (custom domain, logo). Some consultants and ed-tech resellers will want white-label.
- **Change:** Marketing description ("CRM for admissions and sales teams"); per-tenant logo and colour on forms, emails and the login page (via a workspace subdomain or custom domain); an option to remove "Powered by" on paid plans; replace the placeholders.
- **Effort:** S (copy) / L (white-label)

### SAAS-5 · High · Plan limits are only partly enforced and not tied to anything commercial
- **Evidence:** Enforced: seats (`auth-admin-postgres.ts:449-455` `assertSeatAvailable`), partner logins, storage and monthly messages (`migrations/0119_tenant_usage_limits.sql`), all defaulting to unlimited (NULL). Not limited: leads and records, API calls per month (only rate limiting), AI and voice usage (tenant self-capped, `ai-assistant.ts:54-55`; `voice-providers.ts:71-82`), automations, custom fields, forms. The old `TenantFeature.maxUsers/maxStorage` and `TenantConfig.userLimit/storageQuota` columns still exist and are explicitly "never enforced" (`0119` header comment), which invites confusion.
- **Impact:** Every customer is unlimited unless someone remembers to type numbers in. With a few million leads across 50 tenants, one large university could use most of the database and the WhatsApp budget.
- **Change:** Limits come from the plan (PA-1/PA-16). Add a records (leads) limit with soft warnings. Drop or rename the dead columns.
- **Effort:** M

### SAAS-6 · High · No transactional system emails apart from password reset; none branded per workspace
- **Evidence:** `sendSystemEmail` has one caller (`src/lib/server/password-policy.ts:193`). No welcome email or invitation (ADM-2), no "MFA was reset", "new sign-in from a new device", "your trial ends", "usage at 80%" email (usage alerts are in-app notifications only, `0119` header), and notifications never leave the app (G2 still open). Email logo and From are platform-fixed (`system-email.ts:12,33-34`).
- **Impact:** Security-relevant events are invisible to users. Trial, billing and usage communication needs email.
- **Change:** A small template set (invite, welcome, MFA reset, new device, password changed, trial or renewal, usage 80/100%, data export ready) using the workspace's name and logo in the body, sent from the platform domain with correct SPF/DKIM.
- **Effort:** M

### SAAS-7 · Medium · No data residency, SLA, security or accessibility statements; no DPA
- **Evidence:** Searched `data residency`, `accessibility statement`, `SLA` (customer-facing), `DPA`: absent in `src` and `docs` (customer-facing). Hosting region isn't stated in `docs/VPS_DEPLOYMENT.md`.
- **Impact:** Indian universities and government-affiliated colleges ask where data is stored (India), uptime commitment, and for a DPA under the DPDP Act. Without written answers, deals stall in procurement.
- **Change:** A one-page Trust page (hosting region, backups (after PA-12), encryption, MFA, audit, sub-processors such as Plivo, Anthropic, Groq, SMTP), a DPA template, an SLA (99.5% to start), and an accessibility statement (WCAG 2.1 AA target).
- **Effort:** S (documents)

### SAAS-8 · Medium · Leftover internal, competitor and placeholder copy visible to customers
- **Evidence:** "Unnati Vidya" in the voice-bot greeting placeholder (`components/voice-bots/builder/conversation-panel.tsx:45`), "e.g. LeadSquared" (`settings/integrations/section-external-push.tsx:22`), "Secure, multi-tenant CRM SaaS" (`app/layout.tsx:17`, `manifest.ts:8`), and "Catalog entry for … workflows; the full workspace is not yet available." (`src/lib/tenant-provisioning.ts:53-55`, shown in platform screens). Sample names "John Doe", "john@example.com", "Acme Corp" in forms (`invite-user-dialog.tsx:180,190`; `create-tenant-dialog.tsx:145,222,232`) are acceptable placeholders. Searched `TODO|FIXME|lorem|beta|coming soon`: no customer-visible hits.
- **Change:** Neutral placeholders ("Namaste {{lead.firstName}}, I'm calling from {{workspace.name}}…"), remove the competitor name, a product tagline.
- **Effort:** S

### SAAS-9 · Medium · Localisation: English only, but "Hindi" is offered; formats partly hard-coded
- **Evidence:** ADM-7; G8 still open; U12 (hard-coded ₹/$) **partly open** per the round-2 plan. No i18n library (searched `useTranslation|next-intl|i18n`: absent).
- **Impact:** For Indian education, English UI is acceptable for staff, but student-facing surfaces (public forms, unsubscribe, case survey, WhatsApp templates) should support Hindi and regional languages.
- **Change:** Translate public, student-facing pages first (forms, unsubscribe, survey); keep the staff UI in English; remove the language picker until then.
- **Effort:** M

### SAAS-10 · Low · Installable app (PWA) is a manifest only; no offline support or push
- **Evidence:** `src/app/manifest.ts` (name, icons, `start_url /dashboard`). Searched `serviceWorker`: absent in `src`; no `sw.js` in `public/`. G9 still open.
- **Impact:** Counsellors on phones in the field get no push notifications for new leads.
- **Change:** Service worker with web push for assignments and mentions (pairs with G2).
- **Effort:** M

### SAAS-11 · Low · No cookie notice
- **Evidence:** Searched `cookie consent|cookieConsent`: absent. The app sets only sign-in and preference cookies (`proxy.ts:44` `token`; `mfa_trusted_device` in `api/auth/login/route.ts:14`), which are strictly necessary.
- **Impact:** Low for the app itself. Public forms embedded on customer websites should state that no tracking cookies are set (or add consent if page-visit tracking, `PAGE_VISIT` activities, uses cookies).
- **Change:** A short cookie notice in the Privacy policy (SAAS-2); consent only if tracking scripts are added.
- **Effort:** S

---

## Prior findings status

| Item | Status | Evidence |
|---|---|---|
| U1 Integrations sections shown with module off | FIXED | `settings/integrations/page.tsx` filters by real ids and module (comment ~:50-56) |
| U2 Split Integrations | STILL OPEN | `settings-pages.ts:76,85` still deep-link `?section=`; imports in `section-imports.tsx` |
| U8 Settings home shows sidebar | STILL OPEN | `settings/layout.tsx:42-44` |
| U10 Local tabs → shared tabs | STILL OPEN | 6 pages with `TabsList` and no `usePageTab` (ADM-24) |
| U12 Workspace currency everywhere | STILL OPEN (in this area) | `rewards/commission-rules/page.tsx:214` hard-coded ₹ |
| U13 Uppercase labels / Title Case | STILL OPEN | users, roles, opportunity types, gamification, audit log (ADM-24) |
| U14 Tenant detail tabs; audit log header | PARTLY | Tenant page uses `SettingsSections` (4 sections, not the proposed 5); audit log still a hand-made `<h1>` (PA-10/PA-11) |
| U16 Hand-made settings headers | STILL OPEN | activity types, team detail, partner detail, marketplace, API keys |
| U18 Rename Settings "Approvals" | STILL OPEN | `security/approvals/page.tsx:81` |
| U19 Real date format in Workspace profile | STILL OPEN | `workspace/page.tsx:68,97` |
| N8 First-run checklist | STILL OPEN | ADM-17 |
| N9 Developer words | STILL OPEN | "tenant features", "Public/Secret Config JSON", "Filter by User ID", "Model name" free text (ADM-16, ADM-19) |
| N10 One name per thing | PARTLY | ADM-23, PA-14 |
| N11 Help where needed / Help menu | STILL OPEN | `rule-builder.tsx:384-389` strategies unexplained; service levels minutes only; no Help menu (ADM-18) |
| N12 Typed confirmation for suspend | FIXED | `tenants/page.tsx:50`, `tenants/[id]/page.tsx:306` `typedConfirmation`. New one-click deletes found in Service desk (ADM-22) |
| F5 Unused components | PARTLY | `components/admin/create-tenant-dialog.tsx`, `features-dialog.tsx`, `components/roles/role-editor-dialog.tsx` still unused (ADM-14) |
| F8 Audit log search | FIXED | server search with debounce (`platform-admin/audit-logs/page.tsx:63,76-80`); leftover "No matching logs on this page." text |
| H3 Sandbox behaves like production | STILL OPEN | PA-7 |
| G2 Notifications leave the app | STILL OPEN | SAAS-6 |
| G7 API reference | STILL OPEN | ADM-19 |
| G8 English only | STILL OPEN | SAAS-9 |
| O3 Backups | STILL OPEN (deferred by decision) | PA-12 |
| PLATFORM_ADMIN_MODULE_REVIEW: full catalog at creation, entitlements saved transactionally, impact preview, dependencies, health badges, per-handler gates | FIXED (verified: create dialog loads `/platform-admin/modules`; provisioning transaction `auth-admin-postgres.ts:677-740`; impact dialog in tenant page) | — |
| PLATFORM_ADMIN_MODULE_REVIEW "still open": Counseling/QA/DevOps not built; billing limits; usage telemetry | STILL OPEN | unbuilt modules are still offered to tenants and on by default at creation (ADM-8, PA-4); billing absent (PA-1) |

---

## Inventory

### Workspace Settings pages (43 menu entries + sub-pages)

| Page | Path | Verdict |
|---|---|---|
| Settings home | `/dashboard/settings` | Good search and descriptions; duplicated by sidebar (ADM-9) |
| Workspace profile | `workspace` | Too thin: 8 zones, 5 currencies, fake Hindi, fixed date format, no logo, business hours or fiscal year (ADM-7) |
| Modules | `workspace/modules` | Clear status, health and usage; offers unbuilt modules and "platform administrator" wording (ADM-8) |
| Appearance | `workspace/appearance` | Fine; personal setting inside admin Settings (minor IA) |
| Users | `access/users` | Sessions, reset link and MFA reset are good; password-based invite, no reactivate, no search, no record handover (ADM-2, 3, 11) |
| Teams / team detail | `access/teams`, `teams/[id]` | Works; overlaps Sales groups; hand-made header (ADM-23, 24) |
| Roles & permissions | `access/roles` | Raw keys on cards; "All records" = admin; admin role deletable (ADM-1, 4, 12) |
| Sales groups | `access/sales-groups` | Duplicates Teams concept (ADM-23) |
| Partners / partner detail | `access/partners`, `[id]` | Functional; hand-made header (ADM-24) |
| User provisioning (SCIM) | `access/provisioning` | Honest about no SSO; title mismatch "SCIM Provisioning" (ADM-23, SAAS-3) |
| Approvals | `security/approvals` | Works; name clash with other Approvals (U18) |
| Audit log | `security/audit-log` | Strong (legal hold, export, review); free-text developer filters (ADM-19) |
| Data privacy requests | `security/privacy-requests` | Dangerous: instant erasure, partial match, GDPR wording (ADM-15) |
| Export rules | `security/export-rules` | Useful; typed field key (N9) |
| API keys | `security/api-keys` | Good scopes, IP allowlist, expiry, rotation; no docs (ADM-19) |
| Objects & fields | `data/fields` | Good field types and per-type fields; title promises "objects" that don't exist |
| Lead statuses | `data/lead-statuses` | Good: categories explained, counts |
| Opportunity types & stages | `data/opportunity-types` | Good; uppercase labels (ADM-24) |
| Activity types | `data/activity-types` | Works; hand-made header; nothing seeded for new workspaces beyond system types (PA-4) |
| Product catalog | `data/catalog` | Education-specific ("universities and programs"), suits target market; local tabs |
| Duplicates | `data/duplicates` | Rules and review in one page; merge can't pick fields (H1, out of area) |
| Assignment rules | `automation/assignment-rules` | Powerful; 6 strategies with no help text (N11) |
| Lead scoring | `automation/lead-scoring` | 1,200-line page, local tabs, technical |
| Recommended actions | `automation/recommended-actions` | "Next-Best-Action" leftovers, "Ask a platform admin" (ADM-23) |
| Task playbooks | `automation/task-playbooks` | Fine |
| Service levels | `automation/service-levels` | Minutes only; breach effect not explained (N11) |
| Phone system | `integrations?section=phone-system` | Deep link, not a page (U2) |
| Call outcomes | `calling/outcomes` | Fine; confirms deletes |
| Call scripts | `calling/scripts` | Fine |
| Call campaigns / analytics | `calling/campaigns`, `[id]/analytics` | Fine |
| Voice bots | `/dashboard/voice-bots` | Leaves Settings (ADM-23); placeholder "Unnati Vidya" (SAAS-8) |
| Agent capacity | `calling/agent-capacity` | Fine |
| Service desk | `service/desk` | 7 unconfirmed one-click deletes (ADM-22) |
| Email, SMS & WhatsApp | `integrations?section=messaging` | Raw JSON, no domain verification or DLT (ADM-16) |
| Message snippets | `messaging/snippets` | Fine |
| Frequency limits | `messaging/frequency-limits` | Good explanation and module-off state |
| AI assistant | `messaging/ai-assistant` | Clear "optional, off by default"; free-text model name (ADM-19) |
| Integrations | `integrations` | Overloaded single page (U2) |
| Marketplace | `integrations/marketplace` | 1,888 lines, developer-oriented, 32 `--` strings, hand-made `<h1>` |
| Annotations | `analytics/annotations` | Fine; could live in Reports (ADM-23) |
| Data catalog | `analytics/data-catalog` | Fine; could live in Reports |
| Payout rules | `rewards/payout-cycles` | "Company Billing Identity" Title Case; fine otherwise |
| Commission rules | `rewards/commission-rules` | Hard-coded ₹; "Commission Rules" title mismatch |
| Gamification | `rewards/gamification` | Tabs inside tabs, uppercase labels (U10, U13) |

**Missing pages a SaaS admin expects:** Sign-in & security policy (ADM-5), Billing & plan (PA-1), Data retention (ADM-25), Branding/email domain (ADM-7, ADM-16), Business hours & holidays (ADM-7), Export all data (ADM-20), Support access consent (PA-8).

### Platform Admin pages (15)

| Page | Path | Verdict |
|---|---|---|
| Overview | `/platform-admin` | 3 counters, empty slot, loads all User and Lead rows (PA-6) |
| Tenants | `tenants` | Search, typed suspend; no plan, usage or last-activity columns |
| Tenant detail | `tenants/[id]` | Rich modules, impact and requests; no plan change, offboarding, billing or support actions (PA-2, 9, 11, 16) |
| Module bundles | `module-bundles` | Works; only affects creation (PA-16) |
| Marketplace | `marketplace` | Full app review and suspension tooling; fine for now |
| Approvals (Privileged actions) | `privileged-actions` | Works; name and description clash (PA-14) |
| Impersonation | `impersonation-review` | Reason, approval, 4 h expiry, review queue; no tenant consent (PA-8) |
| Audit log | `audit-logs` | Server search; no tenant or date filter, no export (PA-10) |
| Data retention | `retention` | Preview + enforce, off by default; vendor-only (ADM-25) |
| Security policies | `security-policies` | Comprehensive; two non-functional switches (ADM-6); should be tenant-editable (ADM-5) |
| Module health | `module-health` | Good cross-tenant problem list |
| Failed jobs | `jobs` | Good system-health panel; no retry (PA-15) |
| Usage | `usage` | Totals only; no per-tenant table, includes sandbox and demo (PA-5) |
| Rate limits | `rate-limits` | Useful; Title Case cards |
| Schema | `schema-status` | Useful for deploys; title mismatch (PA-14) |

**Missing for operating ~50 paying customers:** billing and plans (PA-1), trials (PA-3), offboarding and export (PA-2), per-tenant usage table (PA-5), cross-tenant user search and support actions (PA-9), platform announcements and status page (PA-13), business metrics (MRR, renewals, churn signals; PA-6), backups (PA-12).

---

## What's already good

- **Module entitlements are real, not cosmetic:** every non-core handler is gated and checked by a CI audit (`tests/module-gate-audit.test.ts`); dependencies enforced transactionally; disabling shows an impact preview and pauses/restores work (`ModulePausedItem`).
- **Seat limits are race-safe** (`lockTenantSeats` + `assertSeatAvailable` in one transaction, `auth-admin-postgres.ts:449-455`); message caps use atomic counters; 80/100% alerts.
- **Tenant provisioning is atomic** (tenant, admin, entitlements, flags, defaults in one transaction, with a real-DB smoke test, `scripts/tenant-provisioning-smoke.ts`).
- **Strong security plumbing:** MFA with backup codes and trusted devices, password policy with expiry/reuse, lockout, session revocation on role change or deactivation (`admin.ts:99-103`), timing-safe login, per-key API scopes, IP allowlist and expiry, rotation with 24 h overlap, second-admin approvals, legal hold on audit entries.
- **Impersonation done responsibly:** reason required, optional approval, 4-hour expiry, banner, audit entry in the tenant's own log, review queue.
- **Operations visibility:** request ids, structured errors with reference, Sentry, `/platform-admin/health` (DB, Redis, worker heartbeats, queue depth), dead-letter list, module health with alerts.
- **Settings index is one source of truth** (`settings-pages.ts` drives menu, home, search and breadcrumb), with module gates and keywords; most pages use the shared PageHeader, ErrorState and confirmation dialogs.
- **Honest copy in places:** usage page says when data is unavailable rather than showing zeros; SCIM page says SSO doesn't exist; modules show "Trial ends … then suspended (data kept)".
