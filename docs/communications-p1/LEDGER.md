# Communications P1: ledger

Append-only. One entry per slice: date, scope, decisions received, what changed (paths), checks run and their results, what was not run, state (implemented / tested / fixture-applied / normal-dev-applied / deployed / production-activated), next action. Never record secrets, connection strings or customer data.

## P1-00 — 13 December 2026: P1 plan written (documentation only)

- **Scope:** planning of spec §20 phase P1 at the owner's request, as preparation while P0 continues. Read the full spec, the P0 handoff (§1, §4, §8), PROGRESS P0-28…P0-37, P0_IMPLEMENTATION §2, the G2 design, the B10, B04/A03 and B16/B17 contracts, TRACEABILITY and the system caller matrix, and the relevant source.
- **Written:** `docs/communications-p1/P1_PLAN.md`, `p1-1-service-skeleton.md`, `p1-2-intent-outbox-dispatch.md`, `p1-3-ses-adapter-events.md`, `p1-4-auth-system-templates.md`, `p1-5-aws-runbook.md`, `HANDOFF.md`, this ledger. No existing document, source, test, script, config, migration or dependency was changed.
- **Findings recorded in the plan (from reading the code):**
  - no invitation email and no email OTP exist; only the password reset link and the MFA-change notice use system email (`system-email.ts`);
  - `CommunicationOutbox."tenantId"` is NOT NULL, so platform mail needs its own platform-scope intent;
  - `writeAuditRow` refuses a null tenant, so P1 depends on the open P0 platform-wide audit item;
  - Caddy already blocks `/api/internal/*`; P1 needs no public route;
  - the shared Redis holds CRM queues, so the service gets its own Redis;
  - the root tsconfig excludes `apps`, `lint:crm` and `env:check` do not cover a new service; the plan wires them.
- **Decisions received:** none. Q1–Q8 and inputs I1–I6 are open (P1_PLAN §11).
- **Checks run:** none (documentation only; no code, npm, database or network use).
- **State:** plan only. P1 not started; P0 exit incomplete.
- **Next:** P0 continues. Ask Q1 when the owner is ready to create the AWS account (shared with P0 group 5).
