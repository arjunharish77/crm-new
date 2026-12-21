# Access and permissions

Roles, role module levels, permission templates (template actions), field rules, record scope (own / team / all, shares), ownership, workspace admins, partner roles, sign-in security (MFA, IP allowlist, sessions, password policy), SCIM and API keys' access side.

## What it is

Each user has a role (module levels per module: none / view / edit / full, plus Admin & Settings) and optional permission templates that narrow actions per record type (lead, opportunity type, activity type) and set field rules (hidden / read-only). Record scope decides which records a user sees (own, team, all, plus record shares). Workspace admins are exempt from template actions. Platform admins are separate (see [platform-admin.md](platform-admin.md)).

## How it works

- **Module levels** (`module-access.ts`, `effectiveModuleLevels`): view/export = read, create/edit/import = write, delete = full. Role module permissions are enforced on the server (round-1 decision, Oct 2026). "Lead View off" closes the Leads module.
- **Template actions** (`src/lib/template-actions.ts`, `src/lib/server/template-access.ts`, since `ae8d52b`): an unconfigured scope means not limited; a configured scope allows only ticked actions; a later template wins; admins exempt. Opportunity-type and activity-type View off filters records everywhere (`applyRecordScopeClause`, `applyActivityScopeClause`, report builder). Create/edit/delete checked on lead, opportunity and activity routes (including share, contact flags, bulk status/delete); import per lead or row type; export refused for leads, denied types left out of opportunity/activity files. `AccessDeniedError` → 403.
- **Field rules** (`field-permissions.ts`, shared map `src/lib/field-permission-map.ts`): hidden fields are masked in reads, search, history (including `customFields.<key>`) and exports; creating keeps ignoring field rules on main fields (as before). Hidden phone drives hidden-number calling (see [telephony.md](telephony.md)).
- **Global search:** module gating, only visible fields matched, results masked.
- **Owner change** (single and bulk): needs module write + template Edit + Owner field not read-only/hidden (checked in both module-wide and typed scopes).
- **Notes:** read needs module read; add/edit/delete/pin need module write.
- **Record scope:** shared `report-scope.ts` / `record-scope.ts` give lists and reports the same rules (tenant, own/team/all, record shares, merged records).
- **UI follows the server (deployed in `05c5c97`, 22 Dec):** `useRecordAccess()` (`src/hooks/use-record-access.ts`) hides or disables Create, Export, Edit, Status, Owner, Add note, Disposition/Log activity, Create opportunity, bulk actions, Kanban drag, header Create menu by module level and template actions; `useCanCreateAnyType` hides create entries when no type allows Create; nothing hidden before the user loads. Server enforcement is unchanged (UI only hides). Import stays admin-only.
- **Admins:** tenant admin = role with Admin & Settings Full (`isTenantAdminPermissions`, `TENANT_ADMIN_ROLE_SQL`); partner roles can't have Admin & Settings other than none; every workspace keeps at least one admin (phase A decision 1).
- **Sign-in security** (phase A A1): TOTP 2FA (platform admins must enrol; `ALLOW_PLATFORM_ADMIN_WITHOUT_MFA=true` waives it locally only), MFA backup codes, password policy, session revocation, HttpOnly cookie sessions, tokens without a `sid` refused, sign-in IP allowlist with a per-workspace partner switch (API keys and SCIM unaffected), forced password change for admin-created users, partner logins and first workspace admins (P1 decision). Login lockout and abuse alerts.
- **SCIM** (B13) and **API keys** (B12–B15): delegated credentials act in their saved scope; see [integrations-api.md](integrations-api.md).

## Owner decisions

- Round-1 UI/UX plan (3 Oct 2026): enforce role module permissions on the server; form/automation archive and delete limited to the creator or an admin.
- Audit remediation (8 Sep 2026): user/role administration is **Tenant Admin only**; export approval and protected/sensitive-field visibility are governed by the permission-template system.
- Phase A (3–4 Dec 2026): **1** keep admin only where Admin & Settings was never set; every workspace keeps at least one admin; **2** forms managed by admins only (creation included); **3** automations published by admins only, journeys by admins or Marketing = Full; **7** build the sign-in IP allowlist in phase A, partners via a per-workspace switch, API keys and SCIM not affected; **8** SCIM may deactivate or delete admins; **12** webhook and app-action steps published by admins; **26** export approvals apply to every export including scheduled reports; **27** audit-log export admins only; **29** catalogue editing admins only.
- Permissions audit (16 Dec 2026, decisions A–E): (A) **creator owns** records created in the CRM, rules don't override (API keys, public forms, website push and imports keep assignment rules); (B) **enforce template actions**; (C) search, owner change and notes as described above; creating keeps ignoring field rules on main fields; (D) the owner ran the read-only template query before release (2 configured scopes, both in UNext template "Sales User - Phone Masked": lead view+export, activity:Call view only) — released anyway as `ae8d52b` (the owner's decision on that template is not recorded; see Pending); (E) release separately after `efd80e7`.
- 21 Dec 2026: "complete 1, 2, and 3" (permission-aware buttons, hidden-number gaps, smarter phone import).

## Done

| Item | Status | Release |
|---|---|---|
| Field-permission enforcement + own/team/all scope across list/detail/export (audit WP04), HttpOnly cookie sessions + SSE reauth (WP05), RLS policy parity on all tenant tables (WP07, enforcement off) | deployed | Sep–Oct 2026 |
| Phase A A1 (auth, 2FA, IP allowlist, secrets at rest), A6 (admin-only settings sweep), tenant-admin roles (0150) | deployed | `c606f5e` (13 Dec) |
| Permissions enforcement and creator ownership; template actions enforced; search/owner/notes fixes; linked-lead masking fix | deployed | `sha-ae8d52b` / `sha-efd80e7` (16 Dec) |
| Permission-aware buttons (`useRecordAccess`, `useCanCreateAnyType`) + review fixes (Kanban drag guard, owner rule both scopes, Disposition not tied to Activities rights) | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |

## Pending

- UNext template "Sales User - Phone Masked": under enforcement that user can't create/edit/delete/import leads nor create/edit Call activities. **Owner ruling 16 Dec: "Normal sales rep"** — the owner ticks Lead View/Create/Edit and Call View/Create/Edit on the template (Delete/Import/Export as wanted); the phone-masking field rule stays. Pending: confirm the ticks were made (owner, browser).
- Last-admin guard, can't deactivate yourself, admin role deletable, deleting an in-use role gives a server error, reactivating deactivated users and handing over their records (ADM-3, ADM-4; phase C) (audit §4.3; phase A §7).
- Customer-set security policy (their own MFA/password/session rules) (ADM-5; phase C).
- One email can belong to only one workspace (adding an existing user elsewhere fails with a server error); Google/Microsoft sign-in (OIDC) then SAML (SAAS-3, MH-13; phase G) (audit §4.3, §7.2).
- Sign-in history view (B09 parity item: active sessions are not sign-in history) (UI review §6.3).
- Run the phase A plan's curl IP check before any customer enables the IP allowlist (phase-a HANDOFF §5).
- Platform admins' 2FA enrolment on production (owner; phase-a HANDOFF, still listed as owed).
- Background jobs rebuild the user without the MFA gate (phase A parked minor) (phase-a HANDOFF §6).
- Database row-level security enforcement (`ENFORCE_TENANT_RLS=true`, `crm_app` without BYPASSRLS) only after a full staging test (phase F; S5; D5). Known blockers: MfaBackupCode queries relying on bypass, F2 email column, `processDueAutomationJobs` context, linked-record names (phase A M5, since fixed), export downloads don't re-check access (messaging M-16, unverified).
- Cross-module task permission scoping for partner users and case/applicant contexts (old checklist #31; verified 22 Dec 2026: not applicable until applicant/counselling contexts exist). Permission review centre (#120) and automated RBAC matrix test (#213) — [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).
- Browser checks: IP allowlist page, 2FA enrol (owner).

## Known issues / risks

- UI hiding (21 Dec) is cosmetic; the server remains the authority. Users with stale browsers may still see buttons until reload.
- Partner and impersonation flows need real-account acceptance (UI-24).

## Where the code is

`src/lib/server/{module-access,field-permissions,template-access,record-scope,report-scope,auth,login-flow,mfa,totp,sessions,security-policy,password-policy,workspace-networks,partner-access,tenant-guard,privileged-actions}.ts`, `src/lib/{template-actions,field-permission-map}.ts`, `src/hooks/use-record-access.ts`, `src/app/dashboard/settings/access/`, `src/app/dashboard/settings/security/`, `src/components/roles/`. Migrations 0031, 0150, 0151–0152 (A1). Tests `tests/template-actions.test.ts`, `tests/ui-permission-buttons.test.ts`, smoke `scripts/creator-owner-smoke.ts`, `scripts/tenant-admin-roles-smoke.ts`.

## Older sources

`PHASE_A_STOP_SHIP_PLAN.md`, `phase-a/a1-auth.md`, `a6-remaining.md`, `phase-a/work-log/final-review/security.md`, `25_AUDIT_REMEDIATION_PLAN.md` (WP02–WP05, WP07), `crm-audit-bundle*/CRM_COMPREHENSIVE_AUDIT.md`, `communications-p2/LEDGER.md` (16, 21 Dec), `UI_UX_IMPROVEMENT_PLAN.md`.
