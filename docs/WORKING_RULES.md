# Working rules (owner's standing rules)

These rules bind every person and agent working in this repository. They were collected on 22 Dec 2026 from the owner's memory notes, the old handoffs (phase A, phase B, Communications P0–P3), the old ledgers and AGENTS.md. Where two old documents disagreed, the stricter rule is kept here. If a new rule is given by the owner, add it here with the date.

## 1. Git

- **Never stage, commit, push, stash, reset, checkout, restore, `git mv` or `git rm`.** Read-only git (`git status`, `git log`, `git diff`, `git show --stat`, `git ls-files`) is fine.
- **No state-changing git command until ALL planned work is done.** Don't offer commit or push commands at the end of a wave, increment or task. The owner commits and pushes once, at the end (repeated 4 Oct, 5 Oct and 13 Dec 2026).
- Give git commands **only when the owner asks for them**. Then use `git add -A` (the owner wants everything included, `apps/unnatividya` too) from `/Users/arjunh/Documents/crm/crm`.
- Move or delete files with plain `mv` / `rm`, never `git mv` / `git rm` (they stage).
- `crm/` is its own git repository (remote `arjunharish77/crm-new`, branch `main`). The outer folder `/Users/arjunh/Documents/crm` is a separate, older repository with no remote; never commit there.
- Nothing is committed, pushed or deployed without the owner's explicit approval.

## 2. npm and dependencies

- **Never run a plain `npm install`, `npm ci` or `npm audit` inside `crm/`.** The outer `/Users/arjunh/Documents/crm/package.json` ("crm-saas") lists `crm` as a workspace, so a plain install acts on the outer project: on 1 Dec 2026 it rewrote the outer lockfile and pruned about 840 packages from `crm/node_modules`.
- To add or change a dependency: edit `crm/package.json`, run `npm run lockfile:update`, then hand the owner the move-aside install command (the owner runs installs):

  ```bash
  cd /Users/arjunh/Documents/crm/crm && mv ../package.json ../package.json.hold; npm ci; mv ../package.json.hold ../package.json
  ```

- To audit this project alone, copy `package.json` and `package-lock.json` to a scratch folder and run `npm audit --package-lock-only` there.
- Pin new packages to versions at least two weeks old where possible (the rule used for every dependency added in Dec 2026). The voice-bot Python service pins with `pip install --uploaded-prior-to <date two weeks ago>`.
- Node 24 / npm 11 everywhere (`.nvmrc`, CI, Dockerfiles) since 24 Oct 2026.

## 3. Decisions and approvals

- **Plan first.** Write the plan, list its decisions, and get the owner's approval before changing code.
- **Ask decisions one at a time**, using the AskUserQuestion tool, with the **recommended option first**. Record each answer (with its date and number) in the module doc the moment it is given.
- **Approval is needed before:** any production change; database or migration work outside a disposable database; architecture changes; paid infrastructure or paid services; any AWS change (AWS is "closed for provisioning" since 13 Dec 2026); sending email or messages to real customers or real recipients; features outside the agreed scope; and every deploy.
- Each production or AWS step needs **its own** approval. A general "go ahead" for a release does not cover the next phase of a runbook.
- When the owner says "proceed" to a plan, that approves the plan, not deployment.
- Routine local implementation choices and documentation updates don't need repeated confirmation. Record judgement calls as `Ruling: <what> — <why> — <cost if wrong>` in [LEDGER.md](LEDGER.md).

## 4. Secrets

- **Never ask for keys, passwords or tokens in chat.** Never paste them into docs, tickets, ledgers, screenshots or a shell command line.
- Provider keys are entered by the owner **in the CRM settings screens** (they are stored sealed), or on the VPS **at hidden prompts** (`getpass` / `read -s` scripts), never typed visibly.
- Docs and ledgers never contain secrets, connection strings with credentials, heartbeat URLs or customer personal data. Key ids, dates, file modes and owners are fine.
- Database passwords for `crm_app`, `crm_owner`, `crm_admin` and `comm_service` live only in the owner's password manager.
- The keyring (`/opt/unnatify-secrets/crm/secret_keyring`) and the backup `age` key have offline copies held by the owner, kept apart from each other. Neither is ever in a backup.

## 5. Databases and tests

- **Never use the normal development database for tests.** Database tests use a **disposable, migrated PostgreSQL 16** cluster (loopback, generated password, removed afterwards). Pass every variable inline on one command line (zsh does not word-split an env string) and assert the target first.
- Apply a new migration to the normal dev database only at the end, and only if the owner asks (`npm run db:check-migrations`).
- One migration task in flight at a time. Check `ls migrations | tail -5` before taking a number. Which ones are in production stands in the [LEDGER](LEDGER.md#production-release-history).
- Never run `scripts/demo-seed-smoke.ts` in parallel (fixed workspace id; deadlocks).
- Smokes expect dev-DB fixtures (the seed admin `admintest@test.com`, an active PlatformAdmin, a lead in the seed tenant). Seed them first on a fresh disposable DB.
- **Read-only production SQL pattern** (from the P1/P2 release runbooks): the owner runs it on the VPS, in bash inside tmux, from `/opt/unnatify-crm`, as `crm_admin` over the postgres container socket (no password), in a read-only transaction, and pastes the output:

  ```bash
  DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
  sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
  set default_transaction_read_only = on;
  select current_user, current_database();
  SQL
  ```

  Put the query between `set default_transaction_read_only = on;` and `SQL`. The block relies on bash word splitting of `$DC`: if the login shell is zsh, type `bash` first. Queries return counts or ids, never personal data or secrets. Data changes go through audited screens, never hand-written SQL writes.
- There are only a few live tenants (Unnati Vidya, UNext, Demo Tenant). The owner said on 8 Dec 2026 there was no live customer data to protect then; since 16 Dec Unnati Vidya and UNext are live, so production data now matters. Plan data checks for migrations that delete or rewrite rows (as was done for 0206).

### 5.1 Writing a route (since 1 Jan 2027, release B of the audit)

- A new route uses the frame `route()` (`src/lib/server/route.ts`): guard, workspace, module, body with size and schema, `once` for a repeated request, and what the person reads when it is our fault. Public pages, signed webhooks and uploads that read the stream themselves keep their own frames.
- What somebody typed is checked with a zod schema through `checkInput`; leads, tasks and notes have theirs in `src/lib/record-input.ts`.
- A refusal because of what somebody typed or chose is a `UserError(code, sentence)` (`src/lib/user-error.ts`), written once, where the rule is. A fault of ours stays a plain `Error` and is answered with a reference.
- A route that creates something a person presses a button for uses `once`, and its path goes into `ONCE_PATHS` in `src/lib/press-key.ts`; without that the browser sends no key and a second press saves a second record (release C). Not for a phone call: its own ten seconds stop a second press, and an old answer must not stand for a new call.
- Workspace settings (`featureFlags`) are changed through `src/lib/repositories/tenant-flags.ts`, never written as a whole. Today, a deadline or an hour is worked out in the workspace's time zone (`src/lib/booking/times.ts`, `date-format.ts`), never from the server's clock.
- An id or text that a stranger can make up never goes into the key of a counter on its own ([security-secrets](crm/modules/security-secrets.md#done)).
- **Who is asking is read once per request, in two statements** (`src/lib/server/auth.ts`, release D, 2 Jan 2027). Nothing about the person or their rights is remembered between two requests. The modules stay beside that request's person (`request-modules.ts`). The workspace's time zone, phone country and status names are kept 30 seconds per process (`workspace-setup-cache.ts`); a script that changes them with its own SQL calls `forgetWorkspaceSetup`.
- One answer that holds several (a page, the start) goes through `answerParts` (`src/lib/server/page-parts.ts`): it runs the GET of each part's own route for the known person. Never write a part's access rule a second time.
- A browser that reads records keeps the last answer (`src/hooks/use-kept-answer.ts`, `src/lib/own-changes.ts`). An address that changes the setup needs nothing; one that only changes records is named in `ABOUT_RECORDS`, and one that changes records without naming them in `CHANGES_ANY`. Forgetting the first costs a few calls; forgetting the second shows an old value.
- An answer that a browser may keep is named in `KEPT_ANSWERS` (`src/lib/kept-answers.ts`, used by `next.config.ts`). A header set there wins over the route's own, so a route can't loosen or tighten it by itself. Everything else under `/api` is `no-store`.
- An entry without an account passes on `actor.publicEntry` (`src/lib/public-entry.ts`), so that what follows knows that nobody proved the address.

## 6. Deploying

- The owner deploys. Engineering gives **one VPS step at a time** and waits for the pasted output.
- Images are **built on the VPS**; the owner never publishes images to GHCR. Deploy with `sudo LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh sha-<short>`. Full procedure: [ops/OPERATIONS.md](ops/OPERATIONS.md).
- **Use `sudo` for build and deploy on the VPS** (deploy needs it since B2-6: `.env.db-admin` is root 600). **Never use `sudo` for git on the VPS** (an earlier `sudo git pull` left root-owned objects that had to be repaired on 16 Dec 2026).
- **No deploys, website deploys or migrations in the 02:30–04:00 IST backup window** (nightly backup cron runs at 03:00 IST).
- Run deploys inside `tmux`. A release with migrations stops web and worker while it migrates.
- After a `git pull` that changes the Caddyfile, **recreate** Caddy (`up -d --no-deps --force-recreate caddy`) instead of reloading it: it is a single-file bind mount pinned to the old inode.
- Roll forward only after migrations 0186, 0195 and 0197 (older images can't run on the new schema). Never deploy an image older than G5 step 1 (it can't read v2 secrets).
- Don't start `unnatividya-crm-worker` until the website's CRM sync is switched on (it restarts in a loop otherwise).

## 7. AWS

- Profile **`unnatify-production`**, account **433464105528**, region **ap-south-1**. **Never use the laptop's `default` profile**: it points to a different account (183631350701); a user was created there by mistake on 13 Dec 2026 and deleted.
- Every AWS command block (laptop, zsh, no `#` comments) starts with:

  ```zsh
  cd /Users/arjunh/Documents/crm/crm
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  export AWS_PROFILE=unnatify-production AWS_REGION=ap-south-1 AWS_PAGER=""
  aws sts get-caller-identity --profile unnatify-production --region ap-south-1 --no-cli-pager --query Account --output text
  ```

  The last line must print `433464105528`. Put `--profile unnatify-production --region ap-south-1 --no-cli-pager` on every AWS command.

- Re-login with `aws login --profile unnatify-production` (plain `aws login` targets the other account).
- The scripts in `deploy/aws/p1/` enforce the account, profile and region.

## 8. Shell paste blocks

- **Never put `#` comment lines containing apostrophes in zsh paste blocks**: zsh opens a quote and the block hangs. Keep comments apostrophe-free or leave them out.
- Avoid `rm -rf $VAR`; use literal paths or `"${VAR:?}"`.
- In this shell `grep` may be a ugrep wrapper that skips some files (e.g. `src/lib/server/crm.ts`); use `/usr/bin/grep` when completeness matters. macOS has no `timeout` command.

## 9. Scope boundaries

- **Don't touch `apps/unnatividya` code without the owner's explicit approval** for that piece of work. The independent Unnati Vidya website must not be modified or restarted as a side effect of CRM work.
- Don't touch the owner's local "Unnati Vidya" `VoiceProviderSettings` row.
- Preserve unrelated working-tree edits (other sessions may be working in parallel). Never revert someone else's changes.
- Parallel agents: only on disjoint file lists, at most 3 heavy agents, one migration at a time.

## 10. Status vocabulary (use exactly)

| Status | Meaning |
|---|---|
| implemented locally | Code exists in the working tree; not yet tested |
| locally tested | Unit tests and/or disposable-DB smokes pass locally |
| reviewed | An independent review ran and its findings are fixed |
| committed | In a commit on `main` |
| deployed | Running in production (health version shows the sha) |
| production accepted | Checked in production by the owner (browser checks, real sends) |
| planned | Agreed or proposed, not started |
| deferred (by owner) | The owner chose to do it later |
| on hold | Started, paused by the owner |
| superseded | Replaced by a later decision or design |
| unverified | Old docs claim it; nobody has checked the code or production since |

Production health and version facts come only from LEDGER entries (owner-reported read-backs). Never infer release readiness from a narrow passing test.

## 11. Keeping the docs current

- **The help centre changes with the CRM** (owner, 27 Dec 2026). A change to a screen, its words, where something is, or how it works isn't finished until its help pages and pictures are updated: `npx tsx scripts/help/affected.ts` lists them. How: [help-centre.md](crm/modules/help-centre.md).
- Start every task at [README.md](README.md), then the relevant module doc.
- After each task: update the module doc (Done / Pending / decisions), [crm/BACKLOG.md](crm/BACKLOG.md) and append a dated entry to [LEDGER.md](LEDGER.md).
- Read `docs-archive/` only when something in these docs is unclear or contradictory, and then fix the new doc.
- **Screens:** build to `docs/crm/DESIGN_SYSTEM.md` and look at every changed screen in a browser before calling it done (desktop, 390 px wide and dark mode). When you add or change a shared pattern, update that file in the same task.

