# Unnatify CRM

A multi-tenant CRM (Next.js 16 app router + PostgreSQL 16 + Redis/BullMQ) with its own Communications service on Amazon SES, a Python ML service, a Python voice-bot service, and the independent Unnati Vidya website in `apps/unnatividya`. It runs on one VPS with Docker Compose and Caddy (`deploy/vps/`).

**Documentation:** start at [docs/README.md](docs/README.md). Owner rules (git, npm, secrets, approvals, deploys) are in [docs/WORKING_RULES.md](docs/WORKING_RULES.md); product and architecture in [docs/crm/CRM.md](docs/crm/CRM.md); operations in [docs/ops/OPERATIONS.md](docs/ops/OPERATIONS.md).

## Layout

| Path | What |
|---|---|
| `src/` | CRM app: pages, API routes, server logic, components |
| `apps/communications/`, `packages/communication-contracts/` | Communications service (SES sender, SES events, tenant provisioner) |
| `apps/unnatividya/` | Unnati Vidya website (independent; own database and CI job) |
| `ml-service/`, `voice-bot/` | Python services (see their READMEs) |
| `migrations/` | SQL migrations (run by `scripts/db-migrate-local.js`) |
| `scripts/` | migration runner, smokes, ops tools, demo seeding |
| `tests/` | Vitest unit tests |
| `deploy/vps/` | Compose, Caddyfile, deploy/backup/keyring scripts, env examples |

## Local development

Node 24 / npm 11 (`.nvmrc`). **Don't run a plain `npm install` or `npm ci` here**: the outer folder's `package.json` is a workspace root that includes this repo, so a plain install rewrites the outer lockfile. To change dependencies, edit `package.json`, run `npm run lockfile:update`, then install with the move-aside command:

```bash
cd /Users/arjunh/Documents/crm/crm && mv ../package.json ../package.json.hold; npm ci; mv ../package.json.hold ../package.json
```

Then:

```bash
npm run db:setup:local
npm run db:migrate:local
npm run db:seed:local
npm run dev
```

Checks: `npx tsc --noEmit -p .`, `npm run lint:crm`, `npx vitest run`, `npm run env:check`, `npm run lockfile:check`, `npm run db:lint-migrations`, `npm run typecheck:comm` (all of what CI runs: [OPERATIONS §2.1](docs/ops/OPERATIONS.md)); database smokes (`npx tsx scripts/<name>-smoke.ts`) only against a disposable PostgreSQL 16 database, never the normal dev database. Demo workspace: `npm run demo:seed` / `npm run demo:reset`.

## Production

Images are built on the VPS and deployed with `sudo LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh sha-<short>` (never in the 02:30–04:00 IST backup window). See [docs/ops/OPERATIONS.md](docs/ops/OPERATIONS.md) and [deploy/vps/README.md](deploy/vps/README.md).
