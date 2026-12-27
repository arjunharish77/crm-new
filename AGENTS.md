<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Documentation (source of truth)

- Start every task at `docs/README.md`, then read `docs/WORKING_RULES.md` and the relevant module doc in `docs/crm/modules/` (website work: `docs/unnatividya/UNNATIVIDYA.md`; operations: `docs/ops/OPERATIONS.md`).
- Before you add or change any screen, window or shared component of the CRM, read `docs/crm/DESIGN_SYSTEM.md` and build to it: which shared component to use for each job, sizes, the settings layout, windows, tabs, speed rules and the "before you call it done" checklist (it includes looking at the screen in a browser). Update that file when you add or change a shared pattern.
- After each task, update the module doc (Done, Pending, Owner decisions with dates), `docs/crm/BACKLOG.md` and append a dated entry to `docs/LEDGER.md` (status, decisions, deploy notes). Use the status vocabulary exactly: implemented locally → locally tested → reviewed → committed → deployed → production accepted; plus planned, deferred (by owner), on hold, superseded, unverified.
- A change to a screen, its words or how it works isn't finished until its help page and pictures are (owner, 27 Dec 2026): run `npx tsx scripts/help/affected.ts` and follow `docs/crm/modules/help-centre.md`. A new screen needs a help page; `tests/help-coverage.test.ts` checks it.
- Read `docs-archive/` (git-ignored old plans, ledgers and reports; index in `docs/ARCHIVE_MAP.md`) only when something in the new docs is unclear or contradictory, and then fix the new doc.
- Never write to git (no add, commit, push, stash, reset, checkout, `git mv` or `git rm`); the owner commits once, at the end, with `git add -A`. Read-only git is fine.
- Follow `docs/WORKING_RULES.md` for npm, secrets, approvals, databases, deploys and the backup window.
