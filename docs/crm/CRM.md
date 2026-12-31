# Unnatify CRM: product and architecture

Status as of 22 Dec 2026. Pending work is in [BACKLOG.md](BACKLOG.md); each area has a module doc in [modules/](modules/). Release history is in [../LEDGER.md](../LEDGER.md#production-release-history).

## What it is

A multi-tenant CRM ("Unnatify", app at `https://app.unnatify.com`) sold first to Indian education buyers (online-degree aggregators, ed-tech sales teams, study-abroad consultancies), while staying usable as a general small-business CRM. It covers leads, opportunities, activities and tasks, telephony (click-to-call, call centre, dialler integrations), email (own Communications service on Amazon SES with client domains, campaigns, templates), marketing journeys, automations, applications and catalogue, service desk, reports, partner payouts and gamification, AI assistant, voice bots (on hold) and a platform-admin layer for running many workspaces.

**Owner decisions that shape the product** (product readiness audit §10, 3 Dec 2026; numbers kept):
- **Decision 1 – target market:** "Both: education first". Benchmarks: LeadSquared Education, Meritto, ExtraaEdge, Salesforce Education Cloud; general SMB: Zoho, Freshsales, HubSpot, Pipedrive.
- **Decision 2 – launch scale:** "Medium: 10–50 customers" in 6–12 months (about 50 workspaces, up to 500 users, a few million leads, 50K+ campaigns). Only 2–3 customers at launch (decision 7 note).
- **Decision 3 – billing (Q1):** invoice manually first; per-workspace plan limits set by the platform admin; Razorpay subscription billing a few months later.
- **Decision 4 – first segment (Q2):** aggregators and ed-tech first; launch after phases A–C; admissions suite (phase E) after launch.
- **Decision 5 – backups (Q3):** S3-compatible bucket in India, encrypted nightly, 30-day retention, weekly restore test (supersedes the October "no backups" choice).
- **Decision 6 – ML scores (Q4):** rule-based now; model scoring off until ML-1…ML-5 are fixed after launch.
- **Q5 – onboarding:** sales-led (platform admin creates workspaces); self-serve deferred.
- **Decision 7 – hosting (Q6):** current VPS (4 vCPU / 16 GB / 200 GB NVMe), upgraded later.
- **Decision 8 – branding (Q7):** full white-label (subdomain or custom domain, branded login, logo/colours, system email from the customer's domain, no Unnatify mention). Partly built: see [branding-domains.md](modules/branding-domains.md).
- **Decision 9 – voice bot (Q8):** parked ("still in build mode … won't enable now for tenants"); module off by default.
- **Decision 10 (Q9):** approve, start phase A (done).
- **Communications launch line (12 Dec 2026, P0-28):** customer go-live waits for the new Communications module, spec phases P0–P3 (SES system and business email, full email campaigns). Official WhatsApp (P4–P5) follows after launch.
- Earlier capacity target (8 Sep 2026, `CAPACITY_REQUIREMENTS.md`): 500 peak users, 2,000,000 leads, largest tenant 250 users. Superseded in timing by decision 2, still the long-run sizing target.

## Live tenants (22 Dec 2026)

- **Unnati Vidya** — the owner's own institute; first workspace sending email from its own domain (`unnatividya.com`, sender `admission@unnatividya.com`), route SES since 15 Dec 23:39 IST.
- **UNext** — created 15 Dec 2026 by the platform admin; uses MCube custom dialler; Communications email modules on; client-domain onboarding (onlinemanipal.com, smu.onlinemanipal.com) and custom CRM subdomain `crm.u-next.com` pending.
- **Demo Tenant** — seeded demo workspace (`npm run demo:seed`); lost its seeded manual call/email activities in migration 0206 (reseed pending).

## Architecture

```
Internet ── Caddy (80/443, on-demand TLS for verified tenant subdomains)
             ├─ app.unnatify.com  → web (Next.js 16.4.6, port 3000)
             ├─ unnatividya.com   → unnatividya-web (separate Next.js app, own DB)
             ├─ /voice-bot/*      → voice-bot (Python, Pipecat) WebSocket
             └─ /api/internal/*   → 404 publicly (internal APIs only on private networks)

web ─┬─ postgres (PostgreSQL 16, RLS policies, restricted login crm_app)
     ├─ redis (BullMQ queues, rate limits, realtime)
     ├─ ml-service (Python, internal only; model scoring off)
     └─ comm-net ── communications-sender / -events / -provisioner ── comm-redis
worker (BullMQ, same image as web) ── postgres, redis
```

- **Code:** one Next.js app (App Router) for UI and API (`src/app`, `src/app/api`, about 100 API route groups), server logic in `src/lib/server` and `src/lib/repositories`, worker entry from the job registry (`src/lib/server/job-registry.ts`). TypeScript, Radix/shadcn UI + Tailwind design system.
- **Database:** PostgreSQL 16; schema built from `migrations/` (0001–0207; 0174 and 0192 unused; two files share 0015: `0015_file_storage.sql` and `0015_pre_vps_cleanup.sql`) on a base schema (`base-schema.sql`, Supabase-era origin). RLS policies on all tenant tables; the app login `crm_app` is restricted (no superuser/DDL/TEMP) since B2-6 (15 Dec 2026) but keeps BYPASSRLS until phase F (owner decision D5).
- **Queues:** Redis + BullMQ; one worker container; jobs classified into workload classes in the job registry (about 60+ recurring jobs after Communications).
- **Files:** private app files in S3 (`unnatify-crm-files-433464105528`, ap-south-1) since 13 Dec 2026 (`FILE_STORAGE_DRIVER=s3`); ml-service model artifacts stay on the local `app-storage` volume.
- **Secrets:** G5 keyring file (`/opt/unnatify-secrets/crm/secret_keyring`, v2 envelope encryption bound to tenant and purpose). See [security-secrets.md](modules/security-secrets.md).
- **Runtime:** Node 24 / npm 11; React 19.2; Next.js 16.4.6 (read `node_modules/next/dist/docs/` before writing Next code: breaking changes).
- **Hosting:** one VPS (`srv1626934`, `/opt/unnatify-crm`), Docker Compose (`deploy/vps/docker-compose.yml`). Operations: [../ops/OPERATIONS.md](../ops/OPERATIONS.md).

### Containers (deploy/vps/docker-compose.yml)

| Service | Role |
|---|---|
| `postgres` | CRM database (and the website's separate database) |
| `redis` | CRM queues/cache |
| `web` | Next.js CRM app (UI + API) |
| `worker` | BullMQ worker (automations, communications outbox, reports, exports, imports, housekeeping, comm jobs) |
| `ml-service` | Python scoring/NBA service (internal; model scoring off) |
| `voice-bot` | Python voice-bot service (Pipecat; module off; on hold) |
| `unnatividya-web` | Unnati Vidya website |
| `unnatividya-crm-worker` | Website → CRM lead sync worker (profile; do not start until sync is enabled) |
| `caddy` | HTTPS reverse proxy, maintenance page, on-demand TLS |
| `backup` | One-off encrypted off-server backup runner (ops profile) |
| `migrate` | One-off migration runner as `crm_owner` |
| `communications-sender`, `communications-events`, `communications-provisioner`, `comm-redis` | Communications service (profile `comm`), image `unnatify-comm` |

Networks: `data-pg`, `data-redis`, `ml-net`, `voice-net`, `edge`, `backup-egress`, `comm-redis-net`, `comm-net`, `comm-egress`.

### Repository layout

| Path | Contents |
|---|---|
| `src/` | CRM app (pages, API routes, server libs, components, hooks) |
| `apps/communications/` | Communications service (sender/events/provisioner roles) |
| `packages/communication-contracts/` | Shared signed-request contracts and recipient hashing |
| `apps/unnatividya/` | Unnati Vidya website (independent; see [../unnatividya/UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md)) |
| `ml-service/` | Python ML service |
| `voice-bot/` | Python voice-bot service |
| `migrations/` | SQL migrations |
| `scripts/` | migrations runner, smokes (`*-smoke.ts`, `*-e2e.ts`, native checks), ops tools, demo seeding, UI browser smokes (`ui-*.cjs`, output to `ui-audit-2026-09/`) |
| `tests/` | Vitest unit tests (`tests/**/*.test.ts`) |
| `deploy/vps/` | Compose, Caddyfile, deploy/backup/keyring scripts, env examples |
| `deploy/aws/p1/` | Read-only AWS event-pipeline verifier (retired provisioning scripts) |
| `docs/` | This documentation |

## Modules

Module keys (entitlements per workspace, set by the platform admin): CORE, LEADS, OPPORTUNITIES, ACTIVITIES, TASKS, LISTS, VIEWS, FORMS, AUTOMATIONS, DISTRIBUTION, MARKETING, JOURNEY_ORCHESTRATION, REPORTS, ANALYTICS, DASHBOARD, GAMIFICATION, PAYOUTS, PARTNERS, PREDICTIVE_SCORING, NEXT_BEST_ACTION, AI_COPILOT, DATA_PLATFORM, MARKETPLACE, SERVICE_DESK, PRODUCT_CATALOG, TELEPHONY, VOICE_BOT, SECURITY_ADMIN, COMMUNICATIONS_EMAIL (+ `_BULK`, `_WORKFLOW`, `_API`, `_CAMPAIGNS`, domains feature). Not built (listed, cannot be enabled): COUNSELING, QUALITY_MANAGEMENT, DEVOPS_OPS. Off by default: VOICE_BOT and the Communications keys (missing row = off).

| Area | Module doc | Overall status (22 Dec 2026) |
|---|---|---|
| Leads, opportunities, activities, tasks, lists, views, custom fields, statuses, contact flags, phone standard | [core-records.md](modules/core-records.md) | deployed (21 Dec UI work in `05c5c97`) |
| Roles, permission templates, field rules, record scope, ownership | [access-permissions.md](modules/access-permissions.md) | deployed; permission-aware buttons in `05c5c97` (22 Dec) |
| Telephony (click-to-call, hidden numbers, dispositions, call centre, recordings, MCUBE/custom, Plivo, popup) | [telephony.md](modules/telephony.md) | deployed; phone fill from linked calls and Applications click-to-call in `05c5c97` (22 Dec) |
| Voice bot | [voice-bot.md](modules/voice-bot.md) | deployed 28 Oct, off by default; silences fixed in `dfa57c8` (23 Dec); a phone test and the recognition comparison are owed |
| Communications service and email | [communications-email.md](modules/communications-email.md) | deployed; Unnati Vidya live on SES; Piece 3 Batch C/D + migration 0207 in `05c5c97` (22 Dec) |
| WhatsApp | [whatsapp.md](modules/whatsapp.md) | Meta part deployed in `b0b244f` (25 Dec), off until switched on; W9 to W17 (inbox, campaigns, every template type, log, reports) deployed 27 Dec 2026 (`sha-9b80988`); Engati deferred by owner |
| Marketing (legacy campaigns, journeys, frequency limits, cost/ROI) | [marketing.md](modules/marketing.md) | deployed |
| Automations | [automations.md](modules/automations.md) | deployed |
| Applications and catalogue | [applications-catalog.md](modules/applications-catalog.md) | deployed (phase 1–6); admissions suite planned (phase E) |
| Service desk | [service-desk.md](modules/service-desk.md) | deployed |
| Internal Tickets | [internal-tickets.md](modules/internal-tickets.md) | deployed 30 Dec 2026, `sha-3a1b4fa`; off until switched on per workspace |
| Portals | [portals.md](modules/portals.md) | both builds locally tested, reviewed 30 Dec 2026, migrations 0220 to 0229, all approved for production; committed `e9ecaac` and `96c24af`, not deployed; off until switched on per workspace |
| First contact | [first-contact.md](modules/first-contact.md) | locally tested, reviewed 31 Dec 2026; migrations 0231 to 0235 approved for production by the owner on 31 Dec 2026; off until a rule, a booking page or a dialler campaign is made |
| Reports and analytics | [reports-analytics.md](modules/reports-analytics.md) | deployed |
| Import/export | [data-import-export.md](modules/data-import-export.md) | deployed; smarter phone import in `05c5c97` (22 Dec) |
| Integrations and API | [integrations-api.md](modules/integrations-api.md) | deployed |
| Platform admin, tenants, modules | [platform-admin.md](modules/platform-admin.md) | deployed |
| Security and secrets | [security-secrets.md](modules/security-secrets.md) | deployed (G5 steps 1–5; step 6 due 15 Jan 2027) |
| Branding and custom domains | [branding-domains.md](modules/branding-domains.md) | deployed; custom subdomains switched on 16 Dec; first live domain waiting on UNext DNS |
| UI and design system | [ui-design-system.md](modules/ui-design-system.md) | review of 23 Dec 2026 built and browser checked, deployed 25 Dec 2026 (`b0b244f`), production accepted by the owner 26 Dec 2026; what is left per package is in the module doc |
| AI assistant, scoring, ML service | [ai-ml.md](modules/ai-ml.md) | AI assistant deployed; model scoring off |
| MCP server: AI apps (Claude, ChatGPT) and automated agents | [mcp.md](modules/mcp.md) | version 1 deployed 27 Dec 2026 (`sha-9b80988`), version 2 the same day (`sha-fa03a99`); off for a workspace until switched on, on for the demo workspace |
| Rewards (gamification, payouts, commission) | [rewards.md](modules/rewards.md) | deployed |
| Help centre (public pages at `/help`) | [help-centre.md](modules/help-centre.md) | deployed 28 Dec 2026 (`sha-2a316c8`) |

## Status overview

- **Production:** CRM `sha-3a1b4fa` (30 Dec 2026, 00:11 IST, health read 00:12, migration 0219, rollback `sha-5f881b7`; production accepted by the owner 30 Dec 2026); before it `sha-5f881b7` (28 Dec 2026, about 23:20 IST, no migration, rollback `sha-2a316c8`; production accepted by the owner 30 Dec 2026); before it `sha-2a316c8` (health output 28 Dec 2026 21:08 IST, migrations 0215 to 0218, rollback `sha-fa03a99`; production accepted by the owner 30 Dec 2026); before it `sha-fa03a99` (27 Dec 2026 04:07 IST, rollback `sha-9b80988`: steps in the LEDGER entry; production accepted by the owner 30 Dec 2026), Communications `sha-f99273c` (rollback `sha-f0458a2`), voice-bot rebuilt from `dfa57c8`, migrations through 0214: LEDGER, 27 Dec 2026.
- **Working tree:** everything up to `3a1b4fa` is deployed since 30 Dec 2026. Committed as `e9ecaac` and not deployed: the Portals module with SMS providers, its second build and fields for applications (30 Dec 2026, migrations 0220 to 0229). The one-line correction of its CI check is `96c24af` (31 Dec 2026, CI green). Committed as `c1b9217` and not deployed: lead sources and capture rules (31 Dec 2026, CI green, migration 0230, approved for production). In the next commit: faster first contact (31 Dec 2026, migrations 0231 to 0235, approved for production).
- **Program phases** (from the product readiness audit, 3 Dec 2026): A stop-ship — **done and deployed** (13 Dec); B operate safely — backups and restricted login done, the rest on hold; C first segment — partly done through Communications and branding; D usability, E admissions suite, F scale and foundations, G SMB and delighters — planned. After launch: Razorpay billing, the ML fix, the voice bot. Details: [BACKLOG.md](BACKLOG.md).
- **Communications:** P0 exit recorded 15 Dec; P1 deployed and integration tested, Phase J canary ended early (16 Dec) by owner decision; P2/P3 live for Unnati Vidya; WhatsApp (P4/P5) through Meta deployed 25 Dec, the second part 27 Dec; P6 planned.

## Commercial pricing

The commercial pricing sheet (proposed plan "CRM Growth", INR 49,000/month base, add-ons) lives in the **outer workspace**, not in this repo: `/Users/arjunh/Documents/crm/docs/crm-commercial-pricing-sheet.{md,docx,pdf,html}`, generated by `/Users/arjunh/Documents/crm/docs/generate-pricing-docs.js`. It was written in the Supabase era and describes modules generically; re-check it against current modules before sending it to a client. The platform's email price is INR 0 per credit for now (16 Dec 2026 decision; see [communications-email.md](modules/communications-email.md)).

## Older sources

Archived (see [../ARCHIVE_MAP.md](../ARCHIVE_MAP.md)): `00_ROADMAP.md`, `01`–`11` (Supabase era, VPS migration), `PRODUCT_READINESS_AUDIT.md` and `product-readiness-audit/01–08`, `PHASE_A_STOP_SHIP_PLAN.md`, `phase-a/HANDOFF.md`, `phase-a/OWNER_SUMMARY.md`, `DIRECT_POSTGRES_SUPABASE_INVENTORY.md`, `SCHEMA.md` (Supabase-era schema export, superseded by `migrations/`), `crm-audit-bundle*/` (September security audit, its `CAPACITY_REQUIREMENTS.md`), outer workspace `README.md`/`DEPLOYMENT.md` (old Nest/Supabase "crm-saas", not live).
