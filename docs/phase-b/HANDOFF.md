# Phase B (operate safely): agent handoff and current state

**Last updated:** 2026-12-13 (plan written). **Updated by:** the coordinating agent, after every task. If this file is older than the latest dated line in [LEDGER.md](LEDGER.md), trust the ledger.

This is the entry point for any agent continuing phase B. The plan is [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md) (the index, decisions and order), with section files [b1-backups-restore.md](b1-backups-restore.md), [b2-db-hardening.md](b2-db-hardening.md), [b3-alerting-uptime.md](b3-alerting-uptime.md) and [b4-legal-privacy.md](b4-legal-privacy.md).

## 1. Resume safely

1. Read [AGENTS.md](../../AGENTS.md) (Next.js 16.4 has breaking changes), then the index and this file, and the last ~50 lines of [LEDGER.md](LEDGER.md).
2. Read the phase A rules that still bind: [../phase-a/HANDOFF.md](../phase-a/HANDOFF.md) §1 and §2, [../phase-a/work-log/CONSTRAINTS.md](../phase-a/work-log/CONSTRAINTS.md) and [../phase-a/work-log/PARALLEL-RULES.md](../phase-a/work-log/PARALLEL-RULES.md).
3. **Phase B overrides to CONSTRAINTS.md:**
   - **Database tests use a disposable migrated database, never the normal dev database** (index "Disposable-database recipe"). Pass every env variable explicitly. The shell is zsh, so never word-split an env string.
   - New migrations are applied to disposable databases by tests. The coordinator applies them to the normal dev database only at the end, if the owner asks (`npm run db:check-migrations`).
   - Use Node 24 if it is installed (`.nvmrc`). Otherwise follow CONSTRAINTS' Node 23 guard rule.
   - Shell scripts must run on bash 3.2. Script tests use `tests/helpers/shell-stubs.ts` (created in B1-2), never real Docker, AWS or servers.
4. **The owner's standing rules (binding):**
   - Never write to git, and give no git commands until the owner says everything is done.
   - Ask decisions **one at a time**, recommended option first.
   - Never ask for keys or passwords in chat.
   - Never run a plain `npm install` in `crm/`.
   - Don't touch `apps/unnatividya`.
   - There are no live customer tenants.
5. **Don't edit Communications-owned files:** `scripts/lib/*`, `src/lib/server/communications.ts`, `src/lib/storage/s3-storage.ts`, API keys, SCIM, auth/password, module switches and the worker core. See index §5.
6. **Agents never touch production, AWS or the monitor account.** Operator tasks are checklists for the owner.

## 2. Status

- **Plan:** written 2026-12-13. Not yet approved.
- **Decisions D1–D11** (index §6): none asked yet.
- **Code:** none changed.
- **Production:** nothing deployed. The phase A, telephony and Communications P0 deploy (phase A HANDOFF §5) comes first.

### Next, in order
1. Ask D1 → D11 one at a time (AskUserQuestion), and record each in index §6 "Recorded answers" and in the ledger.
2. The owner approves ("start phase B").
3. Owner actions that can start at once: B1-0 (AWS bucket, KMS key, IAM user, `age` key), B3-0 (monitor), legal drafting once B4-1's facts sheet exists.
4. Execute in index §2 order: at most 3 agents, on disjoint files, with one migration in flight.

### Done
*(none)*

### In progress
*(none)*

## 3. Deploy notes collected during phase B

*(Add as tasks complete. Seeded from the index §3.)*
- New env files on the VPS, each mode 0600, git-ignored, and sealed in the password manager: `deploy/vps/.env.backup`, `.env.ops` and `.env.db-admin` (empty until B2-6).
- The `/etc/cron.d/unnatify-crm` lines (B1-4, B3-2, B3-4); logrotate for `/var/log/unnatify-*.log`.
- `apt-get install age chrony`; a 4 GB swap file with `vm.swappiness=10`.
- Caddy redeploy in deploy B-2 (body limit, maintenance page, access logs).
- B2-6 is its own release, only after B1-5's evidence.

## 4. Change log
- 2026-12-13: created with the phase B plan.
