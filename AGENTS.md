<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Communications engineering continuity

For work related to `docs/Unnatify_Communications_Engineering_Spec.md`, start with
`docs/communications-phase-0/AGENT_HANDOFF.md` and `PROGRESS.md` in the same folder,
then read the complete approved specification and relevant specialist records.
`NEXT_AGENT_PROMPT.md` in that folder provides copyable continuation instructions;
keep it aligned when the current snapshot or next task changes.
Work against the latest working files and preserve unrelated edits; the audit HEAD
is a historical baseline, not a replacement for the current tree.

At the end of each meaningful Communications slice, update the handoff's current
status/next task, append the dated outcome and verification limits to the progress
log, and update affected implementation/review/runbook and traceability evidence.
Distinguish implemented, tested, fixture-applied, normal-dev-applied, deployed and
production-activated states. Record actual approvals and failed/unrun checks;
never infer release readiness from a narrow passing test. These upkeep rules do
not expand task scope or authorize production changes or edits to the independent
Unnati Vidya website.

## Phase A / demo / telephony continuity

For the phase A stop-ship work, contextual prefill, the demo workspace and the telephony
rework, start with `docs/phase-a/HANDOFF.md` and the latest entries in
`docs/phase-a/work-log/LEDGER.md`. Keep both updated after every task (status, rulings,
deploy notes). Never write to git; the owner commits once at the end.
