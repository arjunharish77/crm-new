# Documentation: start here

This folder is the **single source of truth** for the Unnatify CRM, its Communications service, operations and the Unnati Vidya website (consolidated and checked against the code and `git log` on 22 Dec 2026). Every task starts here.

## How to use it

1. Read [WORKING_RULES.md](WORKING_RULES.md) (git, npm, secrets, approvals, databases, deploys, status words). They bind everyone.
2. Read [crm/CRM.md](crm/CRM.md) for the product, architecture and current status, then the **module doc** for the area you're touching (table below).
3. Check [crm/BACKLOG.md](crm/BACKLOG.md) for what's pending and its priority, and the latest entries at the end of [LEDGER.md](LEDGER.md) for what changed recently.
4. After each task: update the module doc (Done / Pending / Owner decisions), BACKLOG.md and append a dated entry to LEDGER.md, using the status vocabulary (implemented locally → locally tested → reviewed → committed → deployed → production accepted; planned, deferred (by owner), on hold, superseded, unverified).
5. Ask business decisions one at a time, recommended option first, and record the answer with its date in the module doc.

## Map

| Need | Document |
|---|---|
| Owner rules | [WORKING_RULES.md](WORKING_RULES.md) |
| Release history and new entries | [LEDGER.md](LEDGER.md) |
| Product, architecture, containers, modules, status | [crm/CRM.md](crm/CRM.md) |
| Everything pending, by priority | [crm/BACKLOG.md](crm/BACKLOG.md) |
| UI, usability and reports review with findings and fix order (23 Dec 2026) | [crm/UI_REVIEW_2026-12-23.md](crm/UI_REVIEW_2026-12-23.md) |
| Second UI review: layout, density, windows and speed, findings only (23 Dec 2026) | [crm/UI_REVIEW_2_2026-12-23.md](crm/UI_REVIEW_2_2026-12-23.md) |
| Full audit of everything, findings only, with the fix order (1 Jan 2027) | [crm/AUDIT_2027-01.md](crm/AUDIT_2027-01.md); every non-security finding with its fix: [crm/AUDIT_2027-01_FINDINGS.md](crm/AUDIT_2027-01_FINDINGS.md) |
| Old September checklist items (verified against the code 22 Dec 2026) | [crm/LEGACY_GAP_CHECKLIST_OPEN.md](crm/LEGACY_GAP_CHECKLIST_OPEN.md) |
| VPS, deploys, backups, AWS, env files, emergency switches | [ops/OPERATIONS.md](ops/OPERATIONS.md) |
| Step-by-step runbooks (kept in place) | [runbooks/BACKUP_AND_RESTORE.md](runbooks/BACKUP_AND_RESTORE.md), [runbooks/REBUILD_ON_NEW_HOST.md](runbooks/REBUILD_ON_NEW_HOST.md), [runbooks/RESTRICTED_LOGIN_RELEASE.md](runbooks/RESTRICTED_LOGIN_RELEASE.md), [runbooks/SECRET_KEYS.md](runbooks/SECRET_KEYS.md), [runbooks/MONITORING.md](runbooks/MONITORING.md), [runbooks/UNDER_ATTACK.md](runbooks/UNDER_ATTACK.md), [runbooks/COMM_SES_EVENTS_DLQ.md](runbooks/COMM_SES_EVENTS_DLQ.md) |
| What past releases needed and changed (record only) | [ops/PAST_RELEASES.md](ops/PAST_RELEASES.md) |
| Unnati Vidya website | [unnatividya/UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| Where every old document went | [ARCHIVE_MAP.md](ARCHIVE_MAP.md) |

### Module docs

| Module doc | Covers |
|---|---|
| [core-records.md](crm/modules/core-records.md) | Leads, opportunities, activities, tasks, lists, views, custom fields, statuses, do-not-contact flags, phone standard |
| [access-permissions.md](crm/modules/access-permissions.md) | Roles, permission templates, field rules, record scope, ownership, admins, sign-in security |
| [telephony.md](crm/modules/telephony.md) | Click-to-call, hidden numbers, dispositions, call centre, recordings, custom connector (MCube), Plivo, inbound popup; [call transcripts and summaries](crm/CALL_TRANSCRIPTION_PLAN.md) (planned, models tested) |
| [voice-bot.md](crm/modules/voice-bot.md) | Voice bots (live since 28 Oct 2026, off by default; quality test owed) |
| [whatsapp.md](crm/modules/whatsapp.md) | WhatsApp chat, templates, automation step; [setup guide](crm/WHATSAPP_SETUP.md) |
| [communications-email.md](crm/modules/communications-email.md) | Communications service, SES, send intent, senders, domains, routing, credits, templates/builder, campaigns, approvals, preferences, Send email |
| [marketing.md](crm/modules/marketing.md) | Legacy campaigns, journeys, frequency limits, cost/ROI, messaging Channels plan |
| [automations.md](crm/modules/automations.md) | Automation engine and steps |
| [applications-catalog.md](crm/modules/applications-catalog.md) | Applications, catalogue, eligibility, documents, reminders, admissions suite plan |
| [service-desk.md](crm/modules/service-desk.md) | Cases, SLA, macros, surveys, knowledge base; [support inbox plan](crm/SUPPORT_INBOX_PLAN.md) (planned, not started) |
| [internal-tickets.md](crm/modules/internal-tickets.md) | Tickets between staff: categories, chat, team notes, deadlines, approval; [plan and decisions](crm/INTERNAL_TICKETS_PLAN.md) |
| [portals.md](crm/modules/portals.md) | Portals: builder, staging and live, own web addresses, sign-in of visitors, forms, files, fees and gateways, SMS providers; [plan and decisions](crm/PORTALS_PLAN.md) |
| [first-contact.md](crm/modules/first-contact.md) | First calls to new leads, booking pages, phone and browser alerts, campaigns that dial on, results to Meta and Google; [plan and decisions](crm/FIRST_CONTACT_PLAN.md) |
| [reports-analytics.md](crm/modules/reports-analytics.md) | Reports, dashboards, schedules, email/campaign analytics |
| [data-import-export.md](crm/modules/data-import-export.md) | CSV import and wizard, exports, privacy exports |
| [integrations-api.md](crm/modules/integrations-api.md) | API v1, API keys, SCIM, webhooks, forms, external push, marketplace, website push; [lead sources and capture rules](crm/LEAD_SOURCES_PLAN.md) (live since 31 Dec 2026) |
| [mcp.md](crm/modules/mcp.md) | MCP server for AI apps (Claude, ChatGPT) and automated agents: version 2 deployed 27 Dec 2026 (`sha-fa03a99`); on for the demo workspace only |
| [platform-admin.md](crm/modules/platform-admin.md) | Tenants, modules, Super Admin, health, emergency suspension, demo workspace |
| [security-secrets.md](crm/modules/security-secrets.md) | G5 keyring, DB roles, RLS, audits, scanning, privacy and legal (DPDP) |
| [branding-domains.md](crm/modules/branding-domains.md) | Tenant branding, custom CRM subdomains, on-demand TLS |
| [ui-design-system.md](crm/modules/ui-design-system.md) | Design standard, UI rounds, state of each UI package UI-04…UI-24 |
| [DESIGN_SYSTEM.md](crm/DESIGN_SYSTEM.md) | **Read before any screen work.** Which shared component to use for each job, sizes, the settings layout, windows, tabs, speed, phone and dark mode, wording, and the checklist before calling a screen done |
| [ai-ml.md](crm/modules/ai-ml.md) | AI assistant, scoring, ml-service, ML fix plan |
| [help-centre.md](crm/modules/help-centre.md) | Public help pages at `/help`: how to write a page, take the pictures, and keep both up to date |
| [rewards.md](crm/modules/rewards.md) | Gamification, partner payouts, commission |

## The archive rule

All older plans, ledgers, handoffs, reports and evidence were moved to **`docs-archive/`** at the repo root (git-ignored, kept only on the owner's machine), mirroring their old locations (`docs-archive/crm-repo/docs/…`, `docs-archive/crm-repo/root/…`, `docs-archive/crm-repo/apps-unnatividya-docs/…`, `docs-archive/outer-workspace/…`). [ARCHIVE_MAP.md](ARCHIVE_MAP.md) lists every file and the new doc that covers it.

- **Read the archive only when something here is unclear or contradictory**, then fix the doc here so the next person doesn't need the archive.
- Never write new content into the archive and never move files back out of it (copy facts into the new docs instead).
- Code comments still mention old doc paths (for example `docs/communications-p3/reports/WP-3P-FIXES-REPORT.md`); find them through ARCHIVE_MAP.md.

## Kept in place (not archived)

- `README.md`, `AGENTS.md`, `CLAUDE.md` at the repo root; component READMEs (`deploy/vps/README.md`, `deploy/aws/p1/README.md`, `ml-service/README.md`, `voice-bot/README.md`, `public/brand/README.md`, `tests/fixtures/communications/README.md`); `docs/runbooks/*` (scripts and `.env.example` files point at them).
- `ui-audit-2026-09/` (git-ignored output folder of the `scripts/ui-*.cjs` browser smokes; `scripts/ui-ai-report-smoke.cjs` reads a file in it).
- `apps/unnatividya/docs/FACTS_RECHECK_2026-11-30.json` (read by the website CI smoke `prepared-updates-batch-smoke.mts`).
- `apps/unnatividya/design_handoff_unnati_vidya/` (design asset package), `apps/unnatividya/AGENTS.md` and `CLAUDE.md`.
- Outer workspace `/Users/arjunh/Documents/crm/docs/` commercial pricing sheet (referenced from [crm/CRM.md](crm/CRM.md)).
