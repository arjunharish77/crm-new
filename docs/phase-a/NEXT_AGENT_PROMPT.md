# Phase A / demo / telephony: prompt for the next agent

**Snapshot:** 2026-12-12 (doc audit; telephony T1–T18 and cleanup done, nothing running). I update it whenever the state or the next task changes. The living state is in [HANDOFF.md](HANDOFF.md); the full history is in [work-log/LEDGER.md](work-log/LEDGER.md).

There are three prompts below.
- **A** is for an agent that takes over **both** workstreams, with Communications as the priority. That is the owner's preferred setup.
- **B** is for an agent that continues **only** this stream.
- **C** is for starting the **next phase (B–G)** once phase A and telephony are finished.

Copy the whole fenced block.

## A. Both workstreams, Communications first

```text
You are taking over two workstreams in the multi-tenant CRM at
/Users/arjunh/Documents/crm/crm (the outer /Users/arjunh/Documents/crm folder is
not the repo). COMMUNICATIONS IS THE PRIORITY: finish its current phase first, and
work on the second stream only when Communications is blocked, waiting on the
owner, or idle.

1. Communications (priority)
   - Start with docs/communications-phase-0/NEXT_AGENT_PROMPT.md and follow it
     exactly. It points to AGENT_HANDOFF.md, PROGRESS.md and the full approved spec
     docs/Unnatify_Communications_Engineering_Spec.md.

2. Phase A / demo / telephony (secondary)
   - State: docs/phase-a/HANDOFF.md and the last ~80 lines of
     docs/phase-a/work-log/LEDGER.md.
   - Phase A stop-ship fixes, the demo workspace, contextual prefill and the final
     whole-branch review (with all its Important fixes) are done.
   - Telephony T1-T18 and the cleanup/guide pass are done. What remains: the final
     telephony review (with the concerns listed in HANDOFF section 3, To do 1) and
     one fix round, the final full gate and an owner summary.

Rules for both streams (owner's standing rules)
- Never write to git: no add, commit, stash, reset, checkout, restore, git mv or
  git rm. Give the owner no git commands until they say everything is done. Use
  plain mv/rm.
- Ask the owner business decisions one at a time, with a recommended option first.
- Never ask for provider keys or passwords in chat.
- Never run a plain `npm install` in crm/. Edit package.json, then run
  `npm run lockfile:update`.
- Don't touch apps/unnatividya.
- There are no live customer tenants yet.

Shared working tree
- Both streams edit the same tree, so preserve each other's edits.
- Before creating any migration, run `ls migrations | tail -3` and take the next
  free number. Only one migration may be in flight at a time.
- If the numbers collide with a plan, renumber the plan and note it in both
  handoffs.
- Communications owns API keys, SCIM, auth/password, module switches, the worker
  core and scripts/lib/*. Telephony owns the telephony and phone-settings files.
  Never edit a file the other stream is actively changing.
- Run tasks in parallel only when their file lists are disjoint, with at most 3
  concurrent subagents.
- Never run scripts/demo-seed-smoke.ts in parallel with anything; it uses a fixed
  workspace id.
- Before the final gate, run the full suite once with both streams settled.

Keeping the handoffs current
- After every meaningful step, update the relevant handoff and its prompt file:
  - Communications: AGENT_HANDOFF.md, PROGRESS.md, NEXT_AGENT_PROMPT.md;
  - this stream: HANDOFF.md, work-log/LEDGER.md, NEXT_AGENT_PROMPT.md.
- Record what was implemented and tested, the checks that failed or weren't run,
  and the next action.
```

## B. This stream only

```text
Continue the phase A / demo / telephony work in the multi-tenant CRM at
/Users/arjunh/Documents/crm/crm.

Start here
- Read AGENTS.md, then docs/phase-a/HANDOFF.md, which is authoritative.
- Then read the last ~80 lines of docs/phase-a/work-log/LEDGER.md,
  docs/phase-a/work-log/CONSTRAINTS.md and docs/phase-a/work-log/PARALLEL-RULES.md.
- Follow HANDOFF section 1 exactly:
  - never write to git, and give no git commands until the owner says it's all
    done;
  - ask decisions one at a time;
  - never run a plain `npm install`;
  - don't touch apps/unnatividya;
  - preserve the Communications P0 changes in the tree.

What to do
- Resume at HANDOFF section 3, "In progress" then "To do". The current next tasks
  are whatever HANDOFF section 3 lists under "In progress" and "To do". As of
  the 2026-12-12 doc audit, T1-T18 and the cleanup/guide pass are done; next is
  the final telephony review with the concerns listed in HANDOFF section 3.
- After that:
  - an independent telephony review, with one fix round;
  - the final full gate on a quiet machine: tsc, `npm run lint:crm`, the full
    vitest run, every scripts/*-smoke.ts one at a time with demo-seed last, and
    `npm run build`;
  - a plain-language owner summary with the deploy checklist from HANDOFF
    section 5.

How
- Use subagent-driven development (HANDOFF section 2):
  1. Extract each brief with `WORK=<folder> docs/phase-a/work-log/brief.sh
     t-telephony.md T<n>`, and snapshot with snap.sh.
  2. Dispatch one implementer per task. Give it the brief, CONSTRAINTS, the plan
     header (lines 1-144 of t-telephony.md) as section context, the earlier
     task reports in work-log/reports/, and a report path.
  3. Review the result: inline for small diffs, or with an independent reviewer
     for large or security-sensitive ones.
  4. Run a fix round by resuming the same implementer.
  5. Record `Task Tn: complete` and any `Ruling: <what> — <why> — <cost if wrong>`
     lines in the ledger.
- Before any migration, run `ls migrations | tail -3` (latest is 0168).
- Keep to at most 3 concurrent agents, with one migration in flight at a time.
  Never run demo-seed-smoke in parallel.
- After every task, update HANDOFF.md section 3 and its change log, append to
  work-log/LEDGER.md, and refresh this NEXT_AGENT_PROMPT.md if the next task
  changed.
```

## C. Start the next phase (B–G)

Use this only once HANDOFF section 3 shows telephony, the final gate and the owner summary as done, or when the owner explicitly asks to start a phase. Replace `<X>` with the phase letter. B (operate safely) is the recommended next phase.

```text
Plan phase <X> of the CRM product-readiness work in
/Users/arjunh/Documents/crm/crm. Plan only; write no code until the owner
approves.

Read first
- AGENTS.md.
- docs/phase-a/HANDOFF.md, especially section 6a, "After phase A: phases B-G":
  the scope, decisions already made, overlaps and how to run a phase.
- docs/PRODUCT_READINESS_AUDIT.md: section 8 (phases) and section 10 (owner
  decisions).
- The relevant reports in docs/product-readiness-audit/.
- docs/communications-phase-0/AGENT_HANDOFF.md, so you reuse, rather than
  duplicate, what the Communications stream owns or already built (email
  provider and sender ownership, the platform-alert outbox, API keys, SCIM).

Owner's standing rules
- Never write to git, and give no git commands until the owner says everything
  is done.
- Ask decisions one at a time, with a recommended option first.
- Never ask for keys or passwords in chat.
- Never run a plain `npm install` in crm/.
- Don't touch apps/unnatividya.
- There are no live customer tenants yet.

Steps
1. Re-verify every finding in the phase's scope against the CURRENT code. Phase
   A, the P-block and Communications P0 already fixed some of them; mark those
   "already done" with file evidence.
2. Write docs/PHASE_<X>_PLAN.md: an index with goals, order, deploys,
   migrations (take numbers after `ls migrations | tail -3`) and a decisions
   list. Add one section file per area under docs/phase-<x>/, using phase A's
   task format (see docs/phase-a/a4-messaging.md): Why, Files with real paths,
   Interfaces, failing test code, implementation, verify commands and smokes,
   and a manual check.
3. Ask the owner the decisions one at a time, and record each answer in the
   plan.
4. Present the plan summary and wait for the owner to say "start phase <X>".
5. Execute with the phase A method in HANDOFF section 2:
   - one implementer per task, then review and fix rounds;
   - rulings in a ledger;
   - parallel only on disjoint files, with at most 3 agents and one migration
     in flight;
   - finish with an independent whole-branch review, fix batches and the full
     gate.
6. Keep a handoff, a ledger and a NEXT_AGENT_PROMPT.md for the phase, either
   under docs/phase-<x>/ or by extending docs/phase-a/. Update them after every
   task.
```
